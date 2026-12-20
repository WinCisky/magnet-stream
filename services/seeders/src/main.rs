mod bencode;
mod cache;
mod config;
mod dht;
mod discovery;
mod info;
mod lookup;
mod magnet;
mod metadata;
mod netguard;
#[cfg(test)]
mod peers_stream_tests;
mod peerwire;
mod probe;
mod resolver;
mod scout;
#[cfg(test)]
mod testpeer;
mod tracker;
mod tunnel;
mod utp;

use axum::body::Body;
use axum::extract::{ConnectInfo, Query, State};
use axum::http::{header, Extensions, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use cache::PeerCache;
use config::{AllowedOrigins, Config};
use dht::DhtClient;
use lookup::Lookup;
use resolver::GuardedResolver;
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::timeout::TimeoutLayer;
use tower_http::trace::TraceLayer;

#[derive(Clone)]
struct AppState {
    config: Arc<Config>,
    lookup: Arc<Lookup>,
    stream_cache: Arc<PeerCache>,
    limiter: Arc<discovery::Limiter>,
    scout: Arc<scout::Scout>,
    info: Arc<info::InfoService>,
}

#[tokio::main]
async fn main() {
    init_tracing();

    let cfg = Arc::new(Config::from_env());
    tracing::info!(?cfg, "starting magnet-seeders");

    let dht = Arc::new(
        DhtClient::with_bootstrap(cfg.dht_port, cfg.dht_bootstrap.as_deref())
            .expect("failed to start DHT node"),
    );
    if cfg
        .dht_bootstrap
        .as_ref()
        .is_none_or(|nodes| !nodes.is_empty())
    {
        let dht = dht.clone();
        tokio::spawn(async move { dht.warm_up().await });
    }

    let http_client = reqwest::Client::builder()
        .dns_resolver(Arc::new(GuardedResolver))
        .timeout(cfg.deadline + Duration::from_secs(1))
        .connect_timeout(cfg.deadline)
        .user_agent(concat!("magnet-seeders/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("failed to build HTTP client");

    let announcer = Arc::new(tunnel::inbound::Announcer {
        http: http_client.clone(),
        dht: Some(dht.clone()),
        default_trackers: cfg.default_trackers.clone(),
        max_trackers: cfg.max_trackers,
    });
    let lookup = Arc::new(Lookup::new(http_client, dht));
    let probe_permits = Arc::new(tokio::sync::Semaphore::new(cfg.probe_concurrency));
    let info = info::InfoService::new(cfg.info_settings());

    let state = AppState {
        scout: scout::Scout::new(cfg.scout_settings(), scout::real_prober(), probe_permits),
        stream_cache: Arc::new(PeerCache::new(cfg.peers_cache_bytes)),
        limiter: discovery::Limiter::new(discovery::StreamLimits {
            per_ip_per_minute: cfg.peers_per_ip_per_minute,
            per_ip_streams: cfg.peers_streams_per_ip,
            total_streams: cfg.peers_streams_total,
        }),
        config: cfg.clone(),
        lookup,
        info,
    };

    if cfg.allow_private_peers {
        tracing::warn!(
            "ALLOW_PRIVATE_PEERS is set: for local tests only (the tunnel honours it only for direct loopback requests)"
        );
    }
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let tunnel = tunnel::Tunnel::with_announcer(
        cfg.tunnel.clone(),
        cfg.allowed_origins.clone(),
        cfg.allow_private_peers,
        cfg.client_ip_header.clone(),
        shutdown_rx,
        announcer,
    );
    let app = router(state).merge(tunnel::router(tunnel));
    let listener = tokio::net::TcpListener::bind(cfg.bind_addr)
        .await
        .unwrap_or_else(|e| panic!("failed to bind {}: {e}", cfg.bind_addr));
    tracing::info!(addr = %cfg.bind_addr, "listening");

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        shutdown_signal().await;
        let _ = shutdown_tx.send(true);
        tokio::time::sleep(Duration::from_millis(300)).await;
    })
    .await
    .expect("server error");
}

fn router(state: AppState) -> Router {
    let cfg = state.config.clone();
    let slack = Duration::from_secs(2);
    let mut app = Router::new()
        .route("/health", get(health_handler))
        .route(
            "/peers",
            get(peers_handler).layer(timeout_layer(cfg.deadline + Duration::from_secs(1))),
        )
        .route(
            "/metadata",
            get(metadata_handler).layer(timeout_layer(cfg.peers_stream_deadline + slack)),
        )
        .layer(
            TraceLayer::new_for_http().make_span_with(|req: &Request<Body>| {
                tracing::debug_span!("http", method = %req.method(), path = %req.uri().path())
            }),
        )
        .with_state(state);

    if let Some(cors) = build_cors(&cfg.allowed_origins) {
        app = app.layer(cors);
    }
    app
}

fn init_tracing() {
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;

    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    tracing_subscriber::registry()
        .with(filter)
        .with(tracing_subscriber::fmt::layer())
        .init();
}

fn timeout_layer(after: Duration) -> TimeoutLayer {
    TimeoutLayer::with_status_code(StatusCode::GATEWAY_TIMEOUT, after)
}

fn build_cors(origins: &AllowedOrigins) -> Option<CorsLayer> {
    let allow_origin = match origins {
        AllowedOrigins::None => return None,
        AllowedOrigins::Any => AllowOrigin::any(),
        AllowedOrigins::List(list) => {
            let values: Vec<HeaderValue> = list
                .iter()
                .filter_map(|o| match HeaderValue::from_str(o) {
                    Ok(v) => Some(v),
                    Err(_) => {
                        tracing::warn!(origin = %o, "ignoring invalid ALLOWED_ORIGINS entry");
                        None
                    }
                })
                .collect();
            if values.is_empty() {
                return None;
            }
            AllowOrigin::list(values)
        }
    };

    Some(
        CorsLayer::new()
            .allow_origin(allow_origin)
            .allow_methods([Method::GET])
            .max_age(Duration::from_secs(86400)),
    )
}

async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("failed to install Ctrl+C handler");
    };

    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("failed to install SIGTERM handler")
            .recv()
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("shutdown signal received, draining in-flight requests");
}

