use super::{AnnounceEvent, AnnounceParams, TrackerError};
use crate::netguard;
use rand::random;
use std::net::SocketAddr;
use std::time::Duration;
use tokio::net::UdpSocket;
use tokio::time::timeout as tokio_timeout;

const PROTOCOL_ID: u64 = 0x0000_0417_2710_1980;
const ACTION_CONNECT: u32 = 0;
const ACTION_ANNOUNCE: u32 = 1;
const ACTION_ERROR: u32 = 3;
const FIRST_WAIT: Duration = Duration::from_secs(3);

pub async fn announce(
    url: &url::Url,
    params: &AnnounceParams,
    deadline: Duration,
) -> Result<Vec<SocketAddr>, TrackerError> {
    let host = url
        .host_str()
        .ok_or_else(|| TrackerError::InvalidUrl("missing host".into()))?;
    let port = url
        .port()
        .ok_or_else(|| TrackerError::InvalidUrl("missing port".into()))?;

    let remote = resolve_public(host, port, params.allow_private).await?;

    let bind_addr = match remote {
        SocketAddr::V4(_) => "0.0.0.0:0",
        SocketAddr::V6(_) => "[::]:0",
    };
    let socket = UdpSocket::bind(bind_addr)
        .await
        .map_err(|e| TrackerError::Io(e.to_string()))?;
    socket
        .connect(remote)
        .await
        .map_err(|e| TrackerError::Io(e.to_string()))?;

    let per_attempt = (deadline / 4).clamp(Duration::from_millis(200), FIRST_WAIT);

    let connection_id = do_connect(&socket, per_attempt).await?;
    let peers = do_announce(&socket, connection_id, params, per_attempt).await?;
    Ok(if remote.is_ipv6() {
        super::parse_compact_v6(&peers)
    } else {
        super::parse_compact_v4(&peers)
    })
}

async fn resolve_public(
    host: &str,
    port: u16,
    allow_private: bool,
) -> Result<SocketAddr, TrackerError> {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let mut addrs = tokio::net::lookup_host((host, port))
        .await
        .map_err(|e| TrackerError::Dns(e.to_string()))?;
    addrs
        .find(|a| allow_private || netguard::is_public(a.ip()))
        .ok_or(TrackerError::NoPublicAddress)
}

async fn do_connect(socket: &UdpSocket, per_attempt: Duration) -> Result<u64, TrackerError> {
    let transaction_id: u32 = random();
    let mut req = [0u8; 16];
    req[0..8].copy_from_slice(&PROTOCOL_ID.to_be_bytes());
    req[8..12].copy_from_slice(&ACTION_CONNECT.to_be_bytes());
    req[12..16].copy_from_slice(&transaction_id.to_be_bytes());

    let mut buf = [0u8; 16];
    for attempt in 0u32..2 {
        socket
            .send(&req)
            .await
            .map_err(|e| TrackerError::Io(e.to_string()))?;
        let attempt_timeout = per_attempt * (attempt + 1);
        match tokio_timeout(attempt_timeout, socket.recv(&mut buf)).await {
            Ok(Ok(n)) if n >= 16 => {
                let action = u32::from_be_bytes(buf[0..4].try_into().unwrap());
                let recv_txn = u32::from_be_bytes(buf[4..8].try_into().unwrap());
                if recv_txn != transaction_id {
                    continue;
                }
                if action == ACTION_ERROR {
                    return Err(TrackerError::TrackerFailure(
                        String::from_utf8_lossy(&buf[8..n]).into_owned(),
                    ));
                }
                if action != ACTION_CONNECT {
                    return Err(TrackerError::Malformed(
                        "unexpected action in connect response".into(),
                    ));
                }
                return Ok(u64::from_be_bytes(buf[8..16].try_into().unwrap()));
            }
            Ok(Ok(_)) => continue,
            Ok(Err(e)) => return Err(TrackerError::Io(e.to_string())),
            Err(_) => continue,
        }
    }
    Err(TrackerError::Timeout)
}

