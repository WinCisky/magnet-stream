# Cast through Google's media player: tasks by milestone

Status: **proposal, not scheduled.** Companion to
`docs/decisions/cast-hls.md` (read it first: design, risks, open questions).
These tasks are **not** in `implementation-plan.json`; when the human decides
to start, they are copied there as a new plan version (milestones `CH0`…`CH5`),
with the same fields as the U-tasks.

## Rules (from the plan's `global_rules` and `agent_policy`)

- One milestone per session, run by a tech lead agent that splits the work
  among subagents and reviews every diff (second reviewer; fixes sent back
  until clean). Executor per task: S → sonnet/medium, M → sonnet/high,
  L → opus/high, XL → opus/xhigh; **when in doubt, one step up**. Always XL:
  concurrency across tabs or workers, the engine contract, the Cast state
  machine and transport.
- The human is involved at the gates marked **(human)**, for layout doubts
  that `docs/design.md` doesn't settle, and for any architectural doubt.
- Never commit, push or deploy: changes stay in the working tree. At the end
  of every task `npm run verify` exits 0; `npm run e2e` at the end of every
  milestone.
- Erasable TypeScript only (no enums, no parameter properties, `.ts`
  extensions in relative imports). Validate every external input (Cast
  messages, data-channel messages, manifests, container data). Logs carry no
  device names, file names, info-hashes or magnets.
- Device-only checks cannot be automated: the agent writes a checklist, the
  human runs it, and the results go into `docs/decisions/cast-hls.md`.

## Dependency overview

```
CH0 spike ──(human gate CH0-03)──▶ CH1 segmenter ──▶ CH2 receiver + adapter ──▶ CH3 audio + subtitles ──▶ CH5 hardening
                                                                               └▶ CH4 video conversion (optional) ─┘
```

---

## CH0 · Feasibility spike (throw-away pages, one device session)

Goal: answer the nine open questions of `cast-hls.md` § 8 on the human's
Chromecast before any product code.

### CH0-01 · Static HLS through the receiver's service worker

- **Complexity / executor:** XL · opus/xhigh
- **Depends on:** none
- **Touches:** `tools/spike/cast-hls/` (new), `docs/decisions/cast-hls.md`
- **Description:** A spike receiver (CAF, `skipPlayersLoad: false`) and a
  spike sender (Cast SDK `LoadRequest`) in the style of `tools/spike/cast/`.
  Test assets made with ffmpeg: H.264/AAC fMP4 HLS VOD with two audio
  renditions (`#EXT-X-MEDIA`), one WebVTT rendition, plus an AC-3 and an HEVC
  variant. The receiver's service worker serves `/cast/<token>/…` by asking
  the page over a data channel (the U4-04 bridge), which answers from files
  on the sender. Report `DeviceCapabilities`, `canDisplayType` results,
  player load times, and which Google scripts load.
- **Acceptance:** every question 1, 2, 3, 4, 5 and 9 of § 8 has a
  yes/no/measurement in `cast-hls.md`; a checklist for the human exists.
- **Tests:** headless Chromium with a fake Cast layer proves the service
  worker bridge and the playlist/segment responses (the device decides the
  rest).
- **Security:** no secrets; App ID from the query string, as in the earlier spike.

### CH0-02 · Segmenter feasibility with libmedia

