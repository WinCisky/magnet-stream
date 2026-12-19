# magnet-stream — agent guide

Magnet streaming in the browser through persistent tunnels: a full
BitTorrent client in the page, a tunnel gateway on Cloudflare Durable
Objects, discovery with peer scouting and metadata, and a fallback gateway
on a VPS; no database, no persistent server-side storage (bounded in-memory
caches on the VPS only, OQ-22). The browser uploads to peers when the user
turns "Share with peers" on (OQ-04, off by default). Design:
`docs/architecture.md` (system) and `docs/design.md` (UI). Work plan:
`implementation-plan.json` 2.0 (UX round, milestones U1…U5; the finished
M1…M5 plan is in git history): one milestone per session, run by a tech
lead agent that splits the tasks among subagents and reviews them
(`agent_policy` in the plan).

Before starting a milestone, read this file, `docs/architecture.md`,
`docs/design.md` and every document its tasks cite.

## Layout

| path | what | origin |
|---|---|---|
| `apps/web` | Astro + Svelte site (player, UI, legacy recovery engine, streaming service worker `src/lib/stream/`; the page's RTCPeerConnections for WebRTC peers, data channels transferred to the session worker: `src/lib/torrent/rtc-host.ts`, `rtc-bridge.ts`, M5-03; `.torrent` files picked or dropped on the input, read and checked in `src/lib/torrent/torrent-input.ts`, their bytes sent with `start`, IMP-01) | PoC magnet-watcher |
| `apps/gateway` | Cloudflare Worker: tunnel Durable Object (`/v1/tunnel`) | PoC magnet-worker |
| `services/seeders` | Rust VPS service: peer discovery (trackers + DHT), scouting (probe + score), metadata (streamed `/peers?ih=`, `/metadata?ih=`; the PoC's `/swarm`, `/files`, JSON `/peers?hash=` and peer tokens are gone, M5-01: 404); in-memory caches only; fallback tunnel gateway `/v1/tunnel` (`src/tunnel/`), with session announce and inbound peers (`src/tunnel/inbound.rs`); uTP (BEP 29) packet codec, sans-IO connection state machine, LEDBAT congestion control and the UDP socket multiplexer (`src/utp/`, M4-04a/b/c/d), used by the tunnel on the announced port: outbound uTP `open`s and inbound uTP peers (`src/tunnel/stream.rs`, M4-04e); the uTP dial holds the acceptor for the remote's address, for hole punching (`src/tunnel/punch.rs`, M4-05) | PoC magnet-seeders |
| `packages/tunnel-protocol` | frame codec of the browser ↔ gateway tunnel (no runtime deps) | new (M1-04) |
| `packages/engine` | browser BitTorrent engine: tunnel client, connection manager, peer-wire, metadata, peer exchange, verified download, upload (tit-for-tat choker), escalation to the VPS gateway on thin swarms (`escalation.ts`, M4-06), hole punching through relays, BEP 55 (`holepunch.ts`, M4-05), web seeds as connections, BEP 19 (`webseed.ts`, M5-02), the magnet's `wss:` WebSocket trackers and WebRTC (WebTorrent) peers as another Transport (`ws-tracker.ts`, `webrtc.ts`, M5-03), `.torrent` files as input (`torrent-file.ts`: `parseTorrentFile`, the info dict's exact bytes verified against its own hash, trackers, top-level `url-list`; `magnetOf`/`torrentMagnet`, IMP-01) | new (M1-06) |
| `tools/fake-peer` | deterministic test torrents + scriptable BitTorrent peer (seed, partial, tit-for-tat leecher, outbound-only "behind NAT", …) + a BEP 19 web seed over HTTP (`startFakeWebSeed`: Range, CORS, misbehaviours) and real `.torrent` bytes (`torrentFile`: trackers, top-level `url-list`, the info dict copied byte for byte) | new (M1-03) |
| `tools/harness` | test helpers: free ports, swarms, `wrangler dev`, the VPS gateway (`startVpsGateway`, with `crash()`/`restart()`; hermetic: `DHT_BOOTSTRAP=none`, no DHT or default-tracker announces, checked at start; `startGateway` by `E2E_GATEWAY`), a fake HTTP tracker (`startFakeTracker`), the few-seeders stack (`startFewSeedersStack`: both gateways + tracker, loopback only), a WebSocket server (`startWsServer`), a WebTorrent WebSocket tracker (`startFakeWsTracker`) and a WebSocket-to-TCP bridge to a fake peer (`startWsTcpBridge`) | new (M1-03) |
| `tools/e2e` | hermetic end-to-end download through the gateway (fixtures: a small VP9 MP4); `npm run stack -w tools/e2e [-- --nat]` local stack (`--nat`: only a NATed seed, escalation to the VPS); uTP interop with real clients (`e2e:interop`: libtorrent and Transmission in the Docker image of `tools/e2e/interop/`, M4-04f); web seeds (`e2e:webseed`, M5-02); `.torrent` files (`e2e:torrent-file`, IMP-01); WebRTC peers (`e2e:webrtc`, M5-03); the layout of every screen (`e2e:layout`, `src/layout/`: the states of docs/design.md at 375×667 touch and 1920×1080, light and dark, measured in the page and checked: no horizontal overflow, 44 px touch targets, no text clipped or covered, each state's own targets shown; a self-test on a synthetic page first, unit tests of the checks in `npm test`; screenshots in `results/layout/`, U5-05) | new (M1-07) |
| `tools/spike` | Phase 0 measurement CLI | new (M1-07) |
| `scripts/` | `check-vps-tunnel.mjs`: smoke test of a deployed VPS gateway (DNS, TLS, upgrade with `Origin`, announce/withdraw; exit 1 names the cause, M4-10); `env-docs.mjs`: every environment variable the code reads (Rust config helpers, gateway `Env`/`vars`, `import.meta.env`, workflows, tools) is in docs/operations.md › Environment variables and the VPS env example, run by `npm test` (M5-04); `audit-npm.mjs` | new |
| `docs/` | architecture, UI design (`design.md`: principles, reference viewports iPhone SE and 1920×1080, tokens, component hierarchy, screens, player controls), tunnel protocol, discovery API, piece storage (OPFS) and session memory (IndexedDB), player internals (`player.md`), spike report, measurements, operations runbook (deploy, VPS manual deploy and rollback, memory budgets, logging, limits, environment variables) | |

npm workspaces (`apps/*`, `packages/*`, `tools/*`) and a Cargo workspace
(`services/seeders`) share the root. Lockfiles (`package-lock.json`,
`Cargo.lock`) are versioned. Rust toolchain pinned in `rust-toolchain.toml`.
Node ≥ 22.18: packages and tools are TypeScript run directly by Node (type
stripping), so they use **erasable syntax only** (no enums, no parameter
properties, `.ts` extensions in relative imports).

## Commands (from the root)

```sh
npm ci                 # install every workspace
npm run verify         # lint + typecheck + TS tests (incl. scripts/*.test.mjs: env vars documented) + cargo fmt --check + clippy -D warnings + cargo test
npm run e2e            # tunnel e2e (fake peer → wrangler dev → engine), scout-guided dial, corrupting peer (v1 + v2), the same three through the VPS gateway (e2e:vps), an inbound seed behind NAT through the VPS announce (e2e:inbound), the VPS tunnel smoke test against local gateways (ok, origin refused, inbound off, proxy without upgrade; e2e:check-vps), four few-seeders scenarios on the full local stack (NATed seed via announce + inbound, seed late to unchoke, partial leechers that together cover the file, the VPS gateway killed and restarted mid-download; bytes by path Cloudflare / VPS; declared time 120 s; e2e:few-seeders), uTP downloads from libtorrent and Transmission in both connection directions and a BEP 55 hole punch through a libtorrent relay to a libtorrent target (e2e:interop; needs Docker, skipped without it unless REQUIRE_INTEROP_E2E=1), gateway integration (incl. a peer that does not read) + legacy e2e, browser (upload to a tit-for-tat leecher, "Share with peers" off; again with the VPS as primary gateway, e2e:browser:vps), file-list lookup (VPS info line, forged line, retry in the same session, diagnostics report), few seeders (a seed late to unchoke is waited for; only a NATed seed: escalation to the VPS, the "slower than the video" notice; bytes by path in the Diagnostics menu and report; e2e:few), web seeds (a file only on a local web seed named by `url-list`; a `ws=` seed without CORS and a 404 one fail without blocking; bytes on the `webseed` path; e2e:webseed), `.torrent` files (a non-torrent refused, a file dropped whose only source is a web seed named by its top-level `url-list`: file list at once with no info line and no `/metadata`, every piece verified, bytes on the `webseed` path, metadata source `file`, a reload resumes from session memory; e2e:torrent-file), WebRTC peers (a WebTorrent peer, a second page, found through a test WebSocket tracker: file list and every piece over a data channel with no gateway, only the magnet's loopback `ws:` tracker contacted, bytes on the WebRTC path; e2e:webrtc), OPFS + resume after a reload (session memory), the Library (tabs Saved | History in the URL, `?saved` → Saved, a tab switch replaces the URL and back/forward work; History: a lookup recorded, nothing in Incognito, search by name and info-hash, a row reopens the magnet at the last file, remove and clear; Saved: "Complete only" hides a partial video; e2e:library), native MP4 playback through the streaming service worker, MKV through libmedia (start/rebuffer thresholds, bitrate → picker window), the layout of every screen and state at 375×667 (touch) and 1920×1080, light and dark (no horizontal overflow or element past the edge, every target reachable at its centre and 44 × 44 px on touch, no text clipped, cut or covered; screenshots in `tools/e2e/results/layout/`; e2e:layout)
npm run build          # apps/web build, apps/gateway typecheck
npm run lint | typecheck | test
npm run fake-peer -- --port 6881 --size 8MiB --seed 1
npm run spike -- --gateway ws://127.0.0.1:8787 --peer 127.0.0.1:6881 --bytes 64MiB
npm run dev -w apps/gateway        # wrangler dev on :8787 (copy .dev.vars.example to .dev.vars)
npm run test:integration -w apps/gateway
npm run dev -w apps/web            # astro dev
E2E_GATEWAY=vps npm run e2e -w tools/e2e   # an engine e2e through the VPS gateway (cargo build of services/seeders)
node scripts/check-vps-tunnel.mjs --gateway https://<vps> --origin https://<site>   # VPS tunnel smoke test (docs/operations.md › Escalation `unavailable`)
npm run e2e:interop -w tools/e2e   # uTP interop: libtorrent + Transmission (Docker) ↔ VPS gateway, both directions
npm run e2e:torrent-file -w tools/e2e   # .torrent files: dropped file, top-level url-list web seed, no metadata request, reload (Chromium)
npm run e2e:webrtc -w tools/e2e    # WebRTC peers: test WebSocket tracker + a WebTorrent peer page, no gateway (Chromium)
npm run e2e:library -w tools/e2e   # Library page: tabs Saved | History, search, Incognito, Complete only, back/forward (Chromium; LIBRARY_SCREENSHOTS=<dir> saves both viewports, light and dark)
npm run e2e:cast:libmedia -w tools/e2e   # casting from libmedia (MKV): 5 player states × 6 cast endings, the page's player resumes and never fails (Chromium, fake Cast adapter)
npm run e2e:layout -w tools/e2e [-- --only <regexp>]   # layout of every screen at 375×667 (touch) and 1920×1080, light and dark: overflow, 44 px targets, text clipped or covered; screenshots and metrics.json in tools/e2e/results/layout/ (Chromium; docs/design-audit.md)
node scripts/env-docs.mjs          # every env var read by the code documented (docs/operations.md › Environment variables); lists what is missing
PUBLIC_DEFAULT_GATEWAY=vps npm run e2e     # the browser sessions with the VPS as primary gateway (docs/operations.md › Default data path)
```

Astro dev server: prefer background mode (`astro dev --background`, then
`astro dev stop|status|logs`). Astro docs: https://docs.astro.build.

CI (`.github/workflows/ci.yml`): verify + web build (`check:dist`) + gateway
dry-run bundle, actionlint, e2e in three parallel jobs (`npm run
e2e:core`, `e2e:browser-1`, `e2e:browser-2`; `npm run e2e` runs the three
in a row; the browser session enforces 40 billed requests/GB and each job
uploads `tools/e2e/results/` as the `measurements-<group>` artifact;
`docs/measurements.md`; the runner's own Chrome is used when it has one),
dependency audit
(`node scripts/audit-npm.mjs`: high/critical npm advisories fail unless
accepted, with reason and expiry, in `audit-allowlist.json`; `cargo audit`),
gitleaks (working tree and history). Deploy (`.github/workflows/deploy.yml`,
setup in `docs/operations.md`): after a green CI on a push to `main`,
`wrangler deploy` of the gateway and `wrangler pages deploy` of the site
(served from `/` on Cloudflare Pages); the VPS is deployed by hand.

## Global rules (from the plan's `global_rules`)

- The original PoC folders (magnet-watcher, magnet-worker, magnet-seeders)
  are read-only references: never modify them.
- One milestone per session, run by a tech lead agent (`agent_policy`):
  it picks how many subagents and which model and effort for each task
  (stronger when in doubt) and reviews their diffs. Every session starts
  without memory: read AGENTS.md, docs/architecture.md, docs/design.md
  and the documents the tasks cite first.
- The human is involved only at the gates (U1-03 design sign-off, U4-02
  Cast), for architectural or layout doubts, and at the final review
  (U5-06).
- Never commit, push or deploy: leave changes in the working tree.
- At the end of every task `npm run verify` exits 0, and `npm run e2e`
  at the end of every milestone.
- No secrets in versioned code or config: environment variables or the
  secret store only (`.dev.vars`, `.env*` are git-ignored; only `*.example`
  files with placeholders are versioned).
- Validate every external input (frames, peer-wire messages, magnets, HTTP
  parameters, data read from browser storage).
- Logs carry no sensitive data: no client IPs, peer addresses, info-hashes,
  magnets or file names.
- If docs/architecture.md and the plan's `resolved_decisions` disagree, the
  `resolved_decisions` win.
- If a task is blocked by an open question, don't assume the answer: stop
  and report it.
- Tasks with `executor: human` are gates and the final review: the tech
  lead stops there and asks.
- UI work follows docs/design.md: existing primitives and composites, no
  one-off styles, similar elements look the same, both reference
  viewports (375×667 and 1920×1080) checked. A layout question that
  docs/design.md doesn't settle goes to the human.

## Gateway specifics

- `ALLOW_PRIVATE_PEERS=1` (tunnels may reach 127.0.0.1/private peers) is
  for `wrangler dev` only: put it in `.dev.vars` or pass `--var`; it is
  honoured only for requests to a loopback host and must never appear in
  `wrangler.jsonc` (a test enforces it).
- The Durable Object stores nothing.

## VPS gateway specifics

- `services/seeders` serves `/v1/tunnel` with the same protocol, checks and
  `TUNNEL_*` variables as the Cloudflare gateway (docs/tunnel-protocol.md);
  `ALLOW_PRIVATE_PEERS` (`1`/`true`) reaches tunnels only for direct
  loopback requests without the proxy's client-IP header.
- On a session's `announce` frame (M4-02) it announces its port to trackers
  and the DHT and accepts inbound peers (`TUNNEL_INBOUND_ADDR`; unset =
  off): only while a session asks, never before. The same port number
  takes uTP on UDP (M4-04e: inbound peers, and outbound `open`s with
  transport uTP of sessions that announce the info-hash), so it must
  differ from `DHT_PORT`; the Cloudflare gateway fails uTP `open`s with
  UNSUPPORTED_TRANSPORT.
- Hole punching (M4-05, BEP 55) adds no frame: the engine sends the
  rendezvous inside peer-wire `data` and then a uTP `open`; the gateway
  only dials (docs/tunnel-protocol.md › Hole punching). The engine never
  relays for other peers.