async fn do_announce(
    socket: &UdpSocket,
    connection_id: u64,
    params: &AnnounceParams,
    per_attempt: Duration,
) -> Result<Vec<u8>, TrackerError> {
    let transaction_id: u32 = random();
    let mut req = [0u8; 98];
    req[0..8].copy_from_slice(&connection_id.to_be_bytes());
    req[8..12].copy_from_slice(&ACTION_ANNOUNCE.to_be_bytes());
    req[12..16].copy_from_slice(&transaction_id.to_be_bytes());
    req[16..36].copy_from_slice(&params.info_hash);
    req[36..56].copy_from_slice(&params.peer_id);
    req[64..72].copy_from_slice(&params.left.to_be_bytes());
    let event: u32 = match params.event {
        AnnounceEvent::None => 0,
        AnnounceEvent::Started => 2,
        AnnounceEvent::Stopped => 3,
    };
    req[80..84].copy_from_slice(&event.to_be_bytes());
    req[88..92].copy_from_slice(&params.key.to_be_bytes());
    req[92..96].copy_from_slice(&params.numwant.to_be_bytes());
    req[96..98].copy_from_slice(&params.port.to_be_bytes());

    let mut buf = vec![0u8; 4096];
    for attempt in 0u32..2 {
        socket
            .send(&req)
            .await
            .map_err(|e| TrackerError::Io(e.to_string()))?;
        let attempt_timeout = per_attempt * (attempt + 1);
        match tokio_timeout(attempt_timeout, socket.recv(&mut buf)).await {
            Ok(Ok(n)) if n >= 20 => {
                let action = u32::from_be_bytes(buf[0..4].try_into().unwrap());
                let recv_txn = u32::from_be_bytes(buf[4..8].try_into().unwrap());
                if recv_txn != transaction_id {
                    continue;
                }
                if action == ACTION_ERROR {
                    return Err(TrackerError::TrackerFailure(
                        String::from_utf8_lossy(&buf[8..n]).into_owned(),
                    ));
                }
                if action != ACTION_ANNOUNCE {
                    return Err(TrackerError::Malformed(
                        "unexpected action in announce response".into(),
                    ));
                }
                return Ok(buf[20..n].to_vec());
            }
            Ok(Ok(_)) => continue,
            Ok(Err(e)) => return Err(TrackerError::Io(e.to_string())),
            Err(_) => continue,
        }
    }
    Err(TrackerError::Timeout)
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn answered(bind: &str, peers: &'static [u8]) -> (Vec<SocketAddr>, Vec<u8>) {
        let tracker = UdpSocket::bind(bind).await.unwrap();
        let url = format!("udp://{}/announce", tracker.local_addr().unwrap());
        let serve = async move {
            let mut buf = [0u8; 256];
            loop {
                let (n, from) = tracker.recv_from(&mut buf).await.unwrap();
                let announce = n >= 98;
                let mut reply = u32::from(announce).to_be_bytes().to_vec();
                reply.extend_from_slice(&buf[12..16]);
                reply.extend_from_slice(if announce { &[0; 12] } else { &[7; 8] });
                if announce {
                    reply.extend_from_slice(peers);
                }
                tracker.send_to(&reply, from).await.unwrap();
                if announce {
                    return buf[..n].to_vec();
                }
            }
        };
        let mut params = AnnounceParams::new([9; 20]);
        params.allow_private = true;
        let url = url::Url::parse(&url).unwrap();
        let (found, request) = tokio::join!(announce(&url, &params, Duration::from_secs(4)), serve);
        (found.unwrap(), request)
    }

    #[tokio::test]
    async fn a_lookup_announces_a_leecher_on_a_port_nobody_dials() {
        let (peers, request) = answered("127.0.0.1:0", &[1, 2, 3, 4, 0x1A, 0xE1]).await;
        assert_eq!(peers, ["1.2.3.4:6881".parse().unwrap()]);
        assert_eq!(request[16..36], [9; 20]);
        assert_eq!(request[64..72], 1u64.to_be_bytes());
        let port = u16::from_be_bytes(request[96..98].try_into().unwrap());
        assert!(port > 0 && port < netguard::MIN_PORT);
    }

    #[tokio::test]
    async fn a_tracker_reached_over_ipv6_names_ipv6_peers() {
        const PEER: &[u8] = &[
            0x20, 0x01, 0x48, 0x60, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0x1A, 0xE1,
        ];
        let (peers, _) = answered("[::1]:0", PEER).await;
        assert_eq!(peers, ["[2001:4860::1]:6881".parse().unwrap()]);
    }
}
