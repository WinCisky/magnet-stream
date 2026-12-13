# Improvements after M5

Work found by the post-M5 review (2026-12-10) and not yet planned in
`implementation-plan.json`. Each item has a status, the reason it is
needed, what to build, where it goes, how to test it and when it is done.
Update the status and the log at the bottom as work lands.

Statuses: `todo` · `in progress` · `done` · `dropped` (with the reason).

| id | item | kind | status |
|---|---|---|---|
| IMP-01 | `.torrent` files as input (upload, drag and drop) | feature | done |
| IMP-02 | Timeout for WebRTC connections asked of the page | robustness | done |
| IMP-03 | One host filter for WebSocket trackers and web seeds | robustness | done |
| IMP-04 | Offers of a tracker that went away free their slots at once | robustness | done |
| IMP-05 | Real counters in the tracker's `stopped` announce | robustness | done |
| IMP-06 | Drop a web seed at once when it fails CORS before any byte | robustness | done |
| IMP-07 | TURN relay for WebRTC peers | feature (explained, not scheduled) | todo |

Every item follows the project's global rules (AGENTS.md): validate every
external input, log nothing sensitive, no secrets in versioned files,
`npm run verify` and `npm run e2e` exit 0 at the end, no commit or push by
the agent.

Already fixed by the review (in the working tree, for reference):

- A web seed banned after it had closed was attached again
  (`connection-manager.ts`, `webSeedTick`).
- A WebRTC peer that closed before its corrupt piece was judged escaped the
  ban (`webrtc.ts`, `WebPeers.past`).
