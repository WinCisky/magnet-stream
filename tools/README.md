# tools/

Development and test tooling (Node, never shipped to users).

| tool | what |
|---|---|
| `fake-peer` | deterministic test torrents (`makeTorrent`, `torrentFile` for real `.torrent` bytes) and a scriptable BitTorrent peer (`startFakePeer`, CLI `npm run fake-peer`): seed, partial, unchoke delay, never unchoke, choke midway, close, corrupt data, tit-for-tat leecher, outbound-only "behind NAT", `reqq`, `ut_metadata`, `ut_pex`; a BEP 19 web seed over HTTP (`startFakeWebSeed`). Loopback and ephemeral ports by default; payload is pseudo-random noise from the seed. |
| `harness` | free ports, groups of fake peers, `startWranglerDev` (own state dir per instance, killed with its workerd), the VPS gateway (`startVpsGateway`, hermetic), a fake HTTP tracker, the few-seeders stack, a WebSocket server, a WebTorrent WebSocket tracker and a WebSocket-to-TCP bridge |
| `e2e` | hermetic end-to-end tests: engine downloads through `wrangler dev` or the VPS gateway, uTP interop with real clients (Docker), and browser sessions (Chromium) for streaming, storage, Library, web seeds, `.torrent` files, WebRTC, Cast and the layout of every screen; `npm run stack -w tools/e2e` starts a local stack |
| `spike` | Phase 0 measurement (`npm run spike`) and the Cast device check; see `docs/spike-report.md` |
