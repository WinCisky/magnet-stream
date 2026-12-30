use crate::config::Config;
use crate::dht::DhtClient;
use crate::netguard;
use crate::tracker::{self, AnnounceParams};
use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;
use tokio::task::JoinSet;

#[derive(Debug, Clone)]
pub struct LookupResult {
    pub peers: Vec<SocketAddr>,
    pub ttl: Duration,
}

pub struct Lookup {
    http_client: reqwest::Client,
    dht: Option<Arc<DhtClient>>,
    allow_private_trackers: bool,
}

impl Lookup {
    pub fn new(http_client: reqwest::Client, dht: Arc<DhtClient>) -> Self {
        Self {
            http_client,
            dht: Some(dht),
            allow_private_trackers: false,
        }
    }

    #[cfg(test)]
    pub fn trackers_only_for_tests(http_client: reqwest::Client) -> Self {
        Self {
            http_client,
            dht: None,
            allow_private_trackers: true,
        }
    }

    pub async fn run_streaming_for(
        &self,
        info_hash: [u8; 20],
        magnet_trackers: Vec<String>,
        cfg: &Config,
        deadline: Duration,
        found_tx: Option<UnboundedSender<Vec<SocketAddr>>>,
    ) -> LookupResult {
        let trackers = merge_trackers(magnet_trackers, &cfg.default_trackers, cfg.max_trackers);
        let mut params = AnnounceParams::new(info_hash);
        params.allow_private = self.allow_private_trackers;
        let allow_private_peers = cfg.allow_private_peers;
        let usable = |addr: &SocketAddr| netguard::tunnel_may_dial(addr, allow_private_peers);

        let mut join_set = JoinSet::new();
        for url in trackers {
            let http_client = self.http_client.clone();
            let params = params.clone();
            join_set.spawn(async move {
                match tokio::time::timeout(
                    deadline,
                    tracker::announce(&http_client, &url, &params, deadline),
                )
                .await
                {
                    Ok(Ok(peers)) => peers,
                    Ok(Err(_)) | Err(_) => Vec::new(),
                }
            });
        }

        let dht = self.dht.clone();
        let dht_tx = found_tx.clone();
        let dht_handle = tokio::spawn(async move {
            match dht {
                Some(dht) => dht.get_peers(info_hash, deadline, dht_tx).await,
                None => Vec::new(),
            }
        });

        let mut all_peers: HashSet<SocketAddr> = HashSet::new();

        while let Some(joined) = join_set.join_next().await {
            if let Ok(found) = joined {
                if let Some(tx) = &found_tx {
                    let batch: Vec<SocketAddr> = found.iter().copied().filter(usable).collect();
                    if !batch.is_empty() {
                        let _ = tx.send(batch);
                    }
                }
                all_peers.extend(found.into_iter().filter(usable));
            }
        }

        let dht_peers = dht_handle.await.unwrap_or_default();
        all_peers.extend(dht_peers.into_iter().filter(usable));

        let mut peers: Vec<SocketAddr> = all_peers.into_iter().collect();
        peers.sort();

        let ttl = if peers.is_empty() {
            cfg.empty_cache_ttl
        } else {
            cfg.cache_ttl
        };

        LookupResult { peers, ttl }
    }
}

fn merge_trackers(magnet_trackers: Vec<String>, defaults: &[String], max: usize) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for t in magnet_trackers.into_iter().chain(defaults.iter().cloned()) {
        if result.len() >= max {
            break;
        }
        if seen.insert(t.clone()) {
            result.push(t);
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_trackers_dedupes_and_prefers_magnet_order() {
        let magnet = vec!["udp://a".to_string(), "udp://b".to_string()];
        let defaults = vec!["udp://b".to_string(), "udp://c".to_string()];
        let merged = merge_trackers(magnet, &defaults, 10);
        assert_eq!(merged, vec!["udp://a", "udp://b", "udp://c"]);
    }

    #[test]
    fn merge_trackers_respects_cap() {
        let magnet = vec!["udp://a".to_string(), "udp://b".to_string()];
        let defaults = vec!["udp://c".to_string()];
        let merged = merge_trackers(magnet, &defaults, 2);
        assert_eq!(merged, vec!["udp://a", "udp://b"]);
    }
}
