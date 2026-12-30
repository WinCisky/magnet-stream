use std::env;
use std::net::SocketAddr;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct Config {
    pub bind_addr: SocketAddr,
    pub cache_ttl: Duration,
    pub empty_cache_ttl: Duration,
    pub deadline: Duration,
    pub allowed_origins: AllowedOrigins,
    pub default_trackers: Vec<String>,
    pub max_trackers: usize,
    pub peers_cache_bytes: u64,
    pub dht_port: u16,
    pub dht_bootstrap: Option<Vec<String>>,
    pub probe_concurrency: usize,
    pub max_probe_peers: usize,
    pub probe_connect_timeout: Duration,
    pub probe_timeout: Duration,
    pub probe_unchoke_wait: Duration,
    pub metadata_deadline: Duration,
    pub metadata_cache_bytes: u64,
    pub metadata_cache_max_entry_bytes: usize,
    pub metadata_fetches: usize,
    pub scout_per_stream: usize,
    pub scout_reprobe: Duration,
    pub scout_half_life: Duration,
    pub scout_idle: Duration,
    pub scout_cache_bytes: u64,
    pub scout_max_addrs: usize,
    pub allow_private_peers: bool,
    pub peers_stream_deadline: Duration,
    pub peers_per_ip_per_minute: u32,
    pub peers_streams_per_ip: u32,
    pub peers_streams_total: u32,
    pub client_ip_header: String,
    pub tunnel: TunnelSettings,
}

#[derive(Debug, Clone)]
pub struct TunnelSettings {
    pub connect_timeout: Duration,
    pub handshake_timeout: Duration,
    pub max_connections: usize,
    pub idle_timeout: Duration,
    pub session_timeout: Duration,
    pub sockets_per_session: usize,
    pub upgrades_per_minute: u32,
    pub max_pending_write: usize,
    pub sockets_per_ip: u32,
    pub max_sockets: u32,
    pub inbound_addr: Option<SocketAddr>,
    pub announce_port: u16,
    pub announce_interval: Duration,
    pub announce_dht: bool,
    pub inbound_per_session: usize,
    pub inbound_max: usize,
    pub inbound_pending: usize,
    pub announces_per_socket: usize,
    pub announces_max: usize,
    pub announces_per_ip: usize,
    pub announce_rounds_per_ip: u32,
    pub announce_rounds_max: u32,
}

impl TunnelSettings {
    pub fn without_dht_clash(mut self, dht_port: u16) -> Self {
        if let Some(addr) = self.inbound_addr {
            if addr.port() != 0 && addr.port() == dht_port {
                tracing::warn!(
                    port = dht_port,
                    "TUNNEL_INBOUND_ADDR uses DHT_PORT (both need UDP): inbound peers are off"
                );
                self.inbound_addr = None;
            }
        }
        self
    }

