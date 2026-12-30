# magnet-stream — agent guide

Magnet streaming in the browser through persistent tunnels: a full
BitTorrent client in the page, a tunnel gateway on Cloudflare Durable
Objects, discovery with peer scouting and metadata, and a fallback gateway
on a VPS; no database, no persistent server-side storage (bounded in-memory
caches on the VPS only). The browser uploads to peers only when the user
turns "Share with peers" on (off by default).

Read first: `docs/architecture.md` (system), `docs/design.md` (UI) and the
documents in `docs/` that the area you change cites (index:
`docs/README.md`).

## Layout

| path | what |
|---|---|
| `apps/web` | Astro + Svelte site: player, UI, streaming service worker (`src/lib/stream/`), session worker and engine glue (`src/lib/torrent/`: RTCPeerConnections for WebRTC peers in `rtc-host.ts`/`rtc-bridge.ts`, `.torrent` input in `torrent-input.ts`), Cast sender and receiver (`src/lib/cast/`), FFmpeg decoders and demuxers built here (`codecs/`), search plugins (`src/lib/search/`: store, client, search run), routes, lookup and picks of the home flow (`src/lib/flow/`) |
| `apps/gateway` | Cloudflare Worker: tunnel Durable Object (`/v1/tunnel`) |
| `services/seeders` | Rust VPS service: peer discovery (trackers + DHT), scouting, metadata (streamed `/peers?ih=`, `/metadata?ih=`), in-memory caches only; fallback tunnel gateway `/v1/tunnel` (`src/tunnel/`) with session announce and inbound peers, uTP (BEP 29, `src/utp/`) and hole punching (`src/tunnel/punch.rs`) |
| `packages/tunnel-protocol` | frame codec of the browser ↔ gateway tunnel (no runtime deps) |
| `packages/engine` | browser BitTorrent engine: tunnel client, connection manager, peer-wire, metadata, peer exchange, verified download, upload (tit-for-tat choker), escalation to the VPS gateway, BEP 55 hole punching, web seeds (BEP 19), WebSocket trackers and WebRTC peers, `.torrent` files (`torrent-file.ts`) |
| `packages/search-plugin` | search plugin protocol (`docs/search-plugins.md`): limits, validators of manifests, lists and results, merge by info-hash |
| `tools/fake-peer` | deterministic test torrents, a scriptable BitTorrent peer, a BEP 19 web seed, real `.torrent` bytes |
| `tools/harness` | test helpers: free ports, swarms, `wrangler dev`, the VPS gateway (hermetic), fake HTTP and WebSocket trackers, the few-seeders stack, a fake search plugin, a WebSocket-to-TCP bridge |
| `tools/e2e` | hermetic end-to-end tests (engine, gateways, browser sessions, uTP interop, layout); `npm run stack -w tools/e2e [-- --nat \| --search]` local stack |
| `tools/search-plugin-kit` | for plugin authors: `definePlugin` and a Node adapter, the checker, the build of the one-file kit, `examples/` (Workers) |
| `tools/spike` | Phase 0 measurement CLI and Cast device check (`docs/spike-report.md`) |
| `scripts/` | `check-vps-tunnel.mjs` (smoke test of a deployed VPS gateway), `env-docs.mjs` (every env var the code reads is documented in docs/operations.md; run by `npm test`), `audit-npm.mjs` |
| `docs/` | architecture, UI design, tunnel protocol, discovery API, storage, player, measurements, operations runbook, decision records (`decisions/`) |

npm workspaces (`apps/*`, `packages/*`, `tools/*`) and a Cargo workspace
(`services/seeders`) share the root. Lockfiles (`package-lock.json`,
`Cargo.lock`) are versioned. Rust toolchain pinned in `rust-toolchain.toml`.
Node ≥ 22.18: packages and tools are TypeScript run directly by Node (type
stripping), so they use **erasable syntax only** (no enums, no parameter
properties, `.ts` extensions in relative imports).

## Commands (from the root)

```sh
npm ci                 # install every workspace
npm run verify         # lint + typecheck + TS tests + cargo fmt --check + clippy -D warnings + cargo test
npm run e2e            # every end-to-end suite: e2e:core, e2e:browser-1 to -4, layout (see below)
npm run build          # apps/web build, apps/gateway typecheck
npm run lint | typecheck | test
npm run fake-peer -- --port 6881 --size 8MiB --seed 1
npm run spike -- --gateway ws://127.0.0.1:8787 --peer 127.0.0.1:6881 --bytes 64MiB
npm run stack -w tools/e2e -- --search   # the built site on :4321 with fake search plugins and films that play
npm run check-plugin -- <address> [--query <term>]   # checks a search plugin or a list as the site would ask it
npm run build -w tools/search-plugin-kit   # the kit, its types and the checker as single files, in dist/
npm run dev -w apps/gateway        # wrangler dev on :8787 (copy .dev.vars.example to .dev.vars)
npm run dev -w apps/web            # astro dev
npm run test:integration -w apps/gateway
E2E_GATEWAY=vps npm run e2e -w tools/e2e   # an engine e2e through the VPS gateway (cargo build of services/seeders)
PUBLIC_DEFAULT_GATEWAY=vps npm run e2e     # the browser sessions with the VPS as primary gateway
node scripts/check-vps-tunnel.mjs --gateway https://<vps> --origin https://<site>   # VPS tunnel smoke test
node scripts/env-docs.mjs          # lists env vars read by the code but not documented
```

