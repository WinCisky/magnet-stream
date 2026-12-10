# magnet-seeders

The VPS service of magnet-stream (docs/architecture.md › Target
architecture: *Discovery and scout*, *Fallback gateway*). Its endpoints:

- **`GET /peers?ih=…`** (or `?magnet=…`): peer discovery and scouting in one
  streamed request (NDJSON, closed after ~30 s, per-IP limits). Every
  address found is probed, scored 0..1 and written with what the probe
  learned, live peers first, with scores remembered in memory
  (`src/scout.rs`); the verified info dict comes as one `info` line.
  Reference: `docs/discovery-api.md`.
- **`GET /metadata?ih=…`**: the verified info dict alone (below).
- **`GET /v1/tunnel`**: the fallback tunnel gateway (below).
- **`GET /health`**: `ok`.

Peers are gathered from two independent sources, in parallel:

- **Trackers** — every tracker listed in the magnet link (`tr=`), plus a
  built-in list of reliable public trackers, announced to over UDP (BEP 15)
  and HTTP(S) (BEP 3/23/7).
- **The BitTorrent mainline DHT** — a `get_peers` lookup (BEP 5), useful when
  the magnet's trackers are dead or the magnet has none.

A source that errors out or is too slow just contributes nothing. A
finished lookup is kept in memory per info-hash for a few minutes, so a
reload replays it at once instead of asking trackers and the DHT again.

> The proof of concept's `/swarm` (polled snapshots with a signed token per
> peer for magnet-worker), `/files` and the JSON `GET /peers?hash=…` were
> removed in M5-01 (decision OQ-21): they answer `404`. Probing, the scout
> and the metadata fetch stay. The PoC's site (magnet-watcher) needs them:
> an install that serves it must keep running the PoC's own binary, not one
> built from this repository.

## Running

```sh
cargo run --release
```

By default it listens on `0.0.0.0:8080` and starts a DHT node on UDP port
`6881`.

```sh
curl -N "http://localhost:8080/peers?ih=<40-hex-or-32-base32-info-hash>"
curl -N "http://localhost:8080/peers?magnet=magnet%3A%3Fxt%3Durn%3Abtih%3A<HASH>%26tr%3D..."
curl -o info.bencode "http://localhost:8080/metadata?ih=<info-hash>"
curl "http://localhost:8080/health"
```

`400 Bad Request` is returned for an invalid or missing `ih` or magnet.

### `GET /metadata?ih=…` (or `?magnet=…`, `?hash=…`)

The raw bencoded info dict (`application/octet-stream`), whose SHA-1 (v1,
hybrid) or truncated SHA-256 (v2-only) is the info-hash, so clients can
check it themselves. Sent with `Cache-Control: public, max-age=31536000,
immutable`. Answered from the in-memory cache when it is there; otherwise a
scouted discovery runs and live peers offering the metadata are asked.
Details, errors and limits: docs/discovery-api.md › `GET /metadata?ih=`.

Errors: `404` no peer offered a verified info dict, `504` deadline, `503`
every fetch slot busy, `429` over the per-IP limits of `/peers`. Failures
aren't cached, so retrying later works.

## Tunnel gateway: `GET /v1/tunnel`

The fallback data path (docs/architecture.md › Target architecture,
*Fallback gateway*): a WebSocket endpoint speaking the same protocol as the
Cloudflare gateway (`docs/tunnel-protocol.md`, subprotocol
`magnet-tunnel.v1`) for **outbound TCP** to peers. The engine's
`TunnelClient` uses it by changing only the gateway URL. Code:
`src/tunnel/` (`codec.rs` checked against the shared vectors in
`packages/tunnel-protocol/fixtures`, `gate.rs` the handshake gate,
`session.rs` one WebSocket and its connections).