    pub fn from_env() -> Self {
        Self {
            connect_timeout: Duration::from_millis(env_range(
                "TUNNEL_CONNECT_TIMEOUT_MS",
                5_000,
                100,
                60_000,
            )),
            handshake_timeout: Duration::from_millis(env_range(
                "TUNNEL_HANDSHAKE_TIMEOUT_MS",
                10_000,
                100,
                60_000,
            )),
            max_connections: env_range("TUNNEL_MAX_CONNECTIONS", 6, 1, 64) as usize,
            idle_timeout: Duration::from_millis(env_range(
                "TUNNEL_IDLE_TIMEOUT_MS",
                90_000,
                1_000,
                600_000,
            )),
            session_timeout: Duration::from_secs(env_range(
                "TUNNEL_SESSION_TIMEOUT_S",
                7_200,
                5,
                86_400,
            )),
            sockets_per_session: env_range("TUNNEL_SOCKETS_PER_SESSION", 3, 1, 8) as usize,
            upgrades_per_minute: env_range("TUNNEL_UPGRADES_PER_MINUTE", 30, 1, 600) as u32,
            max_pending_write: env_range(
                "TUNNEL_MAX_PENDING_WRITE_BYTES",
                4 * MIB,
                64 * 1024,
                256 * MIB,
            ) as usize,
            sockets_per_ip: env_range("TUNNEL_SOCKETS_PER_IP", 12, 1, 1_000) as u32,
            max_sockets: env_range("TUNNEL_MAX_SOCKETS", 256, 1, 100_000) as u32,
            inbound_addr: env_addr("TUNNEL_INBOUND_ADDR"),
            announce_port: match env_range("TUNNEL_ANNOUNCE_PORT", 0, 0, 65_535) {
                port @ (0 | 1024..) => port as u16,
                port => {
                    tracing::warn!(
                        port,
                        "TUNNEL_ANNOUNCE_PORT below 1024, using the listener's"
                    );
                    0
                }
            },
            announce_interval: Duration::from_secs(env_range(
                "TUNNEL_ANNOUNCE_INTERVAL_S",
                900,
                60,
                3_600,
            )),
            announce_dht: env_flag_or("TUNNEL_ANNOUNCE_DHT", true),
            inbound_per_session: env_range("TUNNEL_INBOUND_PER_SESSION", 16, 1, 256) as usize,
            inbound_max: env_range("TUNNEL_INBOUND_MAX", 256, 1, 100_000) as usize,
            inbound_pending: env_range("TUNNEL_INBOUND_PENDING", 64, 1, 10_000) as usize,
            announces_per_socket: env_range("TUNNEL_ANNOUNCES_PER_SOCKET", 2, 1, 16) as usize,
            announces_max: env_range("TUNNEL_ANNOUNCES_MAX", 64, 1, 10_000) as usize,
            announces_per_ip: env_range("TUNNEL_ANNOUNCES_PER_IP", 4, 1, 1_000) as usize,
            announce_rounds_per_ip: env_range("TUNNEL_ANNOUNCE_ROUNDS_PER_IP_PER_MINUTE", 6, 1, 600)
                as u32,
            announce_rounds_max: env_range("TUNNEL_ANNOUNCE_ROUNDS_PER_MINUTE", 60, 1, 10_000)
                as u32,
        }
    }
}

#[derive(Debug, Clone)]
pub enum AllowedOrigins {
    None,
    Any,
    List(Vec<String>),
}

const DEFAULT_TRACKERS: &[&str] = &[
    "udp://tracker.opentrackr.org:1337/announce",
    "udp://open.tracker.cl:1337/announce",
    "udp://exodus.desync.com:6969/announce",
    "udp://tracker.torrent.eu.org:451/announce",
    "udp://open.stealth.si:80/announce",
    "udp://tracker.dler.org:6969/announce",
    "udp://open.demonii.com:1337/announce",
    "udp://explodie.org:6969/announce",
    "udp://tracker.qu.ax:6969/announce",
    "udp://tracker-udp.gbitt.info:80/announce",
];

const MIB: u64 = 1024 * 1024;

impl Config {
    pub fn scout_settings(&self) -> crate::scout::ScoutSettings {
        crate::scout::ScoutSettings {
            timeouts: crate::probe::ProbeTimeouts {
                connect: self.probe_connect_timeout,
                total: self.probe_timeout,
                unchoke_wait: self.probe_unchoke_wait,
            },
            max_per_hash: self.max_probe_peers.max(1),
            reprobe_after: self.scout_reprobe,
            half_life: self.scout_half_life,
            idle: self.scout_idle,
            cache_bytes: self.scout_cache_bytes,
            max_addrs: self.scout_max_addrs,
        }
    }

    pub fn info_settings(&self) -> crate::info::InfoSettings {
        crate::info::InfoSettings {
            deadline: self.metadata_deadline,
            cache_bytes: self.metadata_cache_bytes,
            max_entry_bytes: self.metadata_cache_max_entry_bytes,
            fetches: self.metadata_fetches,
            parallel: 3,
            connect_timeout: self.probe_connect_timeout,
        }
    }