- WebRTC connection ids restarted at 1 for each session of the worker, so a
  late page reply could land on a new session's connection
  (`rtc-bridge.ts`, ids unique for the worker's lifetime).

---

## IMP-01 · `.torrent` files as input

**Why.** Today the site only takes magnets. A magnet carries the info-hash,
some trackers and `ws=` web seeds; everything else (the file list, the
piece hashes) must first be fetched from peers or from the VPS
(`/metadata?ih=`) before playback can start. A `.torrent` file already has
all of it. It also carries the BEP 19 `url-list` at its top level, outside
the info dict: that is where real torrents put their web seeds, and a
magnet can never deliver it (the engine reads `url-list` inside the info
dict today, which only test torrents do; see the review).

Benefits:

- No metadata wait: the file list shows at once, even for a swarm whose
  peers are slow to answer or for a torrent the VPS has never seen.
- Real web seeds (`url-list`) and every tracker of `announce` and
  `announce-list` (BEP 12).
- Works when the VPS is down.

**What to build.**

1. *Engine* (`packages/engine/src/torrent-file.ts`, exported from
   `index.ts`): `parseTorrentFile(bytes)` returns
   `{ infoBytes, meta, trackers, webSeeds }`.
   - Size cap before parsing (same order as the metadata cap,
     `MetainfoLimits`, plus a few KiB for the outer dict); bencode decoded
     with the existing strict decoder (`bencode.ts`).
   - The top level must be a dict with an `info` dict. `infoBytes` are the
     **exact bytes** of the `info` value as they appear in the file (not
     re-encoded): the info-hash is computed from them, SHA-1 for v1 and
     hybrid, SHA-256 for v2 (`meta version` 2), and `parseInfoDict` checks
     them like any fetched metadata.
   - `announce` (string) and `announce-list` (list of lists of strings):
     kept as raw tracker strings, deduplicated, bounded (e.g. 64); the
     session filters them as it filters a magnet's `tr=`.
   - `url-list` (string or list of strings): bounded like the magnet's
     `ws=` (16 strings, 2048 characters each); `checkWebSeedUrl` decides
     later, as for every web seed.
   - Everything else (`comment`, `created by`, `creation date`, `nodes`,
     `httpseeds`) is ignored.
   - A magnet-equivalent: `magnetOf(torrent)` builds the `Magnet` the rest
     of the code already takes (`infoHash`, `v1`/`v2`, `trackers`,
     `webSeeds`), so the session code changes little.
2. *Web app.*
   - `magnet-input-step.svelte` / `magnet-form.svelte`: a file picker
     (`accept=".torrent,application/x-bittorrent"`) and drag and drop on
     the input area, beside the magnet field. One file at a time.
   - The page reads the file (`File.arrayBuffer()`, size checked first),
     hands the bytes to the session worker in `start` (new optional field
     `torrent: ArrayBuffer`, transferred; `session-protocol.ts` validates
     it: type, size cap).
   - `session.worker.ts`: with `torrent` set, the metadata is known at
     once: it takes the place of the `memory.metadata(infoHash)` result
     (source `file` in diagnostics, beside `cache`, `vps`, `peer`), and
     is stored in session memory like fetched metadata, so a reload resumes
     without the file. The VPS `/peers` stream is still used for peers;
     `/metadata` is not called.
   - The info dict's `url-list` stays supported (test torrents), but the
     top-level `url-list` of a file is the real source.
   - The URL bar: no magnet in it for a file. The saved list (`saved-step`)
     shows the torrent by name as today.
     *As built:* the URL bar and the saved list hold the file's magnet
     (`torrentMagnet`: `xt` btih and/or btmh, `dn`, the top-level
     `url-list` as `ws=`, then the trackers that fit within the magnet cap
     of 8 KiB). Sessions, the saved list (`library-core.ts` records a
     magnet) and a reload are all keyed by a magnet; with one in the URL a
     reload resumes like any magnet: the info dict from session memory
     (source `cache`), the web seeds and trackers from the magnet, no file
     needed. Without it a reload would land on the empty home page. The
     page parses the file (`torrent-input.ts`) only to make that magnet;
     the worker parses the bytes again (untrusted there too) and refuses a
     file whose hashes differ from the magnet's.
3. *Not in scope:* fetching a `.torrent` from a URL. A browser can fetch
   it only if the site serving it sends CORS headers, which most do not;
   fetching it through the VPS would make the VPS fetch arbitrary URLs
   (an open proxy). The user downloads the file and drops it in.

**Security.** The file is untrusted input: size cap before reading, strict
bencode, bounded lists, string lengths checked, the info dict verified
against its own hash, tracker and web seed URLs go through the existing
filters. The file name, its trackers and its URLs are never logged.

**Tests.**

- Engine unit tests: v1, v2-only and hybrid files from `tools/fake-peer`
  (add `torrentFile(torrent, { announce, announceList, urlList })` that
  writes a real top-level `url-list`); `infoBytes` equal the original
  bytes even with keys the encoder would order differently; refusals:
  not a dict, no `info`, oversized, bad `announce-list` shapes, a
  `url-list` of the wrong type (ignored, not fatal).
- Web unit test: the `start` message with a torrent is validated
  (`session-protocol.test.ts`).
- Browser e2e (`e2e:torrent-file`): drop a `.torrent` whose only data
  source is a local web seed named by its top-level `url-list`; the file
  list shows without any metadata request (no `/metadata` hit on the test
  VPS, no `ut_metadata` message), every piece verified, bytes on the
  `webseed` path.

*As built:* the `/peers` stream is asked with the magnet of all the
file's trackers (its `magnet=` parameter, as for a magnet with `tr=`); a
late `info` line from it is ignored (`late`). The engine's `parseTorrentFile`
takes the `info` bytes with `dictValueSpan` (`bencode.ts`: the strict
decoder checks the whole file first, the helper walks the top-level dict
and returns the value's byte offsets), and the size cap is the metadata
cap (16 MiB) plus 256 KiB (v2 `piece layers` live outside the info dict;
they are ignored). A hybrid file is checked against both hashes, its wire
hash is the v1 one, as `parseMagnet` picks it.

**Done when.** A `.torrent` dropped on the page plays like a magnet, with
its file list shown at once, its top-level `url-list` used as web seeds and
its trackers used; resume after a reload works; tests above green;
`docs/architecture.md` is not edited (human-owned): the change is
described in `docs/operations.md` › troubleshooting if needed and in this
file.

---

## IMP-02 · Timeout for WebRTC connections asked of the page

**Why.** The worker asks the page to create each RTCPeerConnection
(`rtc-bridge.ts`). If the page never replies (page busy, a browser bug, a
message lost when the page is reloading), the connection's slot stays
taken forever: after `MAX_BRIDGED` (16) such slots the session can make no
WebRTC connection at all. The engine's own timeout (`closingWithin`) cannot
help: it only closes an offer once the provider hands one back.

**What to build.** In `BridgedRtcProvider.open()`, a timer per slot
(e.g. 20 s, above the page's 5 s ICE gathering cap): if `rtc-local` has not
arrived by then, the slot is closed (`rtc-close` sent to the page, promises
rejected). The timer is cleared when the SDP arrives or the slot closes.

**Tests.** `apps/web/src/lib/torrent/webrtc.test.ts` with fake timers: a
page that never answers frees the slot after the timeout, and 16 silent
requests do not block the 17th once they expire.

**Done when.** No slot outlives the timeout without an SDP.

**As built.** `SDP_TIMEOUT_MS` (20 s) in `rtc-bridge.ts`, one timer per
slot, armed in `open()`, cleared by `rtc-local` and by any close; on expiry
the slot closes like any other (`rtc-close` to the page, the offer or
answer promise rejected with `timeout`). The constructor takes
`{ sdpTimeoutMs }` for tests. After the SDP the channel is the engine's to
wait for (`connectTimeoutMs`, webrtc.ts), as before.

---

## IMP-03 · One host filter for WebSocket trackers and web seeds

**Why.** Two filters decide which hosts a magnet may make the browser
contact:

- `webseed.ts` › `publicHost`: refuses private and loopback IPs **and**
  local names (`localhost`, `.local`, `.lan`, `.internal`, `.home.arpa`,
  single-label names...).
- `ws-tracker.ts` › `webSocketTrackers`: refuses private IPs and
  `localhost`, but accepts `wss://router.lan/` or `wss://nas.local/`.

So a magnet can point the browser's tracker WebSocket at a device on the
user's home network. Browsers' Private Network Access rules limit what
such a request can do, but the project's rule is to refuse it ourselves.

**What to build.** One function (e.g. `packages/engine/src/hosts.ts`,
`publicHost(hostname)`) used by both. `webSocketTrackers` keeps its
`allowLocal` exception (loopback only, local tests on an http page).

**Tests.** The existing tests of both modules, plus tracker cases for
`.local`, `.lan`, `.internal`, a single-label name, `[fe80::1]`,
`[::ffff:10.0.0.1]`.

**Done when.** Both modules import the same filter and the new cases are
refused.

**As built.** `packages/engine/src/hosts.ts` holds `publicHost` and
`LOCAL_SUFFIXES` (moved from `webseed.ts`, which re-exports `publicHost` so
its importers are unchanged). `webSocketTrackers` drops its own IP regex:
a `wss:` tracker is kept only if `publicHost` accepts its host; the
`allowLocal` loopback exception for local tests is as before. Tests in
`ws-tracker.test.ts`: local names (`.lan`, `.local`, `.internal`,
`.home.arpa`, `.home`, `.corp`, `.localdomain`, one label), link-local,
ULA, unspecified and IPv4-mapped private IPv6, 0.0.0.0, link-local and
172.16/12 IPv4 refused; public names and IPs kept; the tracker filter
agrees with `publicHost` case by case.

---

## IMP-04 · Offers of a tracker that went away free their slots at once

**Why.** Each announce carries up to 4 WebRTC offers, and each offer
holds one of the session's WebRTC slots (`maxPeers`, 8) until it is
answered or its 50 s timeout ends. When the tracker that carried them
closes or fails, nobody can answer them any more, but they keep their
slots for up to 50 s, so the other trackers can send fewer offers (or
none) in that time.

**What to build.** `WsTracker` gains an `ended` handler (called from
`failed()` and `stop()`); `WebPeers` closes the pending offers whose
`tracker` is that one and clears their timers. Offers already answered
(connection being set up) are left alone.

**Tests.** `packages/engine/test/webrtc.test.ts`: a tracker announces with
offers, then its socket closes: the offers are closed at once and the
room is back.

**Done when.** No offer outlives its tracker.

**As built.** `WsTrackerHandlers.ended(tracker)` is called once per
connection that ends (`failed()`: close, error, open timeout, `failure
reason`; and `stop()`), before any reconnect or drop; `WsTracker.connected`
says whether its socket is open. `WebPeers` closes that tracker's pending
offers at once (`closeOffersOf`, timers cleared). Also fixed on the way:
offers that finished gathering after their tracker's socket closed were
registered anyway (`prepare` checked `active`, which stays true while a
reconnect is pending); it now checks `connected` and closes them. Tests:
`webrtc.test.ts` (unanswered offers closed at once, the answered one kept;
offers gathered for a closed socket never kept, nothing sent),
`ws-tracker.test.ts` (`ended` on close, failure reason and stop). (`ended` is also called on a `stop()` or failure with no connection open, e.g. during a back-off: harmless, there is nothing to close.) Both
webrtc tests fail on the code before the change.

---

## IMP-05 · Real counters in the tracker's `stopped` announce

**Why.** When the session leaves a WebSocket tracker it sends a `stopped`
announce with `uploaded: 0, downloaded: 0` (`ws-tracker.ts` › `stop()`).
Trackers use these numbers for their statistics and some for ratio rules;
zero is wrong, and differs from every other announce of the session.

**What to build.** `stop()` takes the counters from the handlers (the
same `counters()` the session already gives `prepare`, without making
offers; a synchronous getter, since `stop()` cannot wait) and sends
`uploaded`, `downloaded` and `left` as the last announce did.

**Tests.** `ws-tracker.test.ts`: the `stopped` message carries the
counters the host reports.

**Done when.** The `stopped` announce carries the session's real numbers.

**As built.** `WsTrackerHandlers.counters()` (optional, synchronous);
`WebPeers` passes the session's `counters()` (the same numbers its
announces carry; the uploader's byte count survives the session's
`closeConnections`, which stops the trackers). `stop()` sends `left`
(when known), `uploaded` and `downloaded` from it; if the handler is
missing or throws, those of the last announce, never zeros. Tests:
`ws-tracker.test.ts` (current counters; fallback to the last announce's;
`left` left out while unknown), `webrtc.test.ts` (the session's counters
reach the `stopped` announce).

---

## IMP-06 · Drop a web seed at once when it fails CORS before any byte

**Why.** A web seed whose server sends no CORS headers can never work in a
browser: `fetch` fails with a network error every time. Today that failure
counts as temporary, so the seed is retried with back-off up to
`maxFailures` times (the web seed e2e shows `failed {"network":1}` for the
no-CORS seed without dropping it). Each retry is a wasted request and a
console error.

A plain network error cannot be told apart from a CORS refusal in
JavaScript, so the rule is: **a seed that has never delivered a byte and
whose very first request fails with `network` is dropped** (reason
`network`, counted in diagnostics as today). A seed that delivered before
keeps the current retry rules (a real outage can clear).

**What to build.** In `connection-manager.ts` › `webSeedGone`: if the
failure reason is `network`, the seed has delivered nothing this session,
and it is its first failure, drop it. Keep `timeout` and `http_5xx`
retryable.

**Tests.** `webseed.integration.test.ts`: the no-CORS case is dropped
after one request; a seed that delivers, then fails with `network`, is
still retried. The `e2e:webseed` check updated: the no-CORS seed shows
`dropped {"network":1}`.

**Done when.** A no-CORS seed costs one request per session.

**As built.** `WebSeed.delivered` in `connection-manager.ts` is set once
a seed has sent any bytes this session (blocks delivered, or body bytes
read by its transport). `webSeedGone` drops a seed whose failure is
`network`, that never delivered, on its first failure of the session; every
other case keeps the retry rules (`timeout` and `http_5xx` stay
retryable). Tests: `webseed.integration.test.ts` (no CORS: one request,
dropped `network`; a seed that served, then fails twice with `network`,
is retried and completes the file); `e2e:webseed` now checks the no-CORS
seed is dropped after one failure; `docs/operations.md` › Web seeds says
so.

---

## IMP-07 · TURN relay for WebRTC peers (explained)

### The problem in simple terms

Two browsers that want to talk directly first have to find a way to reach
each other. Most home and mobile connections sit behind a **NAT**: the
router shares one public address among every device in the house and only
lets in traffic that answers something sent from inside. It is like an
apartment building with one street address and a doorman who only lets in
replies to letters the residents sent.

WebRTC tries, in order:

1. **Direct (host candidates):** works only on the same network, or
   machines with a public address.
2. **STUN (what the site uses today):** each browser asks a public STUN
   server "what address do you see me from?". Both then send packets to
   each other's public address at the same time, so each doorman sees an
   answer to a letter his resident just sent and opens the door. This is
   *hole punching*. It works for most home routers.
3. **TURN:** when hole punching fails, both browsers connect to a **relay
   server** on the internet and the relay forwards every byte between
   them. Like two people who cannot visit each other meeting at a post
   office that passes letters back and forth.

Hole punching fails with "strict" NATs: many mobile carriers (carrier-grade
NAT), corporate and university networks, some routers. Public measurements
put the share of WebRTC connections that need a relay at roughly 10–20%.
With STUN only, those peers are simply never connected: the session does
not fail, it just has fewer WebRTC peers (the tunnels and web seeds still
work).

### What adding TURN would mean

- **A TURN server.** Open source `coturn` (or a hosted service). It could
  run on the VPS next to the seeders service, or elsewhere.
- **Credentials, which must not be public.** A TURN server relays traffic
  for anyone who has its password, so the password cannot go into the
  site's JavaScript (anyone could read it and use the relay for free; the
  project also forbids secrets in a public bundle). The usual solution is
  **short-lived credentials**: the server and our backend share a secret;
  when a session starts, the backend gives the page a username like
  `<expiry time>:<random id>` and a password computed from the secret
  (HMAC, the "TURN REST API" scheme coturn supports). The credentials
  stop working after, say, one hour. Our backend here would be the
  Cloudflare gateway Worker or the VPS service (a small endpoint, rate
  limited, Origin checked).
- **Bandwidth costs.** Unlike STUN (a few tiny packets), TURN carries
  every byte of the video for the relayed peers. A 2 GB film fetched over a
  relayed WebRTC peer means 2 GB in and 2 GB out on the relay. This is the
  real cost and the reason TURN needs limits: per-session byte caps,
  per-IP quotas, a total bandwidth cap, and probably relaying only when
  the swarm has no other source.
- **Privacy.** The relay sees which peers talk to which (not what they
  say, which is encrypted by WebRTC's DTLS), and the operator becomes
  responsible for traffic it relays. For a BitTorrent client this matters
  legally in some countries; it needs a decision before any code.
- **Engine and page changes are small:** `webrtc-config.ts` would accept
  `turn:`/`turns:` URLs fetched at run time (not built in), `rtc-host.ts`
  passes them with their credentials to `RTCPeerConnection`, and a
  diagnostics counter tells how many WebRTC peers came through the relay.

### Recommendation

Not now. WebRTC peers are an extra source next to the tunnels and web
seeds; the peers TURN would add are the minority, and each of their bytes
would cost relay bandwidth comparable to what the Cloudflare/VPS tunnels
already carry. Revisit if measurements show WebRTC peers are a large share
of useful data **and** many set-ups fail at ICE (add a diagnostics counter
of ICE failures first: that number decides whether TURN is worth it).
Needs a human decision (cost, legal exposure) recorded as a new
`resolved_decisions` entry before implementation.

---

## Log

| date | id | change |
|---|---|---|
| 2026-12-10 | — | document created from the post-M5 review |
| 2026-12-10 | IMP-01 | done: `packages/engine/src/torrent-file.ts` (`parseTorrentFile`, `magnetOf`, `torrentMagnet`; `dictValueSpan` in `bencode.ts`, `magnetUri` in `magnet.ts`), `torrentFile` in `tools/fake-peer`; page: file picker and drag and drop (`magnet-form.svelte`), `torrent-input.ts`, `start.torrent` (validated, transferred), worker metadata source `file` kept in session memory; URL and saved list keep the file's magnet (see As built); tests: engine `torrent-file.test.ts`, web `torrent-input.test.ts`, `session-protocol.test.ts`, `metadata-race.test.ts`; `e2e:torrent-file` in `npm run e2e` |
| 2026-12-13 | IMP-02 | done: per-slot SDP timeout in `apps/web/src/lib/torrent/rtc-bridge.ts` (`SDP_TIMEOUT_MS`, 20 s, `sdpTimeoutMs` option); tests in `webrtc.test.ts`: 16 silent requests expire and free their slots, an SDP in time is not timed out, no stale timer after a close |
| 2026-12-13 | IMP-03 | done: shared host filter `packages/engine/src/hosts.ts` (`publicHost`), used by `webseed.ts` and `ws-tracker.ts` (`webSocketTrackers`); tracker tests for local names and private IPv6/IPv4 ranges |
| 2026-12-13 | IMP-04 | done: `ended` handler and `connected` getter in `ws-tracker.ts`; `WebPeers.closeOffersOf` and the `connected` check in `prepare` (`webrtc.ts`); tests in `webrtc.test.ts` and `ws-tracker.test.ts` |
| 2026-12-13 | IMP-05 | done: `counters` handler and last-announce fallback in `ws-tracker.ts` `stop()`; `WebPeers` passes the session's counters; tests in `ws-tracker.test.ts` and `webrtc.test.ts` |
| 2026-12-13 | IMP-06 | done: never-served web seed dropped on its first `network` failure (`connection-manager.ts`, `WebSeed.delivered`); tests in `webseed.integration.test.ts`; `e2e:webseed` check and `docs/operations.md` updated |
| 2026-12-13 | review | final review fixes: a long `.torrent` name cut inside an emoji left a lone surrogate and `torrentMagnet` threw (`sliceWhole` in `metainfo.ts`, `dn` made well formed in `magnetUri`); `publicHost` strips every trailing dot and refuses empty labels (`router.lan..`); a doc comment in `ws-tracker.ts` back on its getter; tests in `torrent-file.test.ts`, `webseed.test.ts`, `ws-tracker.test.ts`. Kept as designed: IMP-06 may drop a CORS-correct seed whose first request hits a passing network blip (see operations.md › Web seeds) |