- **Complexity / executor:** XL · opus/xhigh
- **Depends on:** none (parallel with CH0-01; disjoint files)
- **Touches:** `tools/spike/cast-hls/segmenter/` (new)
- **Description:** In Node/Chromium, drive libmedia's demuxer and muxer
  (and transcoder package) to write fMP4 init and media segments from an MP4
  and an MKV given a keyframe index; measure segments per second at 1080p
  20 Mbit/s in a worker; check `tfdt` continuity and audio/video alignment;
  find out if an AAC encoder is available (libmedia WASM or WebCodecs
  `AudioEncoder`), and the cost of AC-3 → AAC for a 10 s segment; test on
  partial files (the recovery's index-first behaviour); count how many of
  the repository's fixtures lack a usable index.
- **Acceptance:** questions 6, 7 and 8 of § 8 answered with numbers; a list of
  libmedia limitations; a go/no-go for H.264 copy, audio conversion and
  video conversion.
- **Tests:** a verifier that parses the produced segments (boxes, timestamps)
  and plays them in headless Chromium through MSE.

### CH0-03 · **(human)** Gate: go / no-go and shape

- **Executor:** human
- **Depends on:** CH0-01, CH0-02
- **Description:** The human runs the device checklist, reads the results,
  and decides: HLS with CAF (continue), the MSE variant (`cast-hls.md` § 9:
  same segmenter, our receiver pipeline), or stop. Decides the mode policy of
  § 6 (direct + HLS, or HLS always) and whether video conversion is wanted.
  Recorded in `resolved_decisions` of the plan.

---

## CH1 · Segmenter (sender side, no Cast yet)

Goal: a worker that turns a `ByteSource` into an HLS presentation on demand.

### CH1-01 · Media index

- **Complexity / executor:** L · opus/high
- **Depends on:** CH0-03
- **Touches:** `apps/web/src/lib/cast/hls/index.ts` (+ tests)
- **Description:** From the first and last bytes the recovery already fetches,
  build the keyframe list, per-track codec records, durations and language
  tags for MP4/MOV (`moov`), MKV/WebM (`Cues`), and report "no usable index"
  for the rest. Reuses `player/probe.ts` and `player/tracks.ts` where
  possible. Pure functions over bytes; bounded memory.
- **Acceptance:** correct for the fixtures (moov first and last, MKV with
  cues at the end, multi-audio); a clear result for files without an index.
- **Tests:** unit tests with generated fixtures (`tools/fake-peer` and the
  e2e fixtures); hostile input (truncated boxes, huge counts) never throws
  past a bounded error and never allocates beyond a cap.
- **Security:** every length and count from the file is bounded.

### CH1-02 · Playlist generator

- **Complexity / executor:** M · sonnet/high
- **Depends on:** CH1-01
- **Touches:** `apps/web/src/lib/cast/hls/playlist.ts` (+ tests)
- **Description:** Master playlist (video + audio renditions + optional
  subtitles), media playlists (`#EXTINF` from keyframe distances,
  `#EXT-X-MAP`, `#EXT-X-PLAYLIST-TYPE:VOD`, `#EXT-X-ENDLIST`), URL scheme
  `/cast/<token>/…`; only URLs this module issued are served.
- **Acceptance:** validated with a reference HLS parser (a dev dependency
  or a vetted tool in `tools/`) and by the device spike's expectations.
- **Tests:** golden playlists; unknown URLs rejected.

### CH1-03 · fMP4 segment writer (copy mode)

- **Complexity / executor:** XL · opus/xhigh
- **Depends on:** CH1-01
- **Touches:** `apps/web/src/lib/cast/hls/segmenter.ts`,
  `apps/web/src/lib/cast/hls/worker.ts` (+ tests)
- **Description:** In a worker: init segments and media segments (`moof` +
  `mdat`, correct `tfdt`, B-frame offsets, edit lists avoided) for video and
  each audio track, copying packets read through the `ByteSource`
  (reads steer the torrent recovery as today). Request coalescing,
  cancellation on seek, a bounded segment cache, back-pressure. No main-thread
  work beyond messaging.
- **Acceptance:** segments play in headless Chromium through MSE and through
  an HLS player (Shaka in the test page) without gaps; seeks to any index
  point produce the right frames; memory bounded under a seek storm.
- **Tests:** box-level verifier; timestamp continuity across segments and
  renditions; cancellation; property test of random seeks.

---

## CH2 · CAF receiver, bridge and adapter

Goal: the Cast flow of the product on top of the segmenter, with the direct
mode kept.

### CH2-01 · Receiver on CAF's player

- **Complexity / executor:** XL · opus/xhigh
- **Depends on:** CH1-02, CH1-03
- **Touches:** `apps/web/src/pages/receiver.astro`,
  `apps/web/src/lib/cast/receiver/` (new files and edits),
  `apps/web/public/_headers` (receiver section if isolation must differ)
- **Description:** `skipPlayersLoad: false`; the service worker scoped to
  `/cast/` forwarding requests over the data channel; the **`LOAD`
  interceptor** (accept only the current token's master URL, strip every
  other field); `DeviceCapabilities` reported in the hello; the direct mode
  kept behind the same hello. Idle and inactivity timers set explicitly.
  Remove our remote-key handling only if the spike showed CAF's controls
  cover the remote.
- **Acceptance:** a LOAD of anything but our URL is refused (unit and
  integration tests with a fake CAF); the direct mode still passes its
  existing tests; the receiver page still loads isolated (or `_headers` is
  split with a test).
- **Security:** see `cast-hls.md` § 5.

### CH2-02 · Data-channel protocol v3 and sender bridge

- **Complexity / executor:** XL · opus/xhigh
- **Depends on:** CH1-03
- **Touches:** `apps/web/src/lib/cast/protocol.ts`, `byte-server.ts`,
  `apps/web/src/lib/cast/hls/bridge.ts` (+ tests)
- **Description:** URL requests and replies over the channel (size caps,
  integer ranges, exact field sets, no unknown fields), flow control as
  today (`bufferedAmount`, 1 MiB high water), cancellation, concurrency
  limits; capability fields in the hello; version 3 with the "Update the
  page" behaviour for old tabs.
- **Acceptance:** fuzzed messages never crash or leak; requests for URLs the
  segmenter did not issue are refused; throughput at least today's on the
  loopback test.
- **Tests:** protocol unit tests, fake-channel integration, mutation checks of
  the validators.

### CH2-03 · Adapter: CAF requests and status

- **Complexity / executor:** XL · opus/xhigh
- **Depends on:** CH2-01, CH2-02
- **Touches:** `apps/web/src/lib/cast/adapter.ts`, `sdk.ts`, `controller.ts`,
  `machine.ts` (only if a new event is needed), tests
- **Description:** `load` becomes a `LoadRequest` with `MediaInformation`
  (tracks, `activeTrackIds`, generic metadata only); play, pause, seek, rate
  and `EDIT_TRACKS_INFO` map to CAF requests; `MEDIA_STATUS` and
  `playerState`/`idleReason` map to the machine's `mediaStatus`/`loadFailed`/
  `receiverGone`; request ids replace `seq`/`ack`; a session joined by
  another sender is handled (status follows, our machine does not load).
- **Acceptance:** the machine's exhaustive tests still pass; every failure
  path still ends in local playback at the kept position; the adapter test
  suite runs against a fake Cast sender SDK with CAF-shaped replies.
- **Tests:** adapter integration, controller wiring, the cast e2e with the
  fake adapter extended to the HLS flow.

### CH2-04 · Mode selection in the page

- **Complexity / executor:** M · sonnet/high
- **Depends on:** CH2-03
- **Touches:** `apps/web/src/lib/cast/format.ts` (or a new
  `cast/mode.ts`), `apps/web/src/lib/player/video-player.svelte`
- **Description:** The table of `cast-hls.md` § 6: direct versus HLS per
  file, from the index result, the selected audio track and the receiver's
  capabilities; the audio menu stops being disabled when HLS is possible
  (the `audioNote` stays for the direct mode).
- **Acceptance:** each row of the table has a unit test; the language choice
  reaches the TV in HLS mode.
- **Tests:** unit and e2e (fake adapter) for each mode.

### CH2-05 · **(human)** Device check of the first end-to-end flow

- **Executor:** human, with a checklist from the agent
- **Depends on:** CH2-04
- **Description:** H.264/AAC MP4 and MKV, two audio languages, switch while
  casting, seek, rate, TV remote, Google Home / phone notification, stop,
  failure paths. Results in `cast-hls.md`.

---

## CH3 · Audio conversion and subtitles

### CH3-01 · Audio to AAC

- **Complexity / executor:** XL · opus/xhigh
- **Depends on:** CH2-05
- **Touches:** `apps/web/src/lib/cast/hls/audio-convert.ts`, worker code,
  libmedia build config if the spike requires it
- **Description:** Decode AC-3, E-AC-3, DTS, TrueHD, Vorbis and others
  (libmedia WASM decoders) and encode AAC-LC (WASM or WebCodecs), stereo or
  5.1 as the device allows, with segment-aligned frames and correct
  priming; cached per segment; decided from the receiver's capabilities.
- **Acceptance:** no clicks or drift over a two-hour file; seeks land in
  sync; CPU stays within a stated budget on the reference machine.
- **Tests:** signal-level tests (a tone with a known frequency through
  convert → decode), boundary tests, a long-file sync test.

### CH3-02 · Subtitles as WebVTT renditions

- **Complexity / executor:** M · sonnet/high
- **Depends on:** CH2-05 (parallel with CH3-01)
- **Touches:** `apps/web/src/lib/cast/hls/`, `apps/web/src/lib/player/webvtt.ts`
  reuse
- **Description:** Text tracks from the file (SRT/ASS/embedded) and from
  sidecar files the page already handles, as WebVTT renditions; the page's
  subtitle menu drives them while casting; no styling beyond CAF's.
- **Acceptance:** a text track shows and hides from the page and from the
  TV; sizes bounded; hostile subtitle text cannot inject markup beyond what
  WebVTT allows (existing sanitising reused).
- **Tests:** unit tests, e2e with the fake adapter.

---

## CH4 · Video conversion to H.264 (optional, only if the human wants it)

### CH4-01 · Capability and cost probe

- **Complexity / executor:** L · opus/high
- **Depends on:** CH2-05
- **Touches:** `apps/web/src/lib/cast/hls/` (probe module)
- **Description:** Detect WebCodecs `VideoDecoder`/`VideoEncoder` support
  (hardware flags where available), measure real-time factor on a short
  probe, and decide per file whether conversion is feasible; expose the
  verdict to the mode selection and the UI.

### CH4-02 · H.264 converter

- **Complexity / executor:** XL · opus/xhigh
- **Depends on:** CH4-01
- **Touches:** `apps/web/src/lib/cast/hls/video-convert.ts`, worker code
- **Description:** Decode with libmedia (HEVC/VP9/AV1) or WebCodecs, encode
  H.264 at a bitrate under the data-channel ceiling (about 15 Mbit/s), keyframes
  aligned to segments, bounded queues, cancellation on seek; the UI shows a
  "converting on this computer" line while it runs; falls back to "can't play
  on <device>" when the real-time factor is below 1.
- **Acceptance:** a 1080p HEVC fixture plays on the device without stalls on
  the reference machine; battery/CPU notice documented.
- **Tests:** unit tests of the segment alignment and queues; e2e on the
  fixture in headless Chromium where encoders exist (skipped otherwise).

---

## CH5 · Hardening, release and documentation

### CH5-01 · Background, sleep and rejoin behaviour

- **Complexity / executor:** XL · opus/xhigh
- **Depends on:** CH3-01
- **Touches:** `apps/web/src/lib/cast/`, `apps/web/src/lib/player/video-player.svelte`
- **Description:** Screen Wake Lock while casting; behaviour of workers and
  timers in a hidden or throttled tab; resume after a dropped data channel
  without a new LOAD when the media is intact (the machine's existing rejoin
  path); the receiver recovers from `LOAD` during loading; two tabs on the
  same TV; failures in the segmenter end in local playback at the kept
  position.
- **Acceptance:** each case has a test or a device checklist item.

### CH5-02 · Diagnostics and limits

- **Complexity / executor:** M · sonnet/high
- **Depends on:** CH3-01
- **Touches:** `apps/web/src/lib/diagnostics/`, `docs/operations.md`
- **Description:** Counters (mode used, segments served, conversions, seek
  latency, failures by cause) with no names or hashes; the diagnostics menu
  and report; memory and concurrency limits documented.

### CH5-03 · End-to-end tests and CI

- **Complexity / executor:** L · opus/high
- **Depends on:** CH3-01, CH3-02
- **Touches:** `tools/e2e/src/` (new spec, wired into an existing group)
- **Description:** A hermetic e2e with the fake Cast layer and a real
  segmenter: language switch, seek, rate, audio conversion on an AC-3
  fixture, failure and fallback paths, subtitle toggle; CI runtime budget
  stated.

### CH5-04 · Documentation and cleanup

- **Complexity / executor:** M · sonnet/high
- **Depends on:** CH5-01, CH5-02, CH5-03
- **Touches:** `docs/player.md`, `docs/design.md` §6.3, `docs/operations.md`,
  `docs/decisions/cast.md`, `docs/decisions/cast-hls.md`, `AGENTS.md`
- **Description:** Update the Casting sections for the final flow; mark the
  decisions; the receiver screen text; the troubleshooting entries; the
  Chromecast model matrix from the human's checks. Remove the receiver's
  diagnostics line if the human agrees.

### CH5-05 · **(human)** Final device review and release decision

- **Executor:** human
- **Depends on:** CH5-04
- **Description:** The full device checklist on every Chromecast the human
  has (and Android senders if wanted); decision on making HLS the default,
  and on creating a separate staging Cast app (the open point from UX-Q1).

---

## Summary table

| id | title | size | executor | depends on |
|---|---|---|---|---|
| CH0-01 | Static HLS through the receiver's service worker | XL | opus/xhigh | none |
| CH0-02 | Segmenter feasibility with libmedia | XL | opus/xhigh | none |
| CH0-03 | Go / no-go gate | gate | human | CH0-01, CH0-02 |
| CH1-01 | Media index | L | opus/high | CH0-03 |
| CH1-02 | Playlist generator | M | sonnet/high | CH1-01 |
| CH1-03 | fMP4 segment writer (copy mode) | XL | opus/xhigh | CH1-01 |
| CH2-01 | Receiver on CAF's player | XL | opus/xhigh | CH1-02, CH1-03 |
| CH2-02 | Protocol v3 and sender bridge | XL | opus/xhigh | CH1-03 |
| CH2-03 | Adapter: CAF requests and status | XL | opus/xhigh | CH2-01, CH2-02 |
| CH2-04 | Mode selection in the page | M | sonnet/high | CH2-03 |
| CH2-05 | Device check of the first flow | gate | human | CH2-04 |
| CH3-01 | Audio to AAC | XL | opus/xhigh | CH2-05 |
| CH3-02 | Subtitles as WebVTT renditions | M | sonnet/high | CH2-05 |
| CH4-01 | Capability and cost probe | L | opus/high | CH2-05 |
| CH4-02 | H.264 converter | XL | opus/xhigh | CH4-01 |
| CH5-01 | Background, sleep and rejoin | XL | opus/xhigh | CH3-01 |
| CH5-02 | Diagnostics and limits | M | sonnet/high | CH3-01 |
| CH5-03 | End-to-end tests and CI | L | opus/high | CH3-01, CH3-02 |
| CH5-04 | Documentation and cleanup | M | sonnet/high | CH5-01…03 |
| CH5-05 | Final device review and release | gate | human | CH5-04 |

Waves (tasks with disjoint `touches` run in parallel): CH0: [01, 02] → [03];
CH1: [01] → [02, 03]; CH2: [01, 02] → [03] → [04] → [05]; CH3: [01, 02];
CH4: [01] → [02] (optional); CH5: [01, 02, 03] → [04] → [05].