    pub fn from_env() -> Self {
        let dht_port = env_parse("DHT_PORT", 6881u16);
        Config {
            bind_addr: env_parse("BIND_ADDR", "0.0.0.0:8080".parse().unwrap()),
            cache_ttl: env_secs("CACHE_TTL_SECS", 300),
            empty_cache_ttl: env_secs("EMPTY_CACHE_TTL_SECS", 30),
            deadline: env_millis("DEADLINE_MS", 3000),
            allowed_origins: AllowedOrigins::from_env(),
            default_trackers: default_trackers_from_env(),
            max_trackers: env_parse("MAX_TRACKERS", 20usize),
            peers_cache_bytes: env_parse("PEERS_CACHE_MB", 16u64).max(1) * MIB,
            dht_port,
            dht_bootstrap: dht_bootstrap_from_env(),
            probe_concurrency: env_parse("PROBE_CONCURRENCY", 256usize).max(1),
            max_probe_peers: env_parse("MAX_PROBE_PEERS", 1000usize),
            probe_connect_timeout: env_millis("PROBE_CONNECT_TIMEOUT_MS", 2500),
            probe_timeout: env_millis("PROBE_TIMEOUT_MS", 5000),
            probe_unchoke_wait: env_millis("PROBE_UNCHOKE_WAIT_MS", 2500),
            metadata_deadline: env_millis("METADATA_DEADLINE_MS", 15_000),
            metadata_cache_bytes: env_parse("METADATA_CACHE_MB", 32u64).max(1) * MIB,
            metadata_cache_max_entry_bytes: (env_parse("METADATA_CACHE_MAX_ENTRY_MB", 4u64).max(1)
                * MIB) as usize,
            metadata_fetches: env_parse("METADATA_FETCHES", 4usize).max(1),
            scout_per_stream: env_parse("SCOUT_PER_STREAM", 64usize).max(1),
            scout_reprobe: env_secs("SCOUT_REPROBE_SECS", 600),
            scout_half_life: env_secs("SCOUT_HALF_LIFE_SECS", 1800).max(Duration::from_secs(1)),
            scout_idle: env_secs("SCOUT_IDLE_SECS", 7200).max(Duration::from_secs(1)),
            scout_cache_bytes: env_parse("SCOUT_CACHE_MB", 16u64).max(1) * MIB,
            scout_max_addrs: env_parse("SCOUT_MAX_ADDRS", 1000usize).max(1),
            allow_private_peers: env_flag("ALLOW_PRIVATE_PEERS"),
            peers_stream_deadline: env_secs("PEERS_STREAM_SECS", 30)
                .clamp(Duration::from_secs(1), Duration::from_secs(120)),
            peers_per_ip_per_minute: env_parse("PEERS_PER_IP_PER_MINUTE", 30u32).max(1),
            peers_streams_per_ip: env_parse("PEERS_STREAMS_PER_IP", 4u32).max(1),
            peers_streams_total: env_parse("PEERS_STREAMS_TOTAL", 200u32).max(1),
            client_ip_header: env::var("CLIENT_IP_HEADER")
                .ok()
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "x-real-ip".to_string()),
            tunnel: TunnelSettings::from_env().without_dht_clash(dht_port),
        }
    }
}

impl AllowedOrigins {
    fn from_env() -> Self {
        match env::var("ALLOWED_ORIGINS") {
            Ok(raw) if raw.trim() == "*" => AllowedOrigins::Any,
            Ok(raw) if !raw.trim().is_empty() => {
                let list = raw
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect::<Vec<_>>();
                if list.is_empty() {
                    AllowedOrigins::None
                } else {
                    AllowedOrigins::List(list)
                }
            }
            _ => AllowedOrigins::None,
        }
    }
}

