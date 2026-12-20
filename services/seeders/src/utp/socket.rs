use std::collections::{HashMap, VecDeque};
use std::future::{pending, poll_fn};
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::task::{Context, Poll, Waker};
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::UdpSocket;
use tokio::sync::Notify;
use tokio::task::AbortHandle;

use super::conn::{self, accept_recv_id, CloseReason, Connection, State};
use super::packet::{Packet, PacketType, SeqNr};

const RECV_BATCH: usize = 256;
const MAX_DATAGRAM: usize = 65_535;

#[derive(Debug, Clone)]
pub struct SocketConfig {
    pub conn: conn::Config,
    pub max_connections: usize,
    pub max_connections_per_ip: usize,
    pub max_half_open: usize,
    pub max_half_open_per_ip: usize,
    pub accept_backlog: usize,
    pub linger: Duration,
}

impl Default for SocketConfig {
    fn default() -> Self {
        Self {
            conn: conn::Config::default(),
            max_connections: 256,
            max_connections_per_ip: 8,
            max_half_open: 64,
            max_half_open_per_ip: 4,
            accept_backlog: 32,
            linger: Duration::from_secs(10),
        }
    }
}

impl SocketConfig {
    fn sanitized(mut self) -> Self {
        self.max_connections = self.max_connections.max(1);
        self.max_connections_per_ip = self.max_connections_per_ip.max(1);
        self.max_half_open = self.max_half_open.max(1);
        self.max_half_open_per_ip = self.max_half_open_per_ip.max(1);
        self.accept_backlog = self.accept_backlog.max(1);
        self
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SocketStats {
    pub datagrams_received: u64,
    pub datagrams_sent: u64,
    pub send_errors: u64,
    pub dropped_malformed: u64,
    pub dropped_unknown: u64,
    pub dropped_syn_no_gate: u64,
    pub dropped_syn_limit: u64,
    pub dropped_syn_collision: u64,
    pub syn_accepted: u64,
    pub inbound_connected: u64,
    pub outbound_connected: u64,
    pub connect_failed: u64,
    pub half_open_dropped: u64,
    pub linger_aborted: u64,
}

pub type AddressFilter = Arc<dyn Fn(SocketAddr) -> bool + Send + Sync>;

type Key = (SocketAddr, u16);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Owner {
    Stream,
    Detached { until: Instant },
    Connect(u64),
    ConnectAlt(u64),
    Gate(u64),
    Queued(u64),
}

struct Entry {
    conn: Connection,
    owner: Owner,
    half_open: bool,
    shutdown: bool,
    read_waker: Option<Waker>,
    write_waker: Option<Waker>,
}

enum Scope {
    Any(Option<AddressFilter>),
    Addr(SocketAddr),
}

struct Gate {
    id: u64,
    scope: Scope,
    pending: usize,
    ready: VecDeque<Key>,
    waker: Option<Waker>,
}

struct PendingConnect {
    id: u64,
    addr: SocketAddr,
    keys: Vec<Key>,
    result: Option<io::Result<Key>>,
    waker: Option<Waker>,
}

#[derive(Default, Clone, Copy)]
struct IpCount {
    conns: usize,
    half_open: usize,
}

struct Inner {
    cfg: SocketConfig,
    conns: HashMap<Key, Entry>,
    ips: HashMap<IpAddr, IpCount>,
    half_open: usize,
    gates: Vec<Gate>,
    connects: Vec<PendingConnect>,
    next_id: u64,
    stats: SocketStats,
    out: Vec<u8>,
    wake: Vec<Waker>,
}

struct Shared {
    socket: Arc<UdpSocket>,
    local: SocketAddr,
    inner: Mutex<Inner>,
    notify: Arc<Notify>,
    driver: Mutex<Option<AbortHandle>>,
}

impl Drop for Shared {
    fn drop(&mut self) {
        let handle = self.driver.get_mut().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = handle.take() {
            handle.abort();
        }
    }
}

struct Locked<'a> {
    guard: Option<MutexGuard<'a, Inner>>,
}

impl std::ops::Deref for Locked<'_> {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        self.guard.as_ref().expect("held until drop")
    }
}

