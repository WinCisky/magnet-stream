# magnet-stream

Watch a magnet link in the browser while it downloads. The page runs a full
BitTorrent client; since a browser can't open TCP connections to peers, it
reaches them through tunnels: a gateway on Cloudflare Durable Objects, and a
fallback gateway on a VPS that also does peer discovery and metadata. Web
seeds, WebSocket trackers and WebRTC peers are used directly. No database
and no server-side storage: pieces are verified and kept in the browser
(OPFS). Uploading to peers is off unless the user turns on "Share with
peers".

The user can add search plugins, small web services hosted by others: the
home page then searches with them, and a result opens like a pasted magnet.
The site includes none and names none. To write one, read
`docs/search-plugins.md`.

## Layout

- `apps/web`: the site (Astro + Svelte): player, UI, streaming service worker, Cast, search plugins
- `apps/gateway`: Cloudflare Worker, the tunnel Durable Object
- `services/seeders`: Rust VPS service: discovery, scouting, metadata, fallback tunnel gateway (TCP and uTP)
- `packages/engine`, `packages/tunnel-protocol`: the browser BitTorrent engine and the tunnel frame codec
- `packages/search-plugin`: the search plugin protocol: limits, validators, merge of results
- `tools/`: fake peers, test harness, end-to-end tests, Phase 0 spike, the kit and the checker for plugin authors
- `docs/`: architecture, UI design, protocols, operations (index in `docs/README.md`)

## Quick start

Node ≥ 22.18 and the Rust toolchain of `rust-toolchain.toml`.

```sh
npm ci
npm run verify                      # lint, typecheck, tests (TS and Rust)
npm run stack -w tools/e2e          # local stack (fake seed, /peers stub, wrangler dev); prints the env for the site
npm run dev -w apps/web             # then start the site with the printed variables
npm run stack -w tools/e2e -- --search   # or: the built site on :4321 with fake search plugins and films that play
npm run e2e                         # every end-to-end suite
```

Contributor and agent notes (commands, rules, e2e suites): `AGENTS.md`.
Deployment and environment variables: `docs/operations.md`.
