use super::codec::fail_reason;
use super::gate::{self, Gate};
use super::stream::PeerStream;
use crate::peerwire::HANDSHAKE_LEN;
use crate::utp::socket::{UtpAcceptor, UtpSocket, UtpStream};
use bytes::{Bytes, BytesMut};
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::task::JoinSet;

pub const MAX_ALTERNATES: usize = 2;

pub type Passed = (PeerStream, Bytes, [u8; 8], [u8; 20]);

pub async fn exchange(
    mut stream: PeerStream,
    ours: [u8; HANDSHAKE_LEN],
    info_hash: [u8; 20],
    timeout: Duration,
) -> Result<Passed, u8> {
    let run = async {
        stream
            .write_all(&ours)
            .await
            .map_err(|_| fail_reason::REMOTE_CLOSED)?;
        let mut buf = BytesMut::with_capacity(HANDSHAKE_LEN + 4096);
        loop {
            match stream.read_buf(&mut buf).await {
                Ok(0) | Err(_) => return Err(fail_reason::REMOTE_CLOSED),
                Ok(_) => match gate::check(&buf, &info_hash) {
                    Gate::NeedMore => {
                        if buf.capacity() == buf.len() {
                            buf.reserve(4096);
                        }
                    }
                    Gate::Rejected(reason) => return Err(reason),
                    Gate::Accepted { reserved, peer_id } => {
                        let extra = buf.split_off(HANDSHAKE_LEN).freeze();
                        return Ok((extra, reserved, peer_id));
                    }
                },
            }
        }
    };
    match tokio::time::timeout(timeout, run).await {
        Err(_) => Err(fail_reason::TIMEOUT),
        Ok(Err(reason)) => Err(reason),
        Ok(Ok((extra, reserved, peer_id))) => Ok((stream, extra, reserved, peer_id)),
    }
}

pub fn connect_failure(e: &std::io::Error) -> u8 {
    match e.kind() {
        std::io::ErrorKind::TimedOut => fail_reason::TIMEOUT,
        std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionRefused => {
            fail_reason::REFUSED
        }
        _ => fail_reason::INTERNAL_ERROR,
    }
}

type Connecting = Pin<Box<dyn Future<Output = std::io::Result<UtpStream>> + Send>>;

pub async fn dial(
    socket: UtpSocket,
    addr: SocketAddr,
    ours: [u8; HANDSHAKE_LEN],
    info_hash: [u8; 20],
    connect_timeout: Duration,
    handshake_timeout: Duration,
) -> Result<Passed, u8> {
    let mut gate: Option<UtpAcceptor> = socket.expect(addr).ok();
    let mut connect: Option<Connecting> = Some(Box::pin({
        let socket = socket.clone();
        async move { socket.connect(addr).await }
    }));
    let window = tokio::time::sleep(connect_timeout);
    tokio::pin!(window);
    let mut tries: JoinSet<Result<Passed, u8>> = JoinSet::new();
    let mut alternates = 0;
    let mut reason = fail_reason::TIMEOUT;
    let mut gated = false;
    let start = |tries: &mut JoinSet<Result<Passed, u8>>, stream: UtpStream| {
        tries.spawn(exchange(
            PeerStream::Utp(stream),
            ours,
            info_hash,
            handshake_timeout,
        ));
    };
    loop {
        if connect.is_none() && gate.is_none() && tries.is_empty() {
            return Err(reason);
        }
        tokio::select! {
            r = async { connect.as_mut().expect("polled only while some").await }, if connect.is_some() => {
                connect = None;
                match r {
                    Ok(stream) => start(&mut tries, stream),
                    Err(e) if !gated => reason = connect_failure(&e),
                    Err(_) => {}
                }
            }
            r = async { gate.as_ref().expect("polled only while some").accept().await }, if gate.is_some() => {
                match r {
                    Ok(stream) => {
                        alternates += 1;
                        start(&mut tries, stream);
                        if alternates >= MAX_ALTERNATES {
                            gate = None;
                        }
                    }
                    Err(_) => gate = None,
                }
            }
            () = &mut window, if connect.is_some() || gate.is_some() => {
                connect = None;
                gate = None;
            }
            Some(done) = tries.join_next() => {
                match done {
                    Ok(Ok(passed)) => return Ok(passed),
                    Ok(Err(r)) => {
                        reason = r;
                        gated = true;
                    }
                    Err(_) => {}
                }
            }
        }
    }
}