impl std::ops::DerefMut for Locked<'_> {
    fn deref_mut(&mut self) -> &mut Inner {
        self.guard.as_mut().expect("held until drop")
    }
}

impl Drop for Locked<'_> {
    fn drop(&mut self) {
        let wake = self
            .guard
            .as_mut()
            .map(|g| std::mem::take(&mut g.wake))
            .unwrap_or_default();
        self.guard = None;
        for w in wake {
            w.wake();
        }
    }
}

impl Shared {
    fn lock(&self) -> Locked<'_> {
        Locked {
            guard: Some(self.inner.lock().unwrap_or_else(|e| e.into_inner())),
        }
    }
}

fn canonical(addr: SocketAddr) -> IpAddr {
    addr.ip().to_canonical()
}

fn close_error(reason: CloseReason) -> io::Error {
    let kind = match reason {
        CloseReason::Graceful => io::ErrorKind::BrokenPipe,
        CloseReason::Reset => io::ErrorKind::ConnectionReset,
        CloseReason::Aborted => io::ErrorKind::ConnectionAborted,
        CloseReason::ConnectTimeout
        | CloseReason::HandshakeTimeout
        | CloseReason::RetransmitTimeout
        | CloseReason::IdleTimeout => io::ErrorKind::TimedOut,
    };
    io::Error::new(kind, reason.code())
}

fn limit_error() -> io::Error {
    io::Error::other("utp connection limit")
}

impl Inner {
    fn new(cfg: SocketConfig) -> Self {
        Self {
            cfg,
            conns: HashMap::new(),
            ips: HashMap::new(),
            half_open: 0,
            gates: Vec::new(),
            connects: Vec::new(),
            next_id: 1,
            stats: SocketStats::default(),
            out: Vec::with_capacity(conn::MAX_PAYLOAD + 64),
            wake: Vec::new(),
        }
    }

    fn id(&mut self) -> u64 {
        self.next_id += 1;
        self.next_id
    }

    fn flush(&mut self, now: Instant, key: Key, socket: &UdpSocket) {
        let Some(e) = self.conns.get_mut(&key) else {
            return;
        };
        while e.conn.poll_transmit(now, &mut self.out) {
            match socket.try_send_to(&self.out, key.0) {
                Ok(_) => self.stats.datagrams_sent += 1,
                Err(_) => self.stats.send_errors += 1,
            }
        }
    }

    fn insert(&mut self, key: Key, conn: Connection, owner: Owner, half_open: bool) {
        let ip = self.ips.entry(canonical(key.0)).or_default();
        ip.conns += 1;
        if half_open {
            ip.half_open += 1;
            self.half_open += 1;
        }
        self.conns.insert(
            key,
            Entry {
                conn,
                owner,
                half_open,
                shutdown: false,
                read_waker: None,
                write_waker: None,
            },
        );
    }

    fn uncount_half_open(&mut self, key: Key) {
        let Some(e) = self.conns.get_mut(&key) else {
            return;
        };
        if !e.half_open {
            return;
        }
        e.half_open = false;
        self.half_open -= 1;
        if let Some(ip) = self.ips.get_mut(&canonical(key.0)) {
            ip.half_open = ip.half_open.saturating_sub(1);
        }
    }

    fn remove(&mut self, key: Key) {
        self.uncount_half_open(key);
        let Some(mut e) = self.conns.remove(&key) else {
            return;
        };
        let ip = canonical(key.0);
        if let Some(c) = self.ips.get_mut(&ip) {
            c.conns = c.conns.saturating_sub(1);
            if c.conns == 0 {
                self.ips.remove(&ip);
            }
        }
        self.wake.extend(e.read_waker.take());
        self.wake.extend(e.write_waker.take());
    }

    fn gate_mut(&mut self, id: u64) -> Option<&mut Gate> {
        self.gates.iter_mut().find(|g| g.id == id)
    }