async fn health_handler() -> &'static str {
    "ok"
}

#[derive(Debug, Deserialize)]
struct PeersQuery {
    magnet: Option<String>,
    hash: Option<String>,
    ih: Option<String>,
}

#[derive(Serialize)]
struct ErrorBody {
    error: String,
}

fn not_found(msg: impl Into<String>) -> Response {
    (StatusCode::NOT_FOUND, Json(ErrorBody { error: msg.into() })).into_response()
}

fn bad_request(msg: impl Into<String>) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(ErrorBody { error: msg.into() }),
    )
        .into_response()
}

async fn peers_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    extensions: Extensions,
    Query(query): Query<PeersQuery>,
) -> Response {
    if query.hash.is_some() && query.ih.is_none() && query.magnet.is_none() {
        return not_found("`/peers?hash=` is no longer served: use `/peers?ih=`");
    }
    let (info_hash, trackers) = match resolve_stream_query(&query) {
        Ok(v) => v,
        Err(e) => return bad_request(e),
    };
    let permit = match admit(&state, &headers, &extensions) {
        Ok(p) => p,
        Err(refusal) => return refused(refusal),
    };
    let body = Body::from_stream(discovery_stream(&state, info_hash, trackers, permit).await);
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/x-ndjson"),
            ),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
            (
                header::HeaderName::from_static("x-accel-buffering"),
                HeaderValue::from_static("no"),
            ),
        ],
        body,
    )
        .into_response()
}

fn admit(
    state: &AppState,
    headers: &HeaderMap,
    extensions: &Extensions,
) -> Result<discovery::Permit, discovery::Refusal> {
    let ip = discovery::client_ip(
        extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0),
        headers
            .get(state.config.client_ip_header.as_str())
            .and_then(|v| v.to_str().ok()),
    );
    state.limiter.try_acquire(ip, Instant::now())
}

fn refused(refusal: discovery::Refusal) -> Response {
    tracing::info!(why = refusal.code(), "request refused");
    let mut response = (
        StatusCode::TOO_MANY_REQUESTS,
        Json(ErrorBody {
            error: refusal.code().to_string(),
        }),
    )
        .into_response();
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from_static("30"));
    response
}