- **Same rules as the Cloudflare gateway**: handshake gate (nothing is
  relayed before the remote's valid handshake for the same info-hash),
  6 connections per WebSocket, 3 WebSockets per `?session=`, no
  private/reserved addresses (`src/netguard.rs`, the same policy as
  `packages/tunnel-protocol`) and no ports below 1024, idle timeout 90 s,
  session timeout 2 h, 4 MiB held for a peer that does not read, 30
  upgrades per minute per IP, the same close codes and close-reason
  counters. A connect that timed out does not keep its slot for 20 s (that
  hold is a Cloudflare platform quirk, OQ-03).
- **Access** (OQ-09): no browser authentication and no secret. `Origin`
  outside `ALLOWED_ORIGINS` gets **403 before the upgrade** (browsers do not
  apply CORS to WebSocket upgrades); requests without `Origin` are not from
  a page and pass, limited like the rest by the handshake gate and the
  limits. Beyond Cloudflare's rules, concurrent WebSockets are capped per IP
  and in total (`TUNNEL_SOCKETS_PER_IP`, `TUNNEL_MAX_SOCKETS`).
- **Logs**: `tunnel.session_start` / `tunnel.session_end` with counters and
  reason codes (per-connection events at `debug`); never the client IP, a
  peer address or an info-hash.
- **Shutdown**: SIGTERM closes every tunnel with code 4002 and `close`
  SESSION_ENDING frames; the browser reconnects.
- **Announce and inbound peers** (M4-02, `src/tunnel/inbound.rs`,
  docs/tunnel-protocol.md › Announce and inbound connections): on a
  session's `announce` frame the gateway announces its port for that
  info-hash to the session's trackers, the defaults and the DHT, opens the
  listener (`TUNNEL_INBOUND_ADDR`) and hands every peer that connects in
  with a valid handshake for an announced info-hash to that WebSocket
  (`accept`). Anything else is closed without a reply. Nothing is announced
  and no port listens until a session asks; `withdraw` or the end of the
  WebSocket sends `stopped` to the trackers and, with no announce left,
  closes the port. Unset `TUNNEL_INBOUND_ADDR`: `announced` UNSUPPORTED.
  The port must be reachable from the Internet over TCP and UDP (firewall),
  at least 1024 (the service is not root) and different from `DHT_PORT`
  (both use UDP: on a clash inbound peers are turned off, logged).
- **uTP in the tunnel** (M4-04e, docs/tunnel-protocol.md › Peer fields):
  while it listens, the gateway also binds a UDP socket on the listener's
  port number and speaks uTP there. Inbound uTP peers go through the same
  handshake gate, session check and limits as TCP ones and reach the
  browser as `accept` with transport uTP; a refused one is forgotten
  without a single packet in reply. An `open` with transport uTP dials
  from that port, only while the `open`'s session announces its
  info-hash, only to addresses `netguard` allows (else `failed`
  UNSUPPORTED_TRANSPORT / FORBIDDEN_ADDRESS). Nothing is bound on UDP for
  uTP before the first announce; the uTP gate closes with the TCP listener
  and the socket is released once its last uTP connection ends
  (`src/tunnel/inbound.rs`, `src/tunnel/stream.rs`).
- **Hole punching** (M4-05, BEP 55, docs/tunnel-protocol.md › Hole
  punching): the browser sends the rendezvous through a relay and, on its
  `connect`, a uTP `open` to the peer behind NAT. While that connect is
  pending the gateway holds the multiplexer's acceptor for the peer's
  exact address, so the peer's own SYN (sent at the same time, through
  its NAT) is that `open`'s and not an inbound peer; every connection to
  the address that comes up gets the handshake and the first that
  answers it is kept, the others closed (`src/tunnel/punch.rs`). No new
  frame, setting or rule: uTP `open`s stay limited to sessions that
  announce and to addresses `netguard` allows.