    fn resolve_connect(&mut self, id: u64, result: io::Result<Key>) {
        let Some(p) = self.connects.iter_mut().find(|p| p.id == id) else {
            return;
        };
        let winner = result.as_ref().ok().copied();
        let others: Vec<Key> = p.keys.drain(..).filter(|k| Some(*k) != winner).collect();
        if winner.is_none() {
            self.stats.connect_failed += 1;
        }
        p.result = Some(result);
        self.wake.extend(p.waker.take());
        for k in others {
            if self.conns.get(&k).is_some_and(|e| e.half_open) {
                self.stats.half_open_dropped += 1;
            }
            self.remove(k);
        }
    }

    fn settle(&mut self, key: Key) {
        let Some(e) = self.conns.get_mut(&key) else {
            return;
        };
        let state = e.conn.state();
        let established = matches!(state, State::Connected | State::TimeWait);
        let closed = e.conn.is_closed();
        if state != State::SynRecv && e.half_open {
            self.uncount_half_open(key);
        }
        let Some(e) = self.conns.get_mut(&key) else {
            return;
        };
        match e.owner {
            Owner::Stream => {
                self.wake.extend(e.read_waker.take());
                self.wake.extend(e.write_waker.take());
            }
            Owner::Detached { .. } => {
                let mut sink = [0u8; 4096];
                while e.conn.read(&mut sink) > 0 {}
                if closed {
                    self.remove(key);
                }
            }
            Owner::Connect(id) | Owner::ConnectAlt(id) => {
                let outbound = matches!(e.owner, Owner::Connect(_));
                if established {
                    e.owner = Owner::Stream;
                    if outbound {
                        self.stats.outbound_connected += 1;
                    } else {
                        self.stats.inbound_connected += 1;
                    }
                    self.resolve_connect(id, Ok(key));
                } else if closed {
                    let reason = e.conn.close_reason().unwrap_or(CloseReason::Aborted);
                    if outbound {
                        self.resolve_connect(id, Err(close_error(reason)));
                    } else {
                        self.stats.half_open_dropped += 1;
                    }
                    self.remove(key);
                    if let Some(p) = self.connects.iter_mut().find(|p| p.id == id) {
                        p.keys.retain(|k| *k != key);
                    }
                }
            }
            Owner::Gate(id) => {
                if established {
                    e.owner = Owner::Queued(id);
                    self.stats.inbound_connected += 1;
                    if let Some(g) = self.gate_mut(id) {
                        g.pending = g.pending.saturating_sub(1);
                        g.ready.push_back(key);
                        let w = g.waker.take();
                        self.wake.extend(w);
                    }
                } else if closed {
                    self.stats.half_open_dropped += 1;
                    if let Some(g) = self.gate_mut(id) {
                        g.pending = g.pending.saturating_sub(1);
                    }
                    self.remove(key);
                }
            }
            Owner::Queued(id) => {
                if closed {
                    if let Some(g) = self.gate_mut(id) {
                        g.ready.retain(|k| *k != key);
                    }
                    self.remove(key);
                }
            }
        }
    }

    fn on_datagram(&mut self, now: Instant, data: &[u8], from: SocketAddr, socket: &UdpSocket) {
        self.stats.datagrams_received += 1;
        let Ok(packet) = Packet::decode(data) else {
            self.stats.dropped_malformed += 1;
            return;
        };
        let h = packet.header;
        let id = if h.packet_type == PacketType::Syn {
            accept_recv_id(h.connection_id)
        } else {
            h.connection_id
        };
        let key = (from, id);
        if let Some(e) = self.conns.get_mut(&key) {
            e.conn.handle_packet(now, &packet);
            self.flush(now, key, socket);
            self.settle(key);
            return;
        }
        if h.packet_type != PacketType::Syn {
            self.stats.dropped_unknown += 1;
            return;
        }
        self.on_syn(now, key, &packet, socket);
    }