async fn discovery_stream(
    state: &AppState,
    info_hash: [u8; 20],
    trackers: Vec<String>,
    permit: discovery::Permit,
) -> impl futures_lite::Stream<Item = Result<bytes::Bytes, std::convert::Infallible>> + Send + 'static
{
    let source = match state.stream_cache.get(&info_hash).await {
        Some(cached) => discovery::Source::Cached(cached),
        None => discovery::Source::Lookup {
            lookup: state.lookup.clone(),
            cache: state.stream_cache.clone(),
            trackers,
        },
    };
    discovery::stream(
        state.scout.clone(),
        state.info.clone(),
        state.config.clone(),
        info_hash,
        source,
        permit,
    )
}

fn resolve_stream_query(query: &PeersQuery) -> Result<([u8; 20], Vec<String>), String> {
    let ih = match query.ih.as_deref() {
        Some(raw) => Some(magnet::decode_info_hash(raw).map_err(|e| e.to_string())?),
        None => None,
    };
    let parsed = match query.magnet.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(raw) => Some(magnet::parse_magnet(raw).map_err(|e| e.to_string())?),
        None => None,
    };
    match (ih, parsed) {
        (Some(ih), None) => Ok((ih, Vec::new())),
        (None, Some(m)) => Ok((m.info_hash, m.trackers)),
        (Some(ih), Some(m)) if m.info_hash == ih => Ok((ih, m.trackers)),
        (Some(_), Some(_)) => Err("`ih` and the magnet's info-hash differ".to_string()),
        (None, None) => Err("provide an `ih` (or `magnet`) query parameter".to_string()),
    }
}

async fn metadata_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    extensions: Extensions,
    Query(query): Query<PeersQuery>,
) -> Response {
    let resolved = if query.ih.is_some() || query.magnet.is_some() {
        resolve_stream_query(&query)
    } else {
        resolve_hash_query(&query)
    };
    let (info_hash, trackers) = match resolved {
        Ok(v) => v,
        Err(e) => return bad_request(e),
    };
    let permit = match admit(&state, &headers, &extensions) {
        Ok(p) => p,
        Err(refusal) => return refused(refusal),
    };
    if let Some(info) = state.info.cached(&info_hash).await {
        return info_response(&info);
    }
    let deadline = tokio::time::Instant::now() + state.config.peers_stream_deadline;
    let mut lines = Box::pin(discovery_stream(&state, info_hash, trackers, permit).await);
    let (done_tx, done_rx) = tokio::sync::watch::channel(false);
    let drain = tokio::spawn(async move {
        use futures_lite::StreamExt;
        while lines.next().await.is_some() {}
        let _ = done_tx.send(true);
    });
    let _drain = AbortOnDrop(drain);
    loop {
        if let Some(info) = state.info.cached(&info_hash).await {
            return info_response(&info);
        }
        let discovering = !*done_rx.borrow();
        if let Some(mut flight) = state.info.watch(&info_hash) {
            let waited = tokio::time::timeout_at(deadline, flight.wait_for(Option::is_some)).await;
            match waited {
                Err(_) => return metadata_error(&metadata::MetadataError::Timeout),
                Ok(Ok(outcome)) => match outcome.clone() {
                    Some(Ok(info)) => return info_response(&info),
                    Some(Err(e)) if !discovering => return metadata_error(&e),
                    _ => {}
                },
                Ok(Err(_)) => {}
            }
        } else if !discovering {
            return metadata_error(&metadata::MetadataError::NoPeers);
        }
        if tokio::time::Instant::now() >= deadline {
            return metadata_error(&metadata::MetadataError::Timeout);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn info_response(info: &metadata::InfoDict) -> Response {
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("public, max-age=31536000, immutable"),
            ),
        ],
        info.bytes.clone(),
    )
        .into_response()
}

fn metadata_error(e: &metadata::MetadataError) -> Response {
    let status = match e {
        metadata::MetadataError::Timeout => StatusCode::GATEWAY_TIMEOUT,
        metadata::MetadataError::Busy => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::NOT_FOUND,
    };
    let mut response = (
        status,
        Json(ErrorBody {
            error: e.to_string(),
        }),
    )
        .into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn resolve_hash_query(query: &PeersQuery) -> Result<([u8; 20], Vec<String>), String> {
    match query.hash.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(hash) => Ok((
            magnet::decode_info_hash(hash).map_err(|e| e.to_string())?,
            Vec::new(),
        )),
        None => Err("provide either a `magnet` or a `hash` query parameter".to_string()),
    }
}