End-to-end suites (`npm run <name> -w tools/e2e`; the browser ones run
Chromium):

- `e2e`, `e2e:scout`, `e2e:corrupt`, `e2e:vps`, `e2e:inbound`,
  `e2e:check-vps`, `e2e:few-seeders`: engine downloads through the
  Cloudflare and VPS gateways (scout-guided dial, corrupting peers, inbound
  seed behind NAT, gateway killed mid-download, …).
- `e2e:interop`: uTP with libtorrent and Transmission and a BEP 55 hole
  punch (Docker; skipped without it unless `REQUIRE_INTEROP_E2E=1`).
- `e2e:browser`, `e2e:browser:vps`, `e2e:lookup`, `e2e:few`: upload,
  file-list lookup, few seeders and escalation, bytes by path.
- `e2e:webseed`, `e2e:torrent-file`, `e2e:webrtc`: web seeds, `.torrent`
  files, WebRTC peers.
- `e2e:opfs`, `e2e:resume`, `e2e:library`: storage, resume after reload,
  the Library page.
- `e2e:plugins`: the search plugins page (add from an address or a list,
  on/off, remove; public names mapped to local fake plugins).
- `e2e:search`: search, results and picks, with fake plugins and peers.
- `e2e:stream`, `e2e:libmedia`, `e2e:cast`, `e2e:cast:libmedia`: playback
  (MP4 through the service worker, MKV through libmedia) and casting.
- `e2e:layout [-- --only <regexp>] [--shard k/n]`: every screen at 375×667
  (touch) and 1920×1080, light and dark; screenshots in
  `tools/e2e/results/layout/`.

Suites that build the site can't start at the same moment in one checkout:
the builds share `apps/web/.astro`.

Astro dev server: prefer background mode (`astro dev --background`, then
`astro dev stop|status|logs`). Astro docs: https://docs.astro.build.

CI (`.github/workflows/ci.yml`): verify + web build (`check:dist`) + gateway
dry-run bundle, actionlint, e2e in seven parallel jobs (`e2e:core`,
`e2e:browser-1` to `-4`, `e2e:layout-1` and `-2`, balanced to about five
minutes each: a new suite goes in the shortest; the browser session enforces
40 billed requests/GB and each job uploads `tools/e2e/results/` as an
artifact, `docs/measurements.md`), dependency audit (`node scripts/audit-npm.mjs`:
high/critical npm advisories fail unless accepted, with reason and expiry,
in `audit-allowlist.json`; `cargo audit`), gitleaks. Deploy
(`.github/workflows/deploy.yml`, setup in `docs/operations.md`): after a
green CI on a push to `main`, `wrangler deploy` of the gateway and
`wrangler pages deploy` of the site; the VPS is deployed by hand.

## Rules

- Never commit, push or deploy: leave changes in the working tree.
- `npm run verify` exits 0 after every change; run `npm run e2e` (or the
  suites the change touches) before calling work done.
- No secrets in versioned code or config: environment variables or the
  secret store only (`.dev.vars`, `.env*` are git-ignored; only `*.example`
  files with placeholders are versioned).
- Validate every external input (frames, peer-wire messages, magnets, HTTP
  parameters, data read from browser storage).
- Logs carry no sensitive data: no client IPs, peer addresses, info-hashes,
  magnets or file names.
- `docs/architecture.md` is written by the human; don't edit it. Decisions
  that supersede it are in `docs/decisions/`.
- If something depends on an open question, don't assume the answer: stop
  and ask.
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
- On a session's `announce` frame it announces its port to trackers and
  the DHT and accepts inbound peers (`TUNNEL_INBOUND_ADDR`; unset = off):
  only while a session asks, never before. The same port number takes uTP
  on UDP (inbound peers, and outbound `open`s with transport uTP of
  sessions that announce the info-hash), so it must differ from
  `DHT_PORT`; the Cloudflare gateway fails uTP `open`s with
  UNSUPPORTED_TRANSPORT.
- Hole punching (BEP 55) adds no frame: the engine sends the rendezvous
  inside peer-wire `data` and then a uTP `open`; the gateway only dials
  (docs/tunnel-protocol.md › Hole punching). The engine never relays for
  other peers.