    fn gate_for(&self, from: SocketAddr) -> Option<Owner> {
        if let Some(g) = self
            .gates
            .iter()
            .find(|g| matches!(g.scope, Scope::Addr(a) if a == from))
        {
            return Some(Owner::Gate(g.id));
        }
        if let Some(p) = self
            .connects
            .iter()
            .find(|p| p.addr == from && p.result.is_none())
        {
            return Some(Owner::ConnectAlt(p.id));
        }
        self.gates.iter().find_map(|g| match &g.scope {
            Scope::Any(filter) if filter.as_ref().is_none_or(|f| f(from)) => {
                Some(Owner::Gate(g.id))
            }
            _ => None,
        })
    }

    fn on_syn(&mut self, now: Instant, key: Key, packet: &Packet<'_>, socket: &UdpSocket) {
        let from = key.0;
        let Some(owner) = self.gate_for(from) else {
            self.stats.dropped_syn_no_gate += 1;
            return;
        };
        if self
            .conns
            .contains_key(&(from, packet.header.connection_id))
        {
            self.stats.dropped_syn_collision += 1;
            return;
        }
        let ip = self.ips.get(&canonical(from)).copied().unwrap_or_default();
        let backlog_full = match owner {
            Owner::Gate(id) => self
                .gates
                .iter()
                .find(|g| g.id == id)
                .is_none_or(|g| g.pending + g.ready.len() >= self.cfg.accept_backlog),
            _ => false,
        };
        if self.conns.len() >= self.cfg.max_connections
            || self.half_open >= self.cfg.max_half_open
            || ip.conns >= self.cfg.max_connections_per_ip
            || ip.half_open >= self.cfg.max_half_open_per_ip
            || backlog_full
        {
            self.stats.dropped_syn_limit += 1;
            return;
        }
        let Some(conn) =
            Connection::accept(self.cfg.conn.clone(), now, packet, SeqNr(rand::random()))
        else {
            return;
        };
        self.stats.syn_accepted += 1;
        self.insert(key, conn, owner, true);
        match owner {
            Owner::Gate(id) => {
                if let Some(g) = self.gate_mut(id) {
                    g.pending += 1;
                }
            }
            Owner::ConnectAlt(id) => {
                if let Some(p) = self.connects.iter_mut().find(|p| p.id == id) {
                    p.keys.push(key);
                }
            }
            _ => {}
        }
        self.flush(now, key, socket);
    }

    fn next_deadline(&self) -> Option<Instant> {
        self.conns
            .values()
            .filter_map(|e| {
                let linger = match e.owner {
                    Owner::Detached { until } => Some(until),
                    _ => None,
                };
                match (e.conn.poll_timeout(), linger) {
                    (Some(a), Some(b)) => Some(a.min(b)),
                    (a, b) => a.or(b),
                }
            })
            .min()
    }

    fn on_timers(&mut self, now: Instant, socket: &UdpSocket) {
        let due: Vec<(Key, bool)> = self
            .conns
            .iter()
            .filter_map(|(k, e)| {
                let lingered = matches!(e.owner, Owner::Detached { until } if until <= now);
                let timer = e.conn.poll_timeout().is_some_and(|t| t <= now);
                (lingered || timer).then_some((*k, lingered))
            })
            .collect();
        for (key, lingered) in due {
            let Some(e) = self.conns.get_mut(&key) else {
                continue;
            };
            if lingered {
                e.conn.abort();
                self.stats.linger_aborted += 1;
            } else {
                e.conn.handle_timeout(now);
            }
            self.flush(now, key, socket);
            self.settle(key);
        }
    }

    fn free_recv_id(&self, addr: SocketAddr) -> Option<u16> {
        (0..64).map(|_| rand::random::<u16>()).find(|&id| {
            !self.conns.contains_key(&(addr, id))
                && !self.conns.contains_key(&(addr, id.wrapping_add(1)))
        })
    }
}

#[derive(Clone)]
pub struct UtpSocket {
    shared: Arc<Shared>,
}