- **uTP** (BEP 29, our own implementation: docs/decisions/utp.md):
  `src/utp/packet.rs` is the packet codec (M4-04a; strict parsing, no
  allocation sized by the packet, no I/O). `src/utp/conn.rs` is the
  connection state machine (M4-04b), sans-IO: SYN retransmitted with
  backoff until the connect timeout, one `ST_STATE` per received SYN and
  never a retransmitted one, FIN/RESET, reorder buffer with selective ACK,
  RTT/RTO as BEP 29, fast retransmit, send/receive buffers and packets in
  flight bounded per connection, idle timeout; packets out of window or
  acknowledging unsent data are dropped without a reply.
  `src/utp/ledbat.rs` is the congestion control (M4-04c): LEDBAT as BEP 29
  (100 ms target queueing delay, base delay = minimum of the last two
  minutes, at most 3 000 B of growth per round trip, halving on loss once
  per window, one packet after a timeout, never below one packet), plus
  slow start and no growth while application-limited, as libutp; packets
  carry at most 1 400 B (no PMTU probing). On a simulated bottleneck it
  reaches over 80 % of capacity with about 100 ms of queueing
  (`src/utp/ledbat_sim_tests.rs`). `src/utp/socket.rs` is the
  multiplexer on one UDP socket (M4-04d): connections demultiplexed by
  (address, connection id), outbound connects and inbound connections on
  the same local port, `UtpStream: AsyncRead + AsyncWrite` (like a
  `TcpStream`: 0 at the remote's FIN, `shutdown` sends ours, a dropped
  stream closes gracefully and is aborted after a linger time). A SYN is
  answered only through a gate the caller opens: the listener (with an
  optional address filter), an expected address (hole punch), or the
  address of a pending connect (simultaneous open); anything else, and any
  packet for an unknown connection, gets no reply, never an `ST_RESET`.
  Connections in total and per IP, half-open connections in total and per
  IP and each acceptor's backlog are bounded; SYNs beyond them are
  ignored. The gateway uses it on its announced port (above).
  Interoperability (M4-04f): full verified downloads over uTP from
  libtorrent-rasterbar 2.0 and Transmission 4.0 (its libutp), with the
  gateway dialling and with the client dialling in, run by
  `npm run e2e:interop -w tools/e2e` (Docker; docs/decisions/utp.md ›
  Interoperability).
- nginx must forward WebSocket upgrades on `/v1/tunnel` (the `location =
  /v1/tunnel` of `deploy/nginx-magnet-stream.conf`, M4-10; without it the
  service gets a plain GET and answers 426 `websocket_required`), and
  behind Cloudflare take the client IP from `CF-Connecting-IP` (same
  file). Check a deployment end to end with
  `node scripts/check-vps-tunnel.mjs --gateway https://<vps> --origin https://<site>`
  (docs/operations.md › Escalation `unavailable`).

## Configuration

All configuration is via environment variables; every one is optional and
falls back to a sensible default (an invalid value is logged and ignored,
never a hard crash). The reference, with the production values and the
memory budgets, is docs/operations.md › Environment variables › VPS service
(a test, `scripts/env-docs.mjs`, keeps it and `deploy/magnet-stream.env.example`
complete).