fn default_trackers_from_env() -> Vec<String> {
    match env::var("DEFAULT_TRACKERS") {
        Ok(raw) => raw
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect(),
        Err(_) => DEFAULT_TRACKERS.iter().map(|s| s.to_string()).collect(),
    }
}

fn dht_bootstrap_from_env() -> Option<Vec<String>> {
    parse_dht_bootstrap(env::var("DHT_BOOTSTRAP").ok().as_deref())
}

fn parse_dht_bootstrap(raw: Option<&str>) -> Option<Vec<String>> {
    let raw = raw?.trim();
    if raw.is_empty() {
        return None;
    }
    if raw.eq_ignore_ascii_case("none") || raw.eq_ignore_ascii_case("off") {
        return Some(Vec::new());
    }
    Some(
        raw.split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect(),
    )
}

fn env_parse<T: std::str::FromStr>(key: &str, default: T) -> T {
    match env::var(key) {
        Ok(raw) => raw.trim().parse().unwrap_or_else(|_| {
            tracing::warn!(key, value = %raw, "invalid config value, using default");
            default
        }),
        Err(_) => default,
    }
}

fn env_flag(key: &str) -> bool {
    let Ok(raw) = env::var(key) else {
        return false;
    };
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" => true,
        "" | "0" | "false" => false,
        _ => {
            tracing::warn!(key, value = %raw, "invalid switch, leaving it off");
            false
        }
    }
}

fn env_flag_or(key: &str, default: bool) -> bool {
    let Ok(raw) = env::var(key) else {
        return default;
    };
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" => true,
        "0" | "false" => false,
        "" => default,
        _ => {
            tracing::warn!(key, value = %raw, "invalid switch, using the default");
            default
        }
    }
}

fn env_addr(key: &str) -> Option<SocketAddr> {
    let raw = env::var(key).ok()?;
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    match raw.parse() {
        Ok(addr) => Some(addr),
        Err(_) => {
            tracing::warn!(key, value = %raw, "invalid address, leaving it unset");
            None
        }
    }
}

fn env_range(key: &str, default: u64, min: u64, max: u64) -> u64 {
    let value = env_parse(key, default);
    if (min..=max).contains(&value) {
        value
    } else {
        tracing::warn!(
            key,
            value,
            min,
            max,
            "config value out of range, using default"
        );
        default
    }
}

fn env_secs(key: &str, default_secs: u64) -> Duration {
    Duration::from_secs(env_parse(key, default_secs))
}

fn env_millis(key: &str, default_millis: u64) -> Duration {
    Duration::from_millis(env_parse(key, default_millis))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dht_bootstrap_defaults_none_or_a_list() {
        assert_eq!(parse_dht_bootstrap(None), None);
        assert_eq!(parse_dht_bootstrap(Some(" ")), None);
        assert_eq!(parse_dht_bootstrap(Some("none")), Some(vec![]));
        assert_eq!(parse_dht_bootstrap(Some("OFF")), Some(vec![]));
        assert_eq!(
            parse_dht_bootstrap(Some("127.0.0.1:6881, router.example:6881,")),
            Some(vec![
                "127.0.0.1:6881".to_string(),
                "router.example:6881".to_string()
            ])
        );
    }

    #[test]
    fn the_inbound_port_cannot_be_the_dht_port() {
        let with = |addr: &str| TunnelSettings {
            inbound_addr: Some(addr.parse().unwrap()),
            ..TunnelSettings::from_env()
        };
        assert_eq!(
            with("0.0.0.0:6881").without_dht_clash(6881).inbound_addr,
            None
        );
        let other = with("0.0.0.0:6883").without_dht_clash(6881);
        assert_eq!(other.inbound_addr, Some("0.0.0.0:6883".parse().unwrap()));
        let any = with("127.0.0.1:0").without_dht_clash(6881);
        assert!(any.inbound_addr.is_some());
    }
}