impl UtpSocket {
    pub async fn bind(addr: SocketAddr, cfg: SocketConfig) -> io::Result<Self> {
        let socket = UdpSocket::bind(addr).await?;
        Self::from_socket(socket, cfg)
    }

    pub fn from_socket(socket: UdpSocket, cfg: SocketConfig) -> io::Result<Self> {
        let local = socket.local_addr()?;
        let socket = Arc::new(socket);
        let notify = Arc::new(Notify::new());
        let shared = Arc::new(Shared {
            socket: socket.clone(),
            local,
            inner: Mutex::new(Inner::new(cfg.sanitized())),
            notify: notify.clone(),
            driver: Mutex::new(None),
        });
        let task = tokio::spawn(drive(Arc::downgrade(&shared), socket, notify));
        *shared.driver.lock().unwrap_or_else(|e| e.into_inner()) = Some(task.abort_handle());
        Ok(Self { shared })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.shared.local
    }

    pub fn downgrade(&self) -> WeakUtpSocket {
        WeakUtpSocket {
            shared: Arc::downgrade(&self.shared),
        }
    }

    pub fn stats(&self) -> SocketStats {
        self.shared.lock().stats
    }

    pub fn connection_counts(&self) -> (usize, usize) {
        let inner = self.shared.lock();
        (inner.conns.len(), inner.half_open)
    }

    pub async fn connect(&self, addr: SocketAddr) -> io::Result<UtpStream> {
        let shared = &self.shared;
        let id = {
            let mut inner = shared.lock();
            let ip = inner.ips.get(&canonical(addr)).copied().unwrap_or_default();
            if inner.conns.len() >= inner.cfg.max_connections
                || ip.conns >= inner.cfg.max_connections_per_ip
            {
                inner.stats.connect_failed += 1;
                return Err(limit_error());
            }
            let Some(recv_id) = inner.free_recv_id(addr) else {
                inner.stats.connect_failed += 1;
                return Err(limit_error());
            };
            let now = Instant::now();
            let id = inner.id();
            let conn =
                Connection::connect(inner.cfg.conn.clone(), now, recv_id, SeqNr(rand::random()));
            let key = (addr, recv_id);
            inner.insert(key, conn, Owner::Connect(id), false);
            inner.connects.push(PendingConnect {
                id,
                addr,
                keys: vec![key],
                result: None,
                waker: None,
            });
            inner.flush(now, key, &shared.socket);
            id
        };
        shared.notify.notify_one();
        let _guard = ConnectGuard {
            shared: shared.clone(),
            id,
        };
        let result = poll_fn(|cx| {
            let mut inner = shared.lock();
            let Some(p) = inner.connects.iter_mut().find(|p| p.id == id) else {
                return Poll::Ready(Err(io::Error::from(io::ErrorKind::ConnectionAborted)));
            };
            match p.result.take() {
                Some(r) => Poll::Ready(r),
                None => {
                    p.waker = Some(cx.waker().clone());
                    Poll::Pending
                }
            }
        })
        .await;
        result.map(|key| UtpStream {
            shared: shared.clone(),
            key,
        })
    }

    pub fn listen(&self, filter: Option<AddressFilter>) -> io::Result<UtpAcceptor> {
        let mut inner = self.shared.lock();
        if inner.gates.iter().any(|g| matches!(g.scope, Scope::Any(_))) {
            return Err(io::Error::from(io::ErrorKind::AddrInUse));
        }
        Ok(self.open_gate(&mut inner, Scope::Any(filter)))
    }

    pub fn expect(&self, addr: SocketAddr) -> io::Result<UtpAcceptor> {
        let mut inner = self.shared.lock();
        if inner
            .gates
            .iter()
            .any(|g| matches!(g.scope, Scope::Addr(a) if a == addr))
        {
            return Err(io::Error::from(io::ErrorKind::AddrInUse));
        }
        Ok(self.open_gate(&mut inner, Scope::Addr(addr)))
    }