| Variable | Default | Meaning |
|---|---|---|
| `BIND_ADDR` | `0.0.0.0:8080` | HTTP listen address |
| `CACHE_TTL_SECS` | `300` | How long a finished `/peers` lookup with peers is replayed from memory |
| `EMPTY_CACHE_TTL_SECS` | `30` | The same for a lookup that found nothing (kept short so a temporary outage isn't stuck for the full TTL) |
| `DEADLINE_MS` | `3000` | Connect timeout of an HTTP tracker request (the whole request: 1 s more), and the time to the `/peers` response head (1 s more) |
| `ALLOWED_ORIGINS` | *(none)* | Comma-separated list of origins allowed to call this API from a browser (CORS), or `*` for any origin. If unset, no CORS headers are sent — only non-browser clients can use the API |
| `DEFAULT_TRACKERS` | a built-in list of ~8 public trackers | Comma-separated list overriding the built-in defaults |
| `MAX_TRACKERS` | `20` | Cap on how many trackers are queried per request (magnet's own + defaults, deduplicated) |
| `PEERS_CACHE_MB` | `16` | Memory for cached discovery results of the streamed `/peers`, weighed in bytes |
| `DHT_PORT` | `6881` | UDP port for the DHT node |
| `DHT_BOOTSTRAP` | unset | DHT bootstrap nodes: unset, the DHT library's public routers; `none`, no bootstrap (the node never contacts the public DHT: the test harness sets it); or a comma-separated `host:port` list |
| `PROBE_CONCURRENCY` | `256` | Max peer probes (TCP connections) of the scout in flight in total |
| `MAX_PROBE_PEERS` | `1000` | Max peers the scout probes per info-hash per `SCOUT_REPROBE_SECS` window (beyond it, `/peers` sends addresses unprobed) |
| `PROBE_CONNECT_TIMEOUT_MS` | `2500` | TCP connect timeout for a probe or metadata fetch |
| `PROBE_TIMEOUT_MS` | `5000` | Hard cap on one probe |
| `PROBE_UNCHOKE_WAIT_MS` | `2500` | How long a probe waits for an unchoke after saying it's interested |
| `METADATA_DEADLINE_MS` | `15000` | Time budget for fetching an info dict from peers |
| `METADATA_CACHE_MB` | `32` | Memory for cached info dicts, weighed in bytes (shared by `/peers` and `/metadata`) |
| `METADATA_CACHE_MAX_ENTRY_MB` | `4` | Larger info dicts are served but not cached |
| `METADATA_FETCHES` | `4` | Info dict fetches in flight in total (each asks up to 3 peers; buffers bounded to this × 8 MiB) |
| `SCOUT_PER_STREAM` | `64` | Scout: probes in flight per `/peers` stream |
| `SCOUT_REPROBE_SECS` | `600` | Scout: an address probed more recently is answered from memory, not probed again |
| `SCOUT_HALF_LIFE_SECS` | `1800` | Scout: remembered scores fade toward 0.2 (unknown) with this half-life |
| `SCOUT_IDLE_SECS` | `7200` | Scout: an info-hash nobody asked about for this long is forgotten |
| `SCOUT_CACHE_MB` | `16` | Scout: memory for remembered scores (about 96 bytes per address) |
| `SCOUT_MAX_ADDRS` | `1000` | Scout: addresses remembered per info-hash (oldest dead dropped first) |
| `ALLOW_PRIVATE_PEERS` | `false` | `1` or `true`: stream and probe loopback/private peer addresses, and let tunnels dial them for requests made straight to a loopback listener on a loopback host without `CLIENT_IP_HEADER` (never through nginx). Only for local testing |
| `PEERS_STREAM_SECS` | `30` | Streamed `/peers?ih=`: the response closes after this long (1–120) |
| `PEERS_PER_IP_PER_MINUTE` | `30` | Streamed `/peers`: requests per minute per client IP, then 429 |
| `PEERS_STREAMS_PER_IP` | `4` | Streamed `/peers`: concurrent streams per client IP, then 429 |
| `PEERS_STREAMS_TOTAL` | `200` | Streamed `/peers`: concurrent streams in total, then 429 |
| `CLIENT_IP_HEADER` | `X-Real-IP` | Header with the client IP set by the reverse proxy; trusted only on connections from loopback |
| `TUNNEL_CONNECT_TIMEOUT_MS` | `5000` | Tunnel: TCP connect timeout of an `open` (100–60000) |
| `TUNNEL_HANDSHAKE_TIMEOUT_MS` | `10000` | Tunnel: wait for the remote's BitTorrent handshake (100–60000) |
| `TUNNEL_MAX_CONNECTIONS` | `6` | Tunnel: connections per WebSocket (1–64) |
| `TUNNEL_IDLE_TIMEOUT_MS` | `90000` | Tunnel: a connection, or a WebSocket, without traffic is closed after this (1000–600000) |
| `TUNNEL_SESSION_TIMEOUT_S` | `7200` | Tunnel: maximum session length (5–86400) |
| `TUNNEL_SOCKETS_PER_SESSION` | `3` | Tunnel: WebSockets per `?session=` (1–8), then 429 |
| `TUNNEL_UPGRADES_PER_MINUTE` | `30` | Tunnel: upgrades per minute per client IP (1–600), then 429 |
| `TUNNEL_MAX_PENDING_WRITE_BYTES` | `4194304` | Tunnel: bytes held for a peer that does not read before its connection is closed (65536–268435456) |
| `TUNNEL_SOCKETS_PER_IP` | `12` | Tunnel: concurrent WebSockets per client IP (1–1000), then 429 |
| `TUNNEL_MAX_SOCKETS` | `256` | Tunnel: concurrent WebSockets in total (1–100000), then 503 |
| `TUNNEL_INBOUND_ADDR` | unset | Inbound peers: listen address while a session announces (e.g. `0.0.0.0:6883`), TCP and UDP (uTP) on the same port, which must differ from `DHT_PORT`; unset: no announce, no listener |
| `TUNNEL_ANNOUNCE_PORT` | `0` | Port announced to trackers and the DHT; `0` = the listener's (else 1024–65535, for a forwarded port) |
| `TUNNEL_ANNOUNCE_INTERVAL_S` | `900` | Re-announce period while announcing (60–3600) |
| `TUNNEL_ANNOUNCE_DHT` | `1` | Also announce to the DHT (`0` to disable) |
| `TUNNEL_INBOUND_PER_SESSION` | `16` | Inbound connections per session (1–256) |
| `TUNNEL_INBOUND_MAX` | `256` | Inbound connections in total (1–100000) |
| `TUNNEL_INBOUND_PENDING` | `64` | Inbound connections still handshaking, in total (1–10000) |
| `TUNNEL_ANNOUNCES_PER_SOCKET` | `2` | Info-hashes one WebSocket may announce (1–16) |
| `TUNNEL_ANNOUNCES_MAX` | `64` | Info-hashes announced at once on the gateway (1–10000) |
| `TUNNEL_ANNOUNCES_PER_IP` | `4` | Info-hashes the WebSockets of one client IP (an IPv6 /64) may announce at once (1–1000) |
| `TUNNEL_ANNOUNCE_ROUNDS_PER_IP_PER_MINUTE` | `6` | Announce rounds (a new swarm, or trackers added to one) a client IP may start per minute (1–600) |
| `TUNNEL_ANNOUNCE_ROUNDS_PER_MINUTE` | `60` | Announce rounds started per minute on the gateway, all clients together (1–10000) |

Example:

```sh
CACHE_TTL_SECS=600 ALLOWED_ORIGINS=https://example.com,https://app.example.com cargo run --release
```

## Design notes / trade-offs

- **Peer list, not a seeder count.** Trackers can report seeder/leecher
  *counts* cheaply (the `/scrape` endpoint), but nothing in the protocol
  tells you which peer in the peer list is currently seeding vs. leeching.
  This service streams the full peer list from announces + DHT, probed,
  which is what you need if you actually want addresses to connect to.
- **Streamed, with a deadline.** DHT lookups in particular can take much
  longer than a few seconds to fully converge. `/peers` writes each address
  as its source answers and its probe ends, and closes after
  `PEERS_STREAM_SECS` whatever the sources are doing; a cache hit
  afterwards is effectively instant.
- **In-memory, single-instance caches.** Simplest and fastest option; they
  do not survive a restart and are not shared across replicas (decision
  OQ-22). Concurrent streams for the same info-hash share each probe and
  the metadata fetch.
- **SSRF guard.** Tracker URLs come from user-supplied magnet links and are
  fetched by this server, so both the UDP and HTTP tracker paths resolve the
  hostname and refuse to connect to anything that isn't a public, routable
  address (loopback/private/link-local/etc. are rejected). Announced peers
  get the same check before they're probed.
- **Probing is what a normal client does.** Connect, handshake, say
  interested, read the first messages, disconnect. Probes never request
  pieces. A global limit (`PROBE_CONCURRENCY`) bounds the load however many
  swarms are active.
- **Why probe at all.** In practice most announced peers aren't reachable
  over TCP: Sintel had 25 reachable out of 161. Knowing up front which ones
  are, which are seeds and which unchoke straight away saves the browser's
  tunnels about 20 s per dead address (OQ-03).
- **Metadata is trustless.** An info dict is only cached if its SHA-1 equals
  the info-hash, and the browser checks it again.

## Development

```sh
cargo test        # unit tests (magnet parsing, bencode, SSRF guard, cache, ...)
cargo build --release
```

## Docker

```sh
# from the monorepo root (the Cargo workspace lives there)
docker build -f services/seeders/Dockerfile -t magnet-seeders .
docker run --rm -p 8080:8080 -p 6881:6881/udp magnet-seeders
```

The image is a single static (musl) binary on `scratch` — no shell, no
package manager, minimal attack surface.

## Bare-metal deployment (systemd + nginx, no Docker)

The runbook is docs/operations.md › VPS service: manual deploy: build on
the VPS, install the binary as `/opt/magnet-stream/magnet-stream`, the env
file (root, 600), the systemd unit, the nginx vhost, both firewalls, health
checks and the smoke test, update and rollback, memory budgets and
logging. Ready-made files are in `deploy/`: the service is installed as
**magnet-stream** (`magnet-stream.service`, `magnet-stream.env.example`,
`nginx-magnet-stream.conf`) so it can run next to the PoC's install on the
same VPS. The `magnet-seeders.*` files and `nginx-magnet-seeders.conf`
describe that PoC-era install (port 8080), kept for reference; if it serves
the PoC's site, it needs the PoC's own binary.
