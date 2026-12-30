pub mod http;
pub mod udp;

use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;
use thiserror::Error;

#[derive(Debug, Error, Clone)]
pub enum TrackerError {
    #[error("unsupported tracker scheme: {0}")]
    UnsupportedScheme(String),
    #[error("invalid tracker url: {0}")]
    InvalidUrl(String),
    #[error("dns resolution failed: {0}")]
    Dns(String),
    #[error("no public address for tracker host")]
    NoPublicAddress,
    #[error("network error: {0}")]
    Io(String),
    #[error("tracker reported a failure: {0}")]
    TrackerFailure(String),
    #[error("malformed tracker response: {0}")]
    Malformed(String),
    #[error("timed out")]
    Timeout,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnnounceEvent {
    None,
    Started,
    Stopped,
}

#[derive(Debug, Clone)]
pub struct AnnounceParams {
    pub info_hash: [u8; 20],
    pub peer_id: [u8; 20],
    pub port: u16,
    pub key: u32,
    pub numwant: i32,
    pub left: u64,
    pub event: AnnounceEvent,
    pub allow_private: bool,
}

impl AnnounceParams {
    /// For a lookup, which only wants addresses. Trackers list whoever announces, so the port is one
    /// nobody may dial (below `netguard::MIN_PORT`): a later lookup would count us as a dead peer.
    /// Something is left to download because some trackers name no seeds to a seed.
    pub fn new(info_hash: [u8; 20]) -> Self {
        let mut peer_id = [0u8; 20];
        peer_id[0..8].copy_from_slice(b"-MS0001-");
        rand::Rng::fill(&mut rand::thread_rng(), &mut peer_id[8..]);
        Self {
            info_hash,
            peer_id,
            port: 1,
            key: rand::random(),
            numwant: 200,
            left: 1,
            event: AnnounceEvent::Started,
            allow_private: false,
        }
    }
}

pub async fn announce(
    http_client: &reqwest::Client,
    tracker_url: &str,
    params: &AnnounceParams,
    per_call_timeout: Duration,
) -> Result<Vec<SocketAddr>, TrackerError> {
    let url = url::Url::parse(tracker_url).map_err(|e| TrackerError::InvalidUrl(e.to_string()))?;
    match url.scheme() {
        "udp" => udp::announce(&url, params, per_call_timeout).await,
        "http" | "https" => http::announce(http_client, &url, params, per_call_timeout).await,
        other => Err(TrackerError::UnsupportedScheme(other.to_string())),
    }
}

fn parse_compact_v4(data: &[u8]) -> Vec<SocketAddr> {
    data.chunks_exact(6)
        .map(|c| {
            let ip = Ipv4Addr::new(c[0], c[1], c[2], c[3]);
            let port = u16::from_be_bytes([c[4], c[5]]);
            SocketAddr::from((ip, port))
        })
        .collect()
}

fn parse_compact_v6(data: &[u8]) -> Vec<SocketAddr> {
    data.chunks_exact(18)
        .map(|c| {
            let mut octets = [0u8; 16];
            octets.copy_from_slice(&c[0..16]);
            let ip = Ipv6Addr::from(octets);
            let port = u16::from_be_bytes([c[16], c[17]]);
            SocketAddr::from((ip, port))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_compact_v4() {
        let data = [1, 2, 3, 4, 0x1A, 0xE1];
        let peers = parse_compact_v4(&data);
        assert_eq!(peers[0].to_string(), "1.2.3.4:6881");
        assert_eq!(parse_compact_v4(&[&data[..], &[9, 9]].concat()).len(), 1);
    }

    #[test]
    fn parses_compact_v6() {
        let mut data = [0u8; 18];
        data[15] = 1;
        data[16..18].copy_from_slice(&6881u16.to_be_bytes());
        let peers = parse_compact_v6(&data);
        assert_eq!(peers[0].ip().to_string(), "::1");
        assert_eq!(peers[0].port(), 6881);
    }
}