    fn open_gate(&self, inner: &mut Inner, scope: Scope) -> UtpAcceptor {
        let id = inner.id();
        inner.gates.push(Gate {
            id,
            scope,
            pending: 0,
            ready: VecDeque::new(),
            waker: None,
        });
        UtpAcceptor {
            shared: self.shared.clone(),
            id,
        }
    }
}

#[derive(Clone)]
pub struct WeakUtpSocket {
    shared: Weak<Shared>,
}

impl WeakUtpSocket {
    pub fn upgrade(&self) -> Option<UtpSocket> {
        self.shared.upgrade().map(|shared| UtpSocket { shared })
    }
}

struct ConnectGuard {
    shared: Arc<Shared>,
    id: u64,
}

impl Drop for ConnectGuard {
    fn drop(&mut self) {
        let mut inner = self.shared.lock();
        let Some(i) = inner.connects.iter().position(|p| p.id == self.id) else {
            return;
        };
        let p = inner.connects.swap_remove(i);
        let now = Instant::now();
        for key in p.keys {
            inner.remove(key);
        }
        if let Some(Ok(key)) = p.result {
            detach(&mut inner, now, key, &self.shared.socket);
        }
        drop(inner);
        self.shared.notify.notify_one();
    }
}

pub struct UtpAcceptor {
    shared: Arc<Shared>,
    id: u64,
}

impl UtpAcceptor {
    pub async fn accept(&self) -> io::Result<UtpStream> {
        poll_fn(|cx| self.poll_accept(cx)).await
    }

    pub fn poll_accept(&self, cx: &mut Context<'_>) -> Poll<io::Result<UtpStream>> {
        let mut inner = self.shared.lock();
        let Some(g) = inner.gate_mut(self.id) else {
            return Poll::Ready(Err(io::Error::from(io::ErrorKind::NotConnected)));
        };
        match g.ready.pop_front() {
            Some(key) => {
                if let Some(e) = inner.conns.get_mut(&key) {
                    e.owner = Owner::Stream;
                }
                Poll::Ready(Ok(UtpStream {
                    shared: self.shared.clone(),
                    key,
                }))
            }
            None => {
                g.waker = Some(cx.waker().clone());
                Poll::Pending
            }
        }
    }
}

impl UtpAcceptor {
    pub fn close(&self) {
        let mut inner = self.shared.lock();
        let Some(i) = inner.gates.iter().position(|g| g.id == self.id) else {
            return;
        };
        let waker = inner.gates.swap_remove(i).waker;
        let id = self.id;
        let keys: Vec<(Key, bool)> = inner
            .conns
            .iter()
            .filter_map(|(k, e)| match e.owner {
                Owner::Gate(g) if g == id => Some((*k, false)),
                Owner::Queued(g) if g == id => Some((*k, true)),
                _ => None,
            })
            .collect();
        let now = Instant::now();
        for (key, connected) in keys {
            if connected {
                if let Some(e) = inner.conns.get_mut(&key) {
                    e.conn.abort();
                }
                inner.flush(now, key, &self.shared.socket);
            } else {
                inner.stats.half_open_dropped += 1;
            }
            inner.remove(key);
        }
        inner.wake.extend(waker);
    }
}

impl Drop for UtpAcceptor {
    fn drop(&mut self) {
        self.close();
    }
}

fn detach(inner: &mut Inner, now: Instant, key: Key, socket: &UdpSocket) {
    let linger = inner.cfg.linger;
    let Some(e) = inner.conns.get_mut(&key) else {
        return;
    };
    if e.conn.is_closed() {
        inner.remove(key);
        return;
    }
    e.conn.close();
    e.owner = Owner::Detached {
        until: now + linger,
    };
    e.read_waker = None;
    e.write_waker = None;
    inner.flush(now, key, socket);
    inner.settle(key);
}

pub struct UtpStream {
    shared: Arc<Shared>,
    key: Key,
}

impl std::fmt::Debug for UtpStream {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UtpStream").finish_non_exhaustive()
    }
}

impl UtpStream {
    pub fn peer_addr(&self) -> SocketAddr {
        self.key.0
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.shared.local
    }

    pub fn abandon(self) {
        let mut inner = self.shared.lock();
        inner.remove(self.key);
    }
}

impl AsyncRead for UtpStream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        let mut inner = this.shared.lock();
        let Some(e) = inner.conns.get_mut(&this.key) else {
            return Poll::Ready(Err(io::Error::from(io::ErrorKind::NotConnected)));
        };
        if buf.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }
        let n = e.conn.read(buf.initialize_unfilled());
        if n > 0 {
            buf.advance(n);
            inner.flush(Instant::now(), this.key, &this.shared.socket);
            return Poll::Ready(Ok(()));
        }
        if e.conn.is_eof() {
            return Poll::Ready(Ok(()));
        }
        match e.conn.close_reason() {
            Some(CloseReason::Graceful) => Poll::Ready(Ok(())),
            Some(reason) => Poll::Ready(Err(close_error(reason))),
            None => {
                e.read_waker = Some(cx.waker().clone());
                Poll::Pending
            }
        }
    }
}

impl AsyncWrite for UtpStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        data: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        let mut inner = this.shared.lock();
        let Some(e) = inner.conns.get_mut(&this.key) else {
            return Poll::Ready(Err(io::Error::from(io::ErrorKind::NotConnected)));
        };
        if e.shutdown {
            return Poll::Ready(Err(io::Error::from(io::ErrorKind::BrokenPipe)));
        }
        if let Some(reason) = e.conn.close_reason() {
            return Poll::Ready(Err(close_error(reason)));
        }
        if data.is_empty() {
            return Poll::Ready(Ok(0));
        }
        let n = e.conn.write(data);
        if n == 0 {
            e.write_waker = Some(cx.waker().clone());
            return Poll::Pending;
        }
        inner.flush(Instant::now(), this.key, &this.shared.socket);
        drop(inner);
        this.shared.notify.notify_one();
        Poll::Ready(Ok(n))
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        let mut inner = this.shared.lock();
        let Some(e) = inner.conns.get_mut(&this.key) else {
            return Poll::Ready(Err(io::Error::from(io::ErrorKind::NotConnected)));
        };
        if !e.shutdown {
            e.shutdown = true;
            e.conn.close();
            inner.flush(Instant::now(), this.key, &this.shared.socket);
            drop(inner);
            this.shared.notify.notify_one();
        }
        Poll::Ready(Ok(()))
    }
}

impl Drop for UtpStream {
    fn drop(&mut self) {
        let mut inner = self.shared.lock();
        detach(&mut inner, Instant::now(), self.key, &self.shared.socket);
        drop(inner);
        self.shared.notify.notify_one();
    }
}

async fn drive(shared: Weak<Shared>, socket: Arc<UdpSocket>, notify: Arc<Notify>) {
    let mut buf = vec![0u8; MAX_DATAGRAM];
    loop {
        let deadline = match shared.upgrade() {
            Some(s) => s.lock().next_deadline(),
            None => return,
        };
        let sleep = async {
            match deadline {
                Some(d) => tokio::time::sleep_until(tokio::time::Instant::from_std(d)).await,
                None => pending::<()>().await,
            }
        };
        tokio::select! {
            r = socket.recv_from(&mut buf) => {
                let Some(s) = shared.upgrade() else { return };
                let mut inner = s.lock();
                let now = Instant::now();
                if let Ok((n, from)) = r {
                    inner.on_datagram(now, &buf[..n], from, &socket);
                }
                for _ in 0..RECV_BATCH {
                    match socket.try_recv_from(&mut buf) {
                        Ok((n, from)) => inner.on_datagram(now, &buf[..n], from, &socket),
                        Err(_) => break,
                    }
                }
                inner.on_timers(now, &socket);
            }
            _ = sleep => {
                let Some(s) = shared.upgrade() else { return };
                s.lock().on_timers(Instant::now(), &socket);
            }
            _ = notify.notified() => {}
        }
    }
}

#[cfg(test)]
#[path = "socket_tests.rs"]
mod tests;
