# Decision record: Chromecast path (U4-01, UX-Q1)

Status: **proposed, provisional**. The spike was done on 2026-12-15 (task
U4-01). Nothing in it ran on a Cast device. The human chooses A or B at
the U4-02 gate, after running § Checklist on a Chromecast and applying
§ Decision rule. Pages and tools: `tools/spike/cast/` (throw-away, not
shipped). The run behind every "verified here" below is
`tools/spike/cast/results/check.json`.

## Recommendation (provisional, from Chromium's source)

**A: the Remote Playback API (`video.remote`) on the native `<video>`, on
Chrome desktop only**, provided the device checks in § Decision rule pass.

This rests on reading Chromium's source, not on a run: headless Chromium
has no remoting backend, and nothing about A has run on a device yet
(§ A › Verified here).

If the source reading holds on a device, A:

- needs no App ID, no registration, no receiver to host and no new
  protocol;
- keeps the bytes flowing through the streaming service worker, so reads
  still steer the recovery;
- needs much less code than B. This is an estimate: neither path was
  built in apps/web.

A has hard limits, all of them from Chromium's design (§ A):

- No Android or iOS. The cast icon must be hidden there.
- Only files the native player takes: MP4/WebM, and H.264/AAC MKV if U4
  routes those to the native player.
- No libmedia formats, such as MKV with AC-3, AVI, or HEVC without local
  decode.
- Probably no subtitles on the TV (A8).
- No device name in the API, so the frame can't say "Playing on
  <device>" (design §6.3).

B is the other way. It:

- covers Chrome desktop and Android, from the SDK docs;
- costs a $5 registration, an App ID and a hosted receiver page;
- needs a second player on the TV and a byte protocol over WebRTC.

The SDK exposes the device's name, and a receiver could render subtitles,
which would meet design §6.3. Neither is built or checked in the spike.

Three of B's risks only a device can retire:

- WebRTC between the Cast device and the LAN (B3)
- a service worker on the receiver (B5)
- data-channel throughput on the device's CPU (B6)

In a browser, with two tabs and no Cast device, the spike's B played 4 of
its 6 loopback cases. The 2 failures are the same ffmpeg WebM through MSE,
with and without shifted timestamps; that file plays through the
receiver's service worker (§ B › Verified here).

### Decision rule

This is the one rule; the rest of the document refers to it. Run the A
checks first. The B checks (and the $5 registration) are needed only in
the rows that ask for them.

Terms used in the table:

- **A passes**: on Chrome desktop, A1 passes, A4 passes for H.264 at least,
  and A3 passes, or its failure goes away when casting only while playing.
  A3 failing with no workaround (the session drops even while playing)
  means A fails.
- **B passes**: B3 and B6 pass, and either B5 passes or a remuxer plan is
  accepted (§ B › Verified here). When Android is required, B8 must pass
  too.
- **Android required**: the human wants casting from Android phones in
  this round. Neither path casts from iOS, so "desktop-only is not
  acceptable" means the same thing.

| Android required | A passes | B passes | choice |
|---|---|---|---|
| no | yes | (not run) | **A** |
| no | no | yes | **B** |
| no | no | no | **neither** this round |
| yes | yes or no | yes | **B** |
| yes | yes | no | **neither** meets the requirement. The human either drops it (then **A**, row 1) or defers Cast |
| yes | no | no | **neither** this round |

### At a glance

| | A · Remote Playback API | B · Web Sender SDK + custom receiver over WebRTC |
|---|---|---|
| Chrome desktop (Win/Mac/Linux) | expected **yes** (source): native-player files, codecs the device decodes (A1–A6) | expected **yes** (docs, loopback) (B1–B9) |
| Chrome Android | **no** (source): the device fetches the URL itself, and our `/stream/…` URL exists only inside the browser | expected **yes** (docs), if the tab stays alive (B8) |
| iOS (Safari, Chrome) | **no** (AirPlay only) | **no** (no Web Sender on iOS, docs) |
| ChromeOS | expected **no** (source: the backend is not on by default there) | expected yes (docs; untested) |
| libmedia files (MKV + AC-3, AVI, HEVC without local decode…) | **no** (canvas, no media element) | MP4/WebM directly; the rest only with a remuxer (not in the spike) |
| Subtitles on the TV | probably **no** (remoting sends audio and video only; A8) | not in the spike. A receiver could render WebVTT `<track>`s: TO VERIFY |
| "Playing on <device>" | **no** device name in the API | `CastSession.getCastDevice().friendlyName` in the SDK docs. Not used or checked in the spike: TO VERIFY |
| Throughput needed on the LAN | the video's own bitrate (Cast Streaming) | the reads. Loopback 95–430 Mbit/s; device TO VERIFY (B6) |
| Seek | Chrome's own pipeline through the worker (A6) | loopback 7–59 ms to `seeked`, 107–159 ms to playing; device TO VERIFY (B7) |
| Cost | none | $5 once, App ID, test-device registration, publishing, receiver on HTTPS (§ Cost; docs) |
| Code in apps/web (estimate) | small: a button, `watchAvailability`, state, hiding rules | large: SDK, session UI, signalling, byte protocol, receiver app and player, remote control, failures |
| Testable in CI | unit only (fake `remote`) | loopback, as `check.ts` does; never the device |

## Question

UX-Q1 (`implementation-plan.json`) offers two paths.

- **(A)** The Remote Playback API on the page's own `<video>`: the least
  code. But our media is served by a service worker or built with MSE, and
  a Cast device fetches URLs itself, so A may not work at all.
- **(B)** The Cast Web Sender SDK plus our own Web Receiver (App ID
  registered by the human), with the bytes sent from the page over a LAN
  WebRTC data channel: works in principle, more code, MP4/WebM only.

Design rules that hold either way (docs/design.md §6.3):

- the icon appears only when a device is available (every file is tried,
  see the 2026-12-16 decision in section 3; a file the TV rejects loses
  the icon for that file);
- it never shows as a dead button;
- on failure, one status line, and local playback goes on from the same
  position.

## How the evidence was gathered

Each finding below is marked as one of:

- **verified here**: run by `node tools/spike/cast/check.ts` on
  2026-12-15, in headless Chromium 159.0.8154.58 on Linux, with no Cast
  device. That run is saved as `tools/spike/cast/results/check.json`; the
  key is named next to each finding.
- **from source**: read in Chromium's source (HEAD,
  chromium.googlesource.com, 2026-12-15), or in the SDK script itself.
- **from docs**: Google's Cast documentation, or third-party reports.
  Nothing was registered and no device was used.
- **TO VERIFY ON DEVICE**: § Checklist.

Tools (all under `tools/spike/cast/`, not shipped):

| file | what |
|---|---|
| `server.ts` | serves `public/` (only .html/.js/.css) with the site's own `_headers` `/*` block (COOP same-origin, COEP require-corp, CORP same-origin…), or none with `?isolation=off`. Also serves test media at `/media/` (only .mp4/.m4v/.webm/.mkv) with Range, CORS and CORP cross-origin (a URL a device could fetch). Listens on 127.0.0.1; `--lan` opts in to every interface. `--cert/--key` for HTTPS, `--make-media`. The log has no client address and no media file name |
| `media.ts` | the codec matrix as ffmpeg-made 120 s 720p clips (in the OS temp dir): H.264/AAC MP4 (moov first, moov at the end, fragmented), VP9/Opus WebM, HEVC/AAC MP4, H.264/AAC MKV |
| `public/remote-playback.html` | **A**: a `<video>` fed through the spike's service worker (as the site's native player), from a server URL, or through MSE (as libmedia's MSE mode). Shows availability, `prompt()`, state, events, seek latency and the bytes read; "Copy results" (kind, extension and size: no file names) |
| `public/sender.html` | **B, sender**: loads `cast_sender.js` in an isolated page. App ID from `?appId=` (remembered in the browser, never in the code). `requestSession`, WebRTC offer on the namespace `urn:x-cast:dev.magnet-stream.spike`. Answers the receiver's reads from a local file. Remote play/pause/seek, throughput test, closes the channel on purpose; "Copy results" |
| `public/receiver.html` | **B, receiver**: CAF receiver (`disableIdleTimeout`, `skipPlayersLoad`, custom namespace), answers the offer and plays through its own service worker (`sw`) or MSE (`mse`). Reports startup, seeks, rebuffers, throughput, errors and the device's codec matrix (`canPlayType`, `isTypeSupported`, CAF `canDisplayType`). `?loopback=1`: no Cast, signalling over a BroadcastChannel |
| `public/sw.js`, `common.js` | the service worker (ranges, bytes asked from the page, like `apps/web/src/lib/stream/sw.ts`), the data-channel byte protocol (a read unanswered after 30 s fails), signalling, logs without file names or addresses |
| `check.ts` | everything here that runs without a device, in headless Chromium with Media Router left on (Playwright turns it off, so Chromium is started directly and driven over CDP). `--out` writes the JSON |
| `results/check.json` | the run of 2026-12-15 (20 KB; candidate types only, no addresses) |

```sh
node tools/spike/cast/check.ts --out tools/spike/cast/results/check.json   # "verified here" (ffmpeg, network to gstatic)
node tools/spike/cast/server.ts --make-media          # the pages on http://localhost:8790/ (this machine only)
node tools/spike/cast/server.ts --make-media --lan    # the same, for a Cast device or a phone on the LAN
npm run typecheck -w tools/spike                      # includes tools/spike/cast (tsc -p cast/tsconfig.json)
```

## Isolation, CSP and the sender SDK (both paths)

- **Our headers** (verified here, `siteHeaders`, `isolation`).
  - `apps/web/public/_headers` sends COOP `same-origin`, COEP
    `require-corp`, CORP `same-origin`, `nosniff` and
    `Referrer-Policy: no-referrer`.
  - The spike's pages get them and are `crossOriginIsolated`; with
    `?isolation=off` they are not.
  - The site sends **no CSP**. None is in `_headers`, and no
    `<meta http-equiv>` is in `apps/web/src` (checked by hand with grep).
- **The SDK scripts carry CORP** (verified here, `sdkHeaders`, fetched
  from Node). These five Cast SDK scripts answer 200 with
  `Cross-Origin-Resource-Policy: cross-origin`:
  - `www.gstatic.com/cv/js/sender/v1/cast_sender.js`
  - `…/cast/sdk/libs/sender/1.0/cast_framework.js`
  - `…/eureka/clank/159/cast_sender.js`
  - `…/eureka/clank/cast_sender.js`
  - `…/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js`
- **The loader** (from source: `cast_sender.js`).
  - On Chrome ≥ 89 it inserts two script tags at once:
    - `cast_framework.js`;
    - the first script of a fallback chain. The chain is
      `eureka/clank/<major>/cast_sender.js`, `<major−1>`, the two Media
      Router extension IDs (`chrome-extension://…`), then
      `eureka/clank/cast_sender.js`. Each next one is tried only if the
      one before failed.
  - Without `window.chrome` and `navigator.presentation` (Firefox, Safari,
    iOS) it calls `__onGCastApiAvailable(false, "No cast extension found")`.
  - It creates a Trusted Types policy `goog#html`.
- **Sender SDK in our isolated page** (verified here, `senderSdk`).
  - Responses arrived as `cast_sender.js`, then
    `eureka/clank/159/cast_sender.js`, then `cast_framework.js`. The last
    two load in parallel, so this is their completion order. The fallback
    chain stopped at its first script.
  - Every response was 200 with CORP cross-origin. No request failed, and
    there was no console error.
  - `__onGCastApiAvailable(true)` fired after 1019 ms on a cold cache, and
    after 37 ms in the next page, cached.
  - `CastContext` reports `NO_DEVICES_AVAILABLE`.
  - The page without isolation behaves the same.
  - Conclusion: **no non-isolated helper page or popup is needed to load
    the SDK.** A real session was not verified (B1, B2).
- **Receiver SDK in an isolated page** (verified here,
  `receiverOffDevice`). CAF loads and `cast.framework.CastReceiverContext`
  exists. Off a device it fails only at its platform socket
  `ws://localhost:8008/v2/ipc`, as expected. COEP does not apply to
  WebSockets.
- **If the site adds a CSP later.** It needs:
  - `script-src https://www.gstatic.com`;
  - with Trusted Types, `trusted-types goog#html`.

  The Presentation API (under the SDK) and WebRTC are not governed by
  `connect-src`.

## A · Remote Playback API

### What Chromium does (from source)

- **Desktop (Win/Mac/Linux): media remoting.**
  - `video.remote.prompt()` opens the Cast picker for a source
    `remote-playback:media-element?source=<url>&video_codec=…&audio_codec=…`.
  - The Cast provider runs it as a tab-mirroring session in *remoting*
    mode (`mirroring_activity.cc`, `GetMirroringType`, flag
    `kMediaRemotingWithoutFullscreen`, on by default on Win/Mac/Linux in
    `media_switches.cc`).
  - Chrome keeps **demuxing locally**: its media pipeline still reads the
    URL, ours through the service worker. It sends the **encoded** frames
    to the device's built-in Cast Streaming receiver
    (`components/mirroring/service/openscreen_session_host.cc`).
  - **The Chromecast never fetches our URL.** This is why A can work with
    a service-worker URL on desktop.
  - Shipped on desktop in Chrome 121 (Chrome 121 beta notes). The
    `RemotePlaybackBackend` runtime feature is stable on Android, Win, Mac
    and Linux and *experimental* elsewhere, ChromeOS included
    (`runtime_enabled_features.json5`).
- **Android: flinging.**
  - The source URL is handed to the **Default Media Receiver**
    (`RemotingMediaSource.java`: `DEFAULT_MEDIA_RECEIVER_APPLICATION_ID`,
    the URL decoded from the source).
  - The device fetches `https://<site>/stream/<ih>/<file>` from the
    network, where nothing answers it: our service worker exists only in
    the phone's browser.
  - **A cannot work on Android with our data path.** The bytes are not at
    any URL a device can reach, and a page cannot open a server socket.
- **Which sources can be cast** (`media/remoting/renderer_controller.cc`,
  `UpdateRemotePlaybackAvailabilityMonitoringState`):
  - The source must be an `http`, `https` or `file` URL, and not
    encrypted. A service-worker URL is `https`, so it qualifies.
  - **MSE and `blob:` sources do not**: libmedia's MSE mode can't be cast.
  - libmedia's decode mode draws on a canvas: there is no media element
    at all.
  - On desktop the device's codec support is filtered through the codec
    parameters of the availability URL. The remoting codecs follow the
    device's capabilities:
    - video: H.264, VP8, VP9, HEVC, AV1;
    - audio: AAC, Opus;
    - MP3, FLAC, AC-3, DTS… only with the device's "baseline set";
    - up to 1080p30 pixel rate, 4K only on 4K devices.
- **Thresholds and timing** (`media/base/remoting_constants.h`,
  `renderer_controller.cc`, `remote_playback.cc`,
  `openscreen_session_host.cc`):
  - **15 s** (`kMinRemotingMediaDurationInSec`): media of 15 s or less is
    never offered (availability monitoring stops).
  - **60 s** (`kMinMediaDurationForSwitchingToRemotingInSec`): below it,
    `GetCompatibility` reports `kDurationBelowThreshold`.
    - The check is skipped when remoting was explicitly requested
      (`is_media_remoting_requested_`). We read that as the Remote
      Playback case, so the 60 s would bind only the automatic switch in
      fullscreen tab mirroring; not verified.
    - `check.ts`'s 40 s clips are above 15 s but below 60 s. If the 60 s
      check does apply to Remote Playback, they may not have shown
      remoting; unverified. Headless Chromium has no remoting backend
      anyway (§ A › Verified here).
    - The device checklist uses 120 s clips, above both thresholds.
  - Remoting starts **only while playing**. The pixel rate must have been
    measured over 5 s of playback.
  - A Remote Playback session that has not switched to remoting **within
    5 s is stopped**. Casting while paused (our start hold) or in the
    first seconds of playback may therefore disconnect at once (A3).
- **Errors `prompt()` can raise** (`remote_playback.cc`):

  | error | message |
  |---|---|
  | `InvalidStateError` | "disableRemotePlayback attribute is present." |
  | `OperationError` | "A prompt is already being shown…" |
  | `InvalidAccessError` | "…requires user gesture." |
  | `NotSupportedError` | "The RemotePlayback API is disabled on this platform." |
  | `NotFoundError` | "No remote playback devices found." |
  | `NotSupportedError` | "The currentSrc is not compatible with remote playback" |
  | `NotAllowedError` | "The prompt was dismissed." (the picker was closed, or the element has no castable source: rejected at once, no picker) |
  | `AbortError` | "Failed to connect to the remote device." |

  After that: events `connecting`, `connect` and `disconnect`. On
  `disconnect` Chrome switches the element back to its local renderer.

### Verified here

All of this is `remotePlayback` and `remotePlaybackForcedFlags` in the
results.

- `video.remote` exists in the isolated page.
- The spike's service worker serves a local file with ranges, and the
  local `<video>` plays it. So does the plain URL, and so does a
  fragmented MP4 through MSE.
- In headless Chromium all three sources got availability `false`, and
  `prompt()` was rejected in 13–16 ms with
  `NotAllowedError: The prompt was dismissed.` The sources were the
  service-worker URL, the plain URL and MSE.
- A second Chromium with `--enable-features=MediaRouter,DialMediaRouteProvider,CastMediaRouteProvider,MediaRemotingWithoutFullscreen`
  gave the same result.
- This is Blink's answer when an element has no availability URL.
  Headless Chromium gives media elements no remoting backend, so **this
  does not tell the sources apart, and says nothing about whether A
  works**. That is for the device (A1–A3).

### Codec matrix (A)

The file must play in the **local** native player and decode on the
device. Our player picks native by local `canPlayType` and the container
(`nativeCandidate`: mp4, m4v, webm). A local decode error hands the file to
libmedia, which can't be cast. All of the A column is from source and
docs; none of it ran on a device.

| file | Chrome desktop | Chrome Android | iOS |
|---|---|---|---|
| H.264/AAC MP4 (moov first or last) | expected yes, every Chromecast (A1, A4) | no (flinging) | no |
| VP9/Opus WebM | expected yes on Ultra / Google TV / Streamer. **Chromecast gen 1–3 have no VP9** (docs): no availability (A4) | no | no |
| HEVC MP4 | yes only where local Chrome decodes HEVC (hardware) **and** the device does (Ultra, Google TV, Streamer); otherwise libmedia, so no (A4) | no | no |
| MKV, H.264/AAC | **no today** (our player sends MKV to libmedia). Chromium 159 does play it natively: verified here, `remotePlayback.codecs` `canPlayType` "probably" and `loopback.serviceWorker-mkv` played. If U4 routes such files to the native player, remoting would carry them: it sends frames, not the container (from source) | no | no |
| MKV/AVI with AC-3, DTS, MPEG-4 ASP…, WMV | no (libmedia) | no | no |
| MSE (libmedia MSE mode) | no (blob source: from source; A2) | no | no |

### Throughput and seek (A)

- **Throughput.** Cast Streaming carries the encoded stream at the
  video's own bitrate over the LAN. Our download from the swarm is
  unchanged, and the service worker still answers Chrome's range reads.
  Not measurable in the page; A5 checks a 20 Mbit/s file. The session's
  stats are in `chrome://media-router-internals`.
- **Seek.** Chrome's pipeline seeks locally through the service worker
  (as today: reads steer the recovery) and tells the receiver to flush.
  Latency TO VERIFY (A6).

### Failure modes (A)

All from source, TO VERIFY ON DEVICE.

- **The icon.** Availability `false` hides it: no device, unsupported
  codec, ≤ 15 s, MSE.
- **Android.** Availability may still read `true` for our `https` URL,
  because Android checks only codecs. Casting then fails on the TV (A9),
  so A needs the icon hidden on Android and iOS by platform. Otherwise it
  is a dead button, against design §6.3.
- **Remoting doesn't start within 5 s.** If the element is paused, the
  session stops: `disconnect` right after `connect` (A3).
- **The device goes away** (TV off, another sender takes it, Wi-Fi
  drops): `disconnect`, and local playback continues from the position
  (A7).
- **The local frame shows Chrome's own remoting interstitial.** The API
  gives no device name, so the design's "Playing on <device>" becomes
  "Playing on your TV" (A8).

## B · Web Sender SDK + custom Web Receiver, bytes over WebRTC

### Design as spiked

1. **Session.** The sender page (cross-origin isolated, as the site)
   loads the SDK and calls `requestSession()` with our App ID.
2. **Signalling.** The device loads our receiver page. Offer, answer and
   ICE candidates travel as JSON on `urn:x-cast:dev.magnet-stream.spike`.
   A custom message is limited to 64 KB (docs), which signalling stays
   well under.
3. **Data channel.** An ordered, reliable data channel `bytes`.
   - The receiver asks `{"t":"read","id","offset","length"}` (≤ 4 MiB).
     A read unanswered after 30 s fails and is cancelled.
   - The sender answers `{"t":"reply","id","length"}`, then
     `[u32 id][≤ 60 KiB]` binary messages.
   - Flow control waits for `bufferedamountlow` above 8 MiB queued.
   - In the site, the sender would answer from `FileStream.read`, so the
     TV's reads would steer the recovery, as the local player's do today.
4. **Receiver playback**, one of:
   - `sw`: a service worker serves `/spike-stream/r/…` with ranges from
     those reads. A plain `<video>` plays MP4, WebM (and MKV if the device
     demuxes it) and seeks by itself.
   - `mse`: sequential appends, for WebM and fragmented MP4 only. A seek
     outside the buffer estimates the byte offset from the average bitrate
     (as `buffering.ts` does) and jumps to the next WebM Cluster or MP4
     `moof`.
5. **Control.** Play, pause and seek go to the receiver over the data
   channel. Stats (once a second), startup, seeks, rebuffers, errors and
   disconnects come back. The receiver shows them on the TV.

Not built: the device name in the UI, subtitles on the receiver, playback
speed, and audio-track choice.

### Verified here (loopback, no Cast device)

`check.ts` ran the sender and receiver pages in two tabs of headless
Chromium 159 (`loopback` in the results).

- The receiver page was cross-origin isolated, with SAB available
  (`loopback.receiverEnvironment`).
- The loopback run did not record the sender page's isolation. It is
  inferred from `senderSdk.isolated`: the same page and server, where
  `crossOriginIsolated` is true.
- Signalling went over a BroadcastChannel, with host candidates only. The
  pair was host/host UDP; headless Chromium does not hide host addresses
  behind mDNS names.
- Clips were 40 s, 640×360, about 2 Mbit/s.
- Each case was a fresh WebRTC connection, then:
  1. play;
  2. a seek to 90 %, past the receiver's 30 s of buffer;
  3. a 64 MiB throughput run, with 4 reads of 4 MiB in flight.

| case | data channel open | startup | seek to 90 %: `seeked` / playing again | throughput |
|---|---|---|---|---|
| `sw`, H.264/AAC MP4 | 20 ms | 8 ms | 7 ms / 107 ms | 95 Mbit/s (paused) |
| `sw`, VP9/Opus WebM | 19 ms | 6 ms | 28 ms / 128 ms | 166 Mbit/s |
| `sw`, H.264/AAC **MKV** | 19 ms | 10 ms | 8 ms / 108 ms | 147 Mbit/s |
| `mse`, fragmented MP4 | 19 ms | 13 ms | 59 ms / 159 ms (jump: estimate, then the next `moof`) | 328 Mbit/s |
| `mse`, VP9/Opus WebM (ffmpeg) | 20 ms | **fails**: `CHUNK_DEMUXER_ERROR_APPEND_FAILED: Got a block with a timecode before the previous block.` | — | 264 Mbit/s (paused) |
| `mse`, the same WebM with timestamps from 0 (`-avoid_negative_ts make_zero`) | 20 ms | **fails**, same error | — | 430 Mbit/s (paused) |

How to read it:

- These figures prove the code paths, not a TV.
- Throughput swings with the desktop's load: 95–430 Mbit/s in this run.
- "Playing again" is measured by polling every 100 ms.

**MSE, file by file** (verified here, `mse`). Each file is appended whole
to a `SourceBuffer` of its type:

| file | result |
|---|---|
| VP9/Opus WebM (ffmpeg 9.1) | `isTypeSupported` true; append fails: "Got a block with a timecode before the previous block." |
| the same, timestamps from 0 | fails, same error |
| its VP9 track alone | appends, 0–40 s |
| its Opus track alone | appends, 0–40 s |
| fragmented H.264/AAC MP4 | appends, 0–40 s |
| regular (non-fragmented) H.264/AAC MP4, moov first | `isTypeSupported` true; append fails: "Detected unfragmented MP4. Media Source Extensions require ISO BMFF moov to contain mvex…" |
| H.264/AAC MKV | `isTypeSupported` false; `addSourceBuffer` throws `NotSupportedError` |

What this means:

- **MSE is stricter than `src=`.** The WebM that fails here plays through
  the receiver's service worker (`loopback.serviceWorker-webm`).
- Our reading of the error: Chromium's MSE WebM parser wants block
  timecodes in order across tracks within a cluster, and ffmpeg's muxing
  of Opus breaks that. The cause inside ffmpeg was not investigated.
- On desktop Chromium, MSE takes neither the regular MP4 nor the
  Matroska file, and most torrents are one of those. A Cast device's MSE
  is TO VERIFY (B4).
- So **B on MSE needs a remuxer**: libmedia's MSE mode demuxes and
  remuxes to fragmented MP4, on the receiver or the sender. **B on a
  receiver service worker needs none**, if the device allows service
  workers (B5).

### What can't be verified here (from docs and reports)

- **Where the Web Sender runs** (docs). Only on Chrome desktop and Chrome
  Android, and it must be served over HTTPS. There is no casting from
  Chrome on iOS.
- **WebRTC inside a Cast receiver.** Third-party receivers do it:
  [go2rtc-chromecast](https://github.com/TinkerNorth/go2rtc-chromecast)
  (WebRTC first, MSE fallback, 8 s watchdog) and Google's archived
  [remote-rtc demo](https://github.com/googlearchive/remote-rtc/tree/master/googlecast).
  No Google document promises it.
  - On a LAN, host candidates suffice, but Chrome hides host addresses
    behind mDNS names (`….local`) unless the page has camera or mic
    permission.
  - The connection works if one side can resolve the other's name, or
    learns a peer-reflexive candidate.
  - Guest Wi-Fi or AP isolation blocks it; the spike's "+ STUN" option
    adds server-reflexive candidates.
  - TO VERIFY (B3).
- **A service worker on the receiver.** It needs a secure context, so an
  HTTPS receiver URL. A Chromecast crashing right after a service-worker
  registration was reported in
  [shaka-player#2205](https://github.com/google/shaka-player/issues/2205),
  with no answer from Google. TO VERIFY (B5). MSE is the documented Cast
  path, since CAF's own players use it.
- **Device codecs** (docs: Cast "Supported media"):

  | device | video |
  |---|---|
  | Chromecast gen 1–3 | H.264 ≤ 4.1/4.2, VP8 |
  | Ultra | + VP9, HEVC |
  | Chromecast with Google TV | H.264 ≤ 5.1, VP9, HEVC |
  | Google TV Streamer | + AV1 |

  - Audio: AAC, MP3, Opus, Vorbis, FLAC, WAV; AC-3/E-AC-3 passthrough.
  - Containers listed: MP4, WebM, MP2T, MP3, OGG, WAV. Matroska is not
    listed.
  - The receiver page reports the real matrix: `canPlayType`,
    `MediaSource.isTypeSupported` and CAF `canDisplayType` for 18 types.
    The report is in "Copy results" (B4).
- **Idle and disconnects** (docs: CAF).
  - Without a CAF media session the receiver closes when idle, unless
    `disableIdleTimeout` is set; the spike sets it.
  - A sender that disappears is noticed after `maxInactivity` (the
    default is kept) as `SENDER_DISCONNECTED`. A production receiver must
    then stop itself.

### Codec matrix (B)

Both receiver modes need a supporting device; the device codecs in the
previous section apply. This table is expectations, TO VERIFY ON DEVICE.

| file | `sw` mode (receiver service worker) | `mse` mode |
|---|---|---|
| H.264/AAC MP4, moov first or last | expected yes, every Chromecast (B4, B5) | only fragmented, or remuxed |
| VP9/Opus WebM | expected yes on VP9 devices | needs remux, as above (ffmpeg's muxing fails in MSE) |
| HEVC MP4 | expected yes on Ultra, Google TV and Streamer | remuxed only |
| MKV H.264/AAC | only if the device's Chromium demuxes Matroska (B4) | remux to fragmented MP4 |
| MKV/AVI with AC-3, DTS, MPEG-4 ASP… | no (codecs), short of transcoding | no |

### Failure modes (B)

From the SDK and CAF docs and the spike's code; TO VERIFY ON DEVICE except
where noted.

- **SDK.**
  - `__onGCastApiAvailable(false, reason)` outside Chrome.
  - `requestSession()` rejects with `chrome.cast.ErrorCode` strings:
    `cancel`, `timeout`, `receiver_unavailable`, `session_error`,
    `invalid_parameter`… (B1).
  - `SESSION_START_FAILED` when the App ID or the device isn't registered
    (B1).
  - `SESSION_ENDED` when the TV is off, another sender takes over, or the
    receiver stops.
  - `SESSION_RESUMED` on a sender reload with `ORIGIN_SCOPED` auto-join
    (B9).
- **WebRTC.**
  - ICE can't connect: the spike times out after 20 s ("data channel not
    open…") (B3).
  - A read unanswered for 30 s fails. The receiver's service-worker
    response then errors instead of stalling.
  - The data channel closes because the sender tab closed or froze, or
    the phone locked (B8, B9). The receiver plays what it has buffered and
    then stalls, so a production receiver must end the session.
- **Receiver.**
  - Service-worker registration fails or crashes (B5).
  - MSE append errors (verified here for ffmpeg's WebM) and
    `QuotaExceededError` (the spike evicts and retries; B4).
  - `SENDER_DISCONNECTED` (B9).

## Cost

From the Cast registration docs (https://developers.google.com/cast/docs/registration,
read 2026-12-15). Nothing was registered or published for the spike, so
none of the B column was verified.

| | A | B |
|---|---|---|
| Google Cast registration | none | **US$5 once**, non-refundable (docs), in the Google Cast SDK Developer Console |
| App ID | none | yes. Not secret. The spike takes it from `?appId=` only. `PUBLIC_CAST_APP_ID` (env) is the name U4-02 gives the future app-side variable; nothing reads it yet |
| Receiver hosting | none | an HTTPS page, e.g. on the site's Cloudflare Pages at `/cast/receiver.html` (free). HTTP and a LAN IP are allowed only for unpublished apps, and never `localhost` (docs). Pages `_headers` would give it COOP/COEP; CAF loads under them (verified here, `receiverOffDevice`) |
| Devices | any Chromecast, no setup | unpublished: only test devices registered by serial number in the console; docs: about 15 min, then reboot the device. For everyone: publish. Docs list a name, a title ≤ 50 chars, a description ≤ 80 chars, a 512×512 icon, a category and countries, and "available to all Cast devices worldwide" |
| Sender tab | must stay open (Chrome demuxes in it) | must stay open (the bytes come from it); on Android, foreground (B8) |
| Code (estimate, unmeasured) | small: button, `watchAvailability`, state, hiding rules, unit tests | sender SDK and session UI, signalling, byte protocol, receiver app with its own player (service worker or libmedia/MSE remux), remote control (play, pause, seek, speed, subtitles), failure handling; e2e in loopback only |

## Checklist (the human, on a real device)

Record each result in § Results with the date, devices and Chrome
versions, then apply § Decision rule.

### Setup

- **S1. Media and pages.** On a desktop on the same LAN as the Chromecast,
  run `node tools/spike/cast/server.ts --make-media --lan`.
  - `--lan` is needed whenever a Cast device or a phone loads the pages.
    Without it the server answers on 127.0.0.1 only.
  - It prints `http://localhost:8790/` and the LAN URLs, and writes six
    120 s clips to the OS temp dir (`magnet-stream-cast-media`).
  - With `--lan` it serves the spike pages and that folder to the whole
    LAN: stop it after the test.
  - Also use one or two real files: a 1080p H.264 MP4 of about
    20 Mbit/s, and an MKV.
  - The desktop opens pages at `http://localhost:8790/…`, which is a
    secure context.
- **S2. For B, register.**
  - Open the Google Cast SDK Developer Console (cast.google.com/publish),
    pay $5, then *Add New Application* → *Custom Receiver*.
  - Receiver URL, either:
    - **(a)** `http://<LAN IP>:8790/receiver.html` (S1 with `--lan`): HTTP
      is allowed while unpublished, but there is no service worker, so
      `mse` mode only; or
    - **(b)** HTTPS. Host `tools/spike/cast/public/` on any static HTTPS
      host, for example a throw-away Cloudflare Pages project (the
      human's call; the spike never deploys), and register
      `https://<host>/receiver.html`.
  - (b) is needed for B5 and for the Android sender (B8): open
    `https://<host>/sender.html` on the phone.
  - Note the App ID.
- **S3. For B, the test device.** Add the Chromecast's serial number under
  *Devices*, wait about 15 min for "Ready for Testing", then unplug and
  replug it.
- **S4. For B, the App ID.** Open `sender.html?appId=<APP ID>` once in
  each sender browser; it is remembered.

### A · `remote-playback.html` (Chrome desktop first)

Open `http://localhost:8790/remote-playback.html`. The page is cross-origin
isolated like the site; check that `crossOriginIsolated` reads `true`.

- [ ] **A1. Service-worker URL, the site's case.**
  - Source 1: pick `h264-aac.mp4`, play it for more than 5 s, then press
    *Cast (remote.prompt())* and pick the Chromecast.
  - Expected: availability `true`, the video plays on the TV, and "bytes
    read by the media element" keeps growing (the bytes come through the
    service worker).
  - Record: availability, the `remote` events, the time from picking to
    the picture, and whether the TV shows video and plays sound.
- [ ] **A2. MSE source.**
  - Source 3: pick `h264-aac-frag.mp4` with type
    `video/mp4; codecs="avc1.64001f, mp4a.40.2"`.
  - Expected: availability `false`, and *Cast* rejects at once with
    `NotAllowedError`. Record what happens.
- [ ] **A3. Cast before playing and right after.**
  - Reload, take source 1 again, and press *Cast* before playing; then
    again within 2 s of pressing play.
  - Expected from source: the session drops within about 5 s while paused.
  - Record: `connect` then `disconnect`? Does it recover once play is
    pressed?
- [ ] **A4. Codec matrix.** Repeat A1 for each file:
  `h264-aac-moov-end.mp4`, `vp9-opus.webm`, `hevc-aac.mp4`,
  `h264-aac.mkv`.
  - Note the device model: VP9 is only on Ultra / Google TV / Streamer,
    HEVC as well.
  - For the MKV, also note whether it plays locally at all.
  - Record availability and whether it plays on the TV, per file.
- [ ] **A5. Throughput.** Cast your ≈ 20 Mbit/s 1080p file through source
  1 for 3 minutes. Record stalls, and look at
  `chrome://media-router-internals` while casting.
- [ ] **A6. Seek.** While casting, press −30 s, +30 s and *Seek to 50 %*.
  Record `seekedMs` and `resumeMs` from the log, and how long the TV
  takes, by eye.
- [ ] **A7. Disconnects.** While casting, try each of the following and
  record the events, and whether local playback resumes at the same
  position:
  - stop from Chrome's Cast menu;
  - switch the TV's input or power off the Chromecast;
  - cast YouTube to it from a phone;
  - switch the desktop to another Wi-Fi.
- [ ] **A8. What the page shows.**
  - What does the local `<video>` show while casting: Chrome's
    interstitial, and does it name the device?
  - Do subtitles reach the TV? Add a `<track>` by hand in DevTools if
    needed.
  - Does `video.playbackRate = 1.5` reach the TV?
- [ ] **A9. Chrome Android.** Open the page on the phone.
  - Source 2 needs the LAN server:
    `http://<LAN IP>:8790/remote-playback.html` (S1 with `--lan`; the API
    needs no secure context).
  - Source 1 needs HTTPS: the S2 (b) host.
  - Expected: source 2 (a URL the device can fetch) plays on the TV, and
    source 1 fails on the TV.
  - Record availability, the errors, and what the TV shows.
- [ ] **A10. iOS** (Safari and Chrome).
  - Expected: availability reports AirPlay devices only, and no
    Chromecast is offered.
  - Record.
- [ ] **A11. The real site.**
  - `npm run stack -w tools/e2e` (or the deployed site), open an MP4,
    play it for more than 5 s.
  - In DevTools run `document.querySelector('video').remote.prompt()`.
    The console counts as a user gesture; if it doesn't, click the page
    first.
  - Record whether it plays on the TV and whether the speed tag and
    progress go on.

### B · `sender.html` + `receiver.html`

Open `http://localhost:8790/sender.html` on the desktop (the App ID is
remembered from S4). The server must run with `--lan` so the device can
reach the receiver page under S2 (a).

- [ ] **B1. SDK and session.**
  - Record "Cast SDK": `isAvailable`, the load time, and whether
    `crossOriginIsolated` is `true`.
  - Press *Cast*, pick the device. Expected: a session state of
    `SESSION_STARTED`, the TV showing "Cast spike receiver: waiting for a
    sender", and a "receiver hello" in the log.
  - Record the `requestSession` time and any error code.
- [ ] **B2. The same SDK without isolation.**
  - `sender.html?isolation=off`: expected to behave the same.
  - Record any difference.
- [ ] **B3. WebRTC on the LAN.**
  - Pick `h264-aac-frag.mp4` in mode `mse` (or `h264-aac.mp4` in mode
    `sw` with an HTTPS receiver), ICE "host candidates only", then
    *Start*.
  - Expected: "data channel open", and the candidate pair in the
    *peer connection* line.
  - Record: success, the connect time, the pair types and whether
    either side used mDNS.
  - If it fails, retry with "+ STUN", and note the router (any guest or
    AP-isolation setting).
- [ ] **B4. Device matrix and playback.**
  - Press *Copy results*. `receiverHello.codecs` holds the device's
    `canPlayType`, `isTypeSupported` and `canDisplayType`.
  - Then play, in `mse` mode, `h264-aac-frag.mp4` and `vp9-opus.webm`. The
    WebM is expected to fail, as on desktop.
  - Record the startup time and errors.
- [ ] **B5. Receiver service worker** (HTTPS receiver, S2 b).
  - Mode `sw` with `h264-aac.mp4`, `h264-aac-moov-end.mp4`,
    `vp9-opus.webm`, `hevc-aac.mp4` and `h264-aac.mkv`.
  - Expected: the service worker registers, and each file the device
    decodes plays.
  - Record per file: plays, startup, errors. Note any receiver crash or
    reload.
- [ ] **B6. Throughput.**
  - Press *Throughput test (64 MiB)* three times: paused, then playing.
  - Record `Mbitps`. It needs to be well above the video's bitrate:
    ≥ 2×, so ≥ 40 Mbit/s for a 20 Mbit/s 1080p file.
  - Then play your ≈ 20 Mbit/s file for 5 minutes and record rebuffers
    (`waiting` / `resumed`).
- [ ] **B7. Seek.** Use −30, +30, 25 %, 50 % and 75 % in both modes and
  record `seekedMs` and `resumeMs`.
- [ ] **B8. Android sender** (`https://<host>/sender.html?appId=…`).
  - Repeat B1, B3 and B6 from the phone.
  - Then lock the phone for 2 minutes, then switch apps for 2 minutes.
  - Record whether the bytes keep flowing (receiver stats) and what
    breaks.
- [ ] **B9. Disconnects.** Try each and record what both screens show,
  and the events:
  - *Close the data channel*;
  - reload the sender tab (does `SESSION_RESUMED` come back?);
  - close the sender tab;
  - *Stop casting*;
  - power off the Chromecast mid-play;
  - cast YouTube to it.
- [ ] **B10. iOS.**
  - `sender.html` in Safari and in Chrome. Expected: "Cast SDK"
    `isAvailable: false`.
  - Record.

## Results (filled in by the human)

| item | device / Chrome | result | notes |
|---|---|---|---|
| A1 | | | |
| A2 | | | |
| A3 | | | |
| A4 | | | |
| A5 | | | |
| A6 | | | |
| A7 | | | |
| A8 | | | |
| A9 | | | |
| A10 | | | |
| A11 | | | |
| B1 | | | |
| B2 | | | |
| B3 | | | |
| B4 | | | |
| B5 | | | |
| B6 | | | |
| B7 | | | |
| B8 | | | |
| B9 | | | |
| B10 | | | |

Then apply § Decision rule.

## Sources

- Chromium source (HEAD, read 2026-12-15):
  - [remote_playback.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/modules/remoteplayback/remote_playback.cc)
  - [renderer_controller.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/media/remoting/renderer_controller.cc)
  - [remoting_constants.h](https://chromium.googlesource.com/chromium/src/+/HEAD/media/base/remoting_constants.h)
  - [media_switches.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/media/base/media_switches.cc) (`kMediaRemotingWithoutFullscreen`)
  - [runtime_enabled_features.json5](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/platform/runtime_enabled_features.json5) (`RemotePlaybackBackend`)
  - [mirroring_activity.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/chrome/browser/media/router/providers/cast/mirroring_activity.cc)
  - [openscreen_session_host.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/components/mirroring/service/openscreen_session_host.cc)
  - [RemotingMediaSource.java](https://chromium.googlesource.com/chromium/src/+/HEAD/components/media_router/browser/android/java/src/org/chromium/components/media_router/caf/remoting/RemotingMediaSource.java)
- Chrome 121 beta (Remote Playback on desktop): https://developer.chrome.com/blog/chrome-121-beta
- Google Cast documentation:
  - registration: https://developers.google.com/cast/docs/registration
  - supported media: https://developers.google.com/cast/docs/media
  - Web Sender: https://developers.google.com/cast/docs/web_sender
  - receiver core features: https://developers.google.com/cast/docs/web_receiver/core_features
  - `CastReceiverOptions`: https://developers.google.com/cast/docs/reference/web_receiver/cast.framework.CastReceiverOptions
- Reports: [shaka-player#2205](https://github.com/google/shaka-player/issues/2205) (service worker on Chromecast), [go2rtc-chromecast](https://github.com/TinkerNorth/go2rtc-chromecast) and [remote-rtc](https://github.com/googlearchive/remote-rtc/tree/master/googlecast) (WebRTC in receivers)

## U4-04 findings

Path B was built in `apps/web/src/lib/cast/` (adapter, protocol, byte
server and client, receiver) and `src/pages/receiver.astro`. What the
device results asked to resolve, with the evidence.

### 1. `h264-aac-moov-end.mp4`: DEMUXER_ERROR_COULD_NOT_OPEN

**Cause (most likely): the spike reused one stream URL for every file.**
The receiver served each new file at `/spike-stream/r/media.<ext>`, so
the moov-first MP4 and the moov-at-end MP4 tested after it in B5 had the
same URL. Chromium's media cache (the `UrlIndex` of its multibuffer data
source) keys on the URL. It keeps a URL's data for minutes after its last
use, whatever `Cache-Control: no-store` says. Without an `ETag` or
`Last-Modified` it treats a new response as the same resource, and it
keeps the old size. The second file is then read as a mix of the first
file's cached blocks and its own fresh ones: an MP4 whose `moov` can't be
found or parsed, hence "open context failed". The WebM and the MKV each
had their own extension, so their own URL, and played. The site's own
service worker never hits this: its URL is `/stream/<info-hash>/<file>`.

Evidence (headless Chromium 159, a service worker answering the spike's
headers from a test server):

| sequence in one page | requests the service worker saw for the second file | duration the second file reported |
|---|---|---|
| 40 s moov-first, then 40 s moov-end, **same URL** | **none**: it played the first file from the cache | 40 s (the first file's) |
| 20 s moov-end, then 40 s moov-end, **same URL** | **none** | **20 s** (the wrong file) |
| the same two, **a new URL** for the second | `bytes=0-`, `bytes=10584064-` (the moov at the end), `bytes=65536-` | 40 s |
| 40 s moov-end alone | the same three | 40 s |

Desktop always had the whole first file cached, so it played the wrong
file without an error. The device evicts cached blocks (less memory). Its
mix of old and new blocks is what fails to open. That last step is
inferred, not reproduced on the device.

The rest of the spike's range handling was checked and is correct:
`bytes=0-` gets a 206 with the full `Content-Range`, suffix and open-ended
ranges work, 416 past the end, `Content-Length`, `Accept-Ranges`, and the
size is known before the first answer. The receiver now uses the site's
own tested range code (`stream/http.ts`, `serve.ts`).

**Fix.**

- Every load gets a URL never used before:
  `/stream/<40 random hex per receiver page>/<load counter>`.
- Two spike behaviours that would also break a moov-at-end file from a
  torrent are gone:
  - a read has no fixed 30 s timeout: a read waiting for the tail's
    pieces waits, and only a silent sender (8 s without a message) or a
    closed channel fails it;
  - the sender no longer answers reads one at a time in order: a read
    waiting for a missing piece no longer holds back the others.

Tests: `byte-transfer.test.ts`, through the site's `serveStream` over a
fake data channel, covers:

- `bytes=0-`, `N-M` across segments, suffix `-N`, `N-` near the end;
- 416 past the end, `HEAD` (nothing asked on the wire);
- two ranges at once, a range dropped mid-read (cancel on the wire, the
  page's read aborted);
- a waiting read that doesn't block another range;
- a reply or frame that doesn't match what was asked.

`adapter.test.ts` checks that a new load gets a new URL and that the fake
`<video>` reads the right head and tail.

A one-off run in a real browser (headless Chromium 159, 2026-12-16, a
scratch script not kept in the repository) used the real pieces: the real
adapter, the real receiver session, real RTCPeerConnections, the site's
`/stream-sw.js` and a real `<video>`; only the Cast SDK was faked. In one
receiver page, three files played one after the other, each at its own
URL, all started at 2 s:

| file | duration reported |
|---|---|
| 40 s moov-first | 40 s |
| 40 s moov-end, same size | 40 s |
| 20 s moov-end | 20 s |

A seek to 15 s plus a pause came back as `paused`, `at: 15000`, with the
pause's `ack`. The built `/receiver/` page also loaded there
cross-origin isolated, controlled by `/stream-sw.js`, with CAF loaded
under COEP and no page error.

**Retest on the device:** item R1 below.

### 2. Throughput (~23 Mbit/s on the device)

About 2.9 MB/s, which the human accepted. The sizes follow from it:

| setting | value | why |
|---|---|---|
| frame payload | 64 KiB (capped by the peer's SCTP `maxMessageSize`) | fewer messages for the device's CPU; the spike's 60 KiB already reached the link's rate |
| sender queue on the channel (`HIGH_WATER`) | 1 MiB, refilled below 256 KiB (`bufferedAmountLowThreshold`) | about 0.35 s of the link: never idle. After a seek, at most about 0.35 s of stale bytes are ahead of the new ones (the spike queued 8 MiB, about 2.8 s) |
| receiver read unit | 256 KiB aligned segments | |
| pipelining | each range keeps its segment plus 2 ahead in flight (768 KiB) | covers the round trips (LAN RTT under 10 ms, about 90 ms per segment at 2.9 MB/s) |
| receiver memory | at most 16 segments (4 MiB) | least recently used first; idle prefetches cancelled |
| sender | at most 32 reads per load; one frame held per read | more reads get `fail` |

Nothing buffers without a bound on either side. A file whose average
bitrate is above about 15 Mbit/s may rebuffer on the TV. This is now in
docs/operations.md › Chromecast.

### 3. Formats (`canCast`, `cast/format.ts`)

**Decision 2026-12-16: try every file; formats outside the tested matrix
may fail on the TV and fall back.** The original rule (U4-04, below) only
offered what had played on the device. The human decided that, by default,
every file type is tried whenever a Chromecast is available: `canCast`
now accepts any file (only an empty or nonsensical size is refused), and
the page no longer reads the file's codecs to decide. What changed:

- `canCast({ ext, size? })` returns `{ cast: true, format }`. `format` is
  only the name the receiver serves the bytes under, so the `<video>` gets
  a Content-Type from the extension: `mp4`, `webm`, `mkv`, `mov`, `avi`,
  `ts`, `ogv`, `mpg`, `wmv`, `flv`, and `other` (served as plain bytes,
  the browser sniffs the container) for any other extension.
  `probeCastCodecs` is gone.
- The sender SDK rules are unchanged: nothing loads without a Cast
  platform, a valid App ID and a device (see "When the sender SDK may
  load").
- A file the TV can't play comes back as the `<video>`'s `error` event, at
  once, so there is no 30 s wait: `MEDIA_ERR_SRC_NOT_SUPPORTED` (4), and a
  `MEDIA_ERR_DECODE` (3) before the first frame, are `unsupported` (the
  codecs the TV lacks usually show up this way); a decode error after
  playback started is `decode` and network errors `network`, both an
  ordinary `load_failed`. A hang ends at the machine's load timeout (30 s).
  `unsupported` returns to local playback at the kept position, shows
  "This video can't play on <device>: playing here" and hides the button
  for that file only (`ctx.rejected`, until another file is opened).
- Known gap: a file whose video the TV plays but whose audio codec it
  lacks (AC-3 is the usual one) may play without sound rather than fail;
  Chromium drops a stream it can't decode. Nothing detects it.
- The list below stays as the formats **known to play on the Chromecast
  with Google TV** (R4's baseline), not as a gate.

Known to play (the original U4-04 list; everything else is untested):

- MP4 (`mp4`, `m4v`) with H.264 and AAC;
- WebM with VP9 and Opus;
- MKV with H.264 and AAC (B5 played it in `sw` mode).

The original rules, kept for reference (no longer enforced):

- One video track and at most one audio track; no audio track is
  allowed.
- HEVC, AV1, VP8, AC-3, E-AC-3, DTS, MP3, Vorbis and unknown codecs were
  refused until tested.
- A device that refuses a file (a Chromecast without VP9) reports
  `loadFailed { reason: "unsupported" }`, and local playback goes on.

### 4. The receiver's service worker

**Decision: no new worker.** The receiver page registers the site's own
`/stream-sw.js` with scope `/`, the one the player uses. There is a
single worker on the origin, so nothing can conflict. It answers only
`/stream/<40 hex>/<n>` and lets everything else through: the page, CAF
from gstatic, `/_astro/`. The receiver serves through `stream/bridge.ts`
like the player. Its "info-hash" segment is a random token, since the
receiver never knows an info-hash.

If the spike was ever hosted on this origin, its `/sw.js` registration
(also scope `/`) is replaced by this registration.

COOP/COEP stay as in `public/_headers`: no rule was changed, only the
comment. The receiver ran cross-origin isolated on the device, and CAF
sends CORP cross-origin. No CSP was added. `check-dist.mjs` now checks
(rules in `scripts/cast-pages.mjs`, tested by `cast-pages.test.mjs`):

- `dist/receiver/index.html` exists;
- it has no static third-party script (absolute or protocol-relative
  `//host` `src`, in any quoting);
- `index.html` doesn't reference gstatic and has no third-party script.

### 5. The receiver page

`/receiver/` is `dist/receiver/index.html`, and Pages serves it with the
trailing slash (`/receiver` → 308). The page is:

- no site chrome;
- a black full-screen `<video>`;
- one status line in large type: "Ready to cast", "Connecting…",
  "Loading…", "Buffering…", "Paused", "This video can't play on this
  device", "Lost the connection to the sender"…;
- the remote's controls (play state, position bar, time), for 3.5 s after
  a key and while paused (§ The TV's remote below);
- a small line at the top right, inside the 5 % overscan margin, shown
  with the controls (after a key, or while paused): `protocol 2 ·
  audioTracks: yes|no`, and `· audio <n>/<count>` once a file with several
  tracks is loaded (which one the TV enabled);
- "Update the page and cast again" when a sender page of another protocol
  version says hello (an old page still open on a phone or laptop).

It never receives a file name, info-hash, magnet or device name, and it
logs nothing. It stops its app:

- 60 s after it starts without a sender;
- 30 s after its data channel is lost with no rejoin;
- on `bye`.

### When the sender SDK may load (the loading rule)

The adapter loads nothing until the host says the current file may be
cast (`setCastable(canCast(file).cast)`, or the `castable` option; every
file but an empty one, see section 3).
U4-05 must call it whenever the file changes. Only then:

1. On a Cast platform (Chromium with the Presentation API, a secure
   context, not iOS) with a valid `PUBLIC_CAST_APP_ID`, the browser is
   asked whether a receiver for the App ID is around
   (`PresentationRequest("cast:<id>").getAvailability()`, no script).
2. Once it says yes (or that it can't tell, `NotSupportedError`), the
   sender SDK script is inserted, once per page (again only after a load
   that failed: at most 3 tries per adapter, 5 s apart or at the next
   report of a device).

The watch is not stopped when the SDK is set up: the button shows while
either it or the SDK's cast state sees a device, and goes 1.5 s after
both stop seeing one (§ Device findings).

`setCastable(false)` stops the device watching. An SDK already loaded
stays (a script can't be unloaded). Tested in `sdk.test.ts`: a file that
may not be cast gets no availability request and no script; the
unsupported browser, no App ID and no device cases load nothing either.

The adapter's own timers sit inside the machine's:

- the picker gives up after 58 s (machine `pickMs` 60 s), so the
  adapter's `sessionFailed` comes first;
- hello plus data channel take at most 20 s (machine `connectMs` 30 s);
- silence is detected after 8 s, plus the 1 s grace (machine `statusMs`
  10 s).

### Protocol and validation (summary; `cast/protocol.ts`)

**Namespace** `urn:x-cast:dev.magnet-stream.cast`, JSON messages, at
most 16 KiB:

- The receiver sets it up as the spike did on the device: the listener is
  added before `start()`. Declaring a STRING namespace after that made
  CAF throw "Invalid messageType for the namespace", found in a headless
  Chromium run of the built page.
- What CAF parsed is serialised again and checked as text.

Messages:

- `hello {v}` (the receiver's adds `audioTracks`, a boolean: its browser
  can pick an audio track): repeated every second while the SDK answers
  `invalid_parameter`. Protocol version 2 (the audio track); a receiver
  of another version fails the connect;
- `offer`, `answer` and `cand` with an attempt number `rtc`;
- `bye`.

**Data channel** (ordered, reliable, `bytes`):

- text (at most 1 KiB): `load` (with `audio`: the track, or null for the
  file's default), `play`, `pause`, `seek`, `rate`, `audio` (with the
  machine's `seq`), `status` (`at` and `duration` in ms, `ack`, `rate`),
  `failed`, `read`, `cancel`, `reply`, `fail`, `ping`, `bye`;
- binary: `[u32 read id][≤ 64 KiB]`.

**Validation.** Both sides drop as a whole any message with:

- unknown fields (also `__proto__`);
- wrong types;
- non-integers;
- out-of-range numbers: ids 1…2³²−1, reads at most 1 MiB, ms at most
  10¹⁰, rate 1…3;
- an audio track that isn't exactly `{index, lang, codec}`: index 0…127,
  `lang` a lowercase language tag (`ita`, `pt-br`, at most 35 characters)
  or null, `codec` a short lowercase name or null (no titles or names);
- a length over the caps.

The receiver also takes signalling only from the sender that said hello
last.

**Shared sessions.** A Cast session can have several sender pages. The
last one to say hello takes over: its offer replaces the first sender's
data channel, and that sender sees its channel close (`receiverGone`).
The receiver sends each answer and ICE candidate to the sender that made
the offer, not to whoever said hello since. Commands are applied only for the current load, and frames are
taken only for reads it asked for, within their announced length.

**Host ICE candidates only**: no STUN or TURN, no third party.

**Liveness.** Each side pings at least every 2 s and gives the other up
after 8 s of silence. With the 1 s grace below, that stays under the
machine's 10 s status timer. A `rejoin` that arrives during the grace,
because the machine's timer fired first, cancels the pending
`receiverGone` and proceeds. A closed channel becomes `receiverGone` after a
1 s grace, so a session the TV ended reads as `sessionEnded`.

### Open risks: what to retest on the Chromecast

Needs: a deploy with `PUBLIC_CAST_APP_ID`, the Cast button (U4-05), and
the device registered for the App ID. On Chrome desktop on the same LAN:

- **R1. moov at the end.** Play `h264-aac-moov-end.mp4`. Then cast
  `h264-aac.mp4` and `h264-aac-moov-end.mp4` one after the other in one
  session (stop, then cast the other file). Expected: both play.
  - If moov-end still fails on a fresh receiver, the cause is something
    else: record the media error text.
  - Also try a real torrent whose moov is at the end and whose tail isn't
    downloaded yet. The TV should show "Loading…" until the tail
    arrives. The machine gives up after its 30 s load timeout.
- **R2. Device availability without the SDK.** The SDK loads only once
  `PresentationRequest("cast:<App ID>").getAvailability()` says a device
  is around. Check that the Cast button appears within a few seconds of
  opening a castable file, with the TV on and off. If it never appears
  while the TV is on, that availability check is the suspect.
  (2026-12-16: it appeared only after a reload when the TV was found
  after the page opened; fixed, § Device findings.)
- **R3. Throughput with the new sizes.** Cast the ~20 Mbit/s 1080p file
  for 5 minutes and record rebuffers. Seek ±30 s and to 50 %, and record
  the time to the picture.
- **R4. Formats.** `vp9-opus.webm`, `h264-aac.mkv` (the known-good list),
  and now the files that are only tried: `hevc-aac.mp4`, an AC-3 MKV, an
  AVI. Record for each whether the TV plays it, fails fast (the line "This
  video can't play on <device>: playing here" within a few seconds, the
  button gone for that file) or hangs until the 30 s timeout, and whether
  a file with an audio codec the TV lacks plays silent.
- **R5. Losses.**
  - Close the sender tab: the TV says "Lost the connection…" and stops
    within about 30 s.
  - Stop from Chrome's Cast menu: local playback resumes at the position,
    with no error line.
  - Power the Chromecast off mid-play: an error line, and local playback
    resumes.
  - Cast YouTube to it: the session ends.
- **R6. Android sender (B8, never tested).** The same from Chrome
  Android, including locking the phone for 2 minutes.
- **R7. Speed.** Set 1.5× locally, then cast: the TV plays at 1.5×, and
  the machine's statuses carry `rate: 1.5`.

## Device findings (2026-12-16, Chromecast HD "Android TV" receiver, Chrome 140)

Casting works end to end on the device. Three problems were reported
after real use; what was found and done:

### 1. The Cast button came only after a reload

**What the device showed.** With the page open before Chrome had found
the TV, `new PresentationRequest(["cast:<App ID>"]).getAvailability()`
resolved `false`, then fired `change` true, false, true, false, true over
the first seconds and settled on true. Chrome's media-router internals
listed the App ID's URL as available. A reload showed the button at once
(Chrome's discovery was done by then: the first answer was already true).

**Root cause.** The adapter (U4-04) used the browser's watch only to
decide when to load the SDK. At the first `true` it loaded the SDK and
then *stopped the watch*, leaving the button to the SDK's cast state
alone (`CAST_STATE_CHANGED`). The SDK was set up in the middle of Chrome's
discovery flapping, for its own presentation URL
(`cast:<id>?clientId=…&autoJoinPolicy=page_scoped…`, a new availability
query for the media router), and its cast state stayed on
NO_DEVICES_AVAILABLE, so no `devices: true` ever reached the machine;
nothing else could bring the button back. On a reload the SDK was set up
after discovery had finished and its first cast state was NOT_CONNECTED.
Two defects made it worse: an SDK load that failed (network, the 15 s
timeout) was never tried again (`sdkAsked` stayed set), and every flap of
the SDK's cast state reached the machine at once (the button would blink
away for a flap). The machine, the controller and the view were not at
fault: `devices` is handled in `unavailable`, and the order of `setFile`
and `devices` doesn't matter (tested both ways).

The evidence is indirect: what the SDK's cast state did on the device was
not captured. The retest checklist below has the console line that
confirms it.

**Fix** (`cast/adapter.ts`, `cast/sdk.ts`):

- The browser's watch runs for as long as the file may be cast, also
  after the SDK is set up. The button shows when the SDK is set up and
  *either* the watch *or* the SDK's cast state sees a device.
- A device seen is reported at once. A loss is reported only after
  `DEVICES_LOSS_MS` (1.5 s) with neither source seeing one: a flap
  doesn't hide the button or touch a session that is starting (the
  machine never ended a session on `devices: false`; it only hides the
  idle button), and a real loss still shows within 1.5 s.
- The watch holds its `PresentationRequest` and `PresentationAvailability`
  for its whole life (an availability object that is collected stops
  reporting), and asks again when the page becomes visible (Chrome reports
  nothing while a page is hidden and doesn't catch up afterwards).
- A failed SDK load is tried again while a device is around: at most 3
  times per adapter, 5 s apart or at the next report of a device; a load
  that completed late is taken as it is.

Tests: `cast/availability.test.ts` replays the device's sequence (false,
then true/false/true/false/true) through the real adapter and the
controller with the SDK stuck on NO_DEVICES_AVAILABLE, with the file set
before the devices come and after, a flap during a connect, the loss
debounce, the SDK retry and the visibility re-ask. (`e2e:cast` step 1
only feeds late, flapping `devices` events from its fake adapter to the
page: it checks the machine and the button, not this adapter fix.)

### 2. The TV played the file's default audio track

**Cause.** The receiver plays the file's own bytes in a plain `<video>`:
the track libmedia plays on the page (the viewer's pick) was never sent.

**Done.** The load carries the track (`audio: {index, lang, codec}`: its
place among the file's audio tracks in container order, its language tag,
its codec; null for the file's default), and a new `audio` command
changes it while casting (`cast/audio.ts`, protocol version 2). The
receiver enables the matching entry of `video.audioTracks` once the
element has its metadata (`receiver/audio.ts`): by place, unless the
language there disagrees; then by language (ISO 639-2 codes, both
bibliographic and terminology forms, mapped to ISO 639-1 for about 30
common languages; an unknown code matches only itself, so `fil` never
matches `fi`); several tracks of that language are decided by the codec
named in the track's label (HTML's AudioTrack has no codec field), then
by the place nearest the one asked.

Protocol versions: the receiver answers a sender's hello of version 1
with a hello of exactly `{t, v: 2}` (what a version-1 sender can parse),
so an old page fails at once instead of waiting for its connect timeout,
and the TV says "Update the page and cast again"; `audioTracks` is sent
only to senders of version 2 or later.
`HTMLMediaElement.audioTracks` is behind Chromium's AudioVideoTracks flag
(experimental web platform features), so the receiver feature-checks it
on the prototype and says so in its hello (`audioTracks: true|false`),
shown on the TV in small type at the top right. When it is false the
sender's audio menu is honest: its items are disabled under one note,
"Audio language is set by the file on the TV" (`castView().audioNote`).

**What the device will most likely get:** `audioTracks: no`. The Cast
runtime on Android TV is a Chromium build without experimental web
platform features, so the note is the likely outcome, and a non-default
track can't play on the TV with this design.

**Follow-up (out of scope): playing a non-default track on the TV needs
the sender to remux.** Options:

- **Sender-side remux of the selected audio** with the libmedia stack the
  page already has: demux the file, keep the video and the chosen audio
  stream (or mark it default), and serve the receiver a fragmented MP4 /
  WebM stream through the same byte channel. Cost: a remux pipeline in
  the page (CPU on the sender, seek and moov handling, a stream whose
  size isn't known up front, so the byte-range model of the channel
  changes); no change on the receiver beyond the format name.
- **HLS or DASH through the CAF media player** (the receiver's
  `PlayerManager` with Shaka): the sender produces a manifest and
  segments, each audio track a rendition the CAF player can switch. Cost:
  a segmenter in the page, a manifest server in the receiver's service
  worker, and giving up the plain `<video>` (`skipPlayersLoad` off, MPL /
  Shaka downloads); in exchange track switching, and CAF's media
  session (next section), come with it.

### 3. The TV's remote did nothing

**Done.** The receiver page takes the remote's keys
(`receiver/remote.ts`, wired in `receiver/main.ts` on `keydown` in the
capture phase): Enter, Space, MediaPlayPause toggle; MediaPlay,
MediaPause; ←/→ and MediaRewind / MediaFastForward step 10 s (a held key
steps at most 4 times a second; the steps add up on a target shown at
once and sought when the key is let go, or 700 ms after the last step,
longer than a keyboard's 500 ms first repeat delay, so a hold makes one
seek; within 0 … duration);
ArrowUp/Down and Back/Escape/Backspace are taken and do nothing (Back
never closes the receiver); keyCode fallbacks 13, 32, 37, 39, 179, 415,
19, 228, 412. The same actions are registered as Media Session handlers
(`play`, `pause`, `seekbackward`, `seekforward`, `seekto`), for remotes
whose buttons arrive that way; an action within 250 ms of a key that did
the same (play/pause, back, forward) is that key's echo and is dropped. A bottom bar (play state icon, position
bar, time in large type) shows for 3.5 s after a key and while paused.
Each local pause, play or seek goes to the `<video>` and is reported to
the sender at once in a status with the receiver's current `ack`, so the
sender's machine follows it and the page's play button, seek bar and time
move (`machine.test.ts`, `receiver/session.test.ts`,
`controller.test.ts`, `e2e:cast` step 2).

**Not known until tried on the device:** whether the Cast runtime on
Android TV hands the remote's keys to the receiver page at all. With
`skipPlayersLoad` and no CAF media session, the remote's media buttons
may go to CAF's own player manager (and do nothing) instead of reaching
the page as keys or Media Session actions. The D-pad usually does reach
the page.

**Option, not built: CAF's media session.** A Cast Web Receiver can let
CAF own the remote, Google Home and the phone's Cast notification:
register the `<video>` with `PlayerManager` (`context.getPlayerManager()
.setMediaElement(video)`), start with a CAF media session (no
`skipPlayersLoad`), answer the sender's custom `load` by building a
`cast.framework.messages.LoadRequestData` whose `contentId` is our
service-worker stream URL, and intercept `PLAY`, `PAUSE`, `SEEK`
(`setMessageInterceptor`) to keep our `ack` and status flow: CAF then
broadcasts media status on `urn:x-cast:com.google.cast.media`, and every
Cast controller (Google Home, the phone's notification, the TV remote
through the runtime) can drive it. Cost: CAF's media pipeline (MPL / Shaka
downloads, its idle timeout), a second status channel to keep consistent
with ours (the machine would have to accept media status from the SDK's
`RemotePlayer` too, or ignore it), and the device name and the media's
metadata exposed to every controller on the LAN (we send none today).
Worth it if the keys above don't reach the page on the device.

### On-device retest (after a deploy)

1. Page first, TV later: open a file with the TV off (or before Chrome has
   found it), then turn the TV on. The Cast button should appear within a
   few seconds without a reload and not blink away. In the console:
   `cast.framework.CastContext.getInstance().getCastState()`; if it says
   `NO_DEVICES_AVAILABLE` while the button shows, that was the root cause
   above.
2. Reload with the TV on: the button at once, as before.
3. Turn the TV off while the button shows: the button goes within about
   2 s (plus Chrome's own discovery delay).
4. Cast a file with several audio tracks after picking a non-default one.
   On the TV, press a key (or pause) and read the top-right line:
   `audioTracks: yes|no`.
   - `no` (expected): the TV plays the default track; on the page the
     audio menu shows "Audio language is set by the file on the TV" with
     its items disabled.
   - `yes`: the TV plays the track picked, `audio <n>/<count>` matches it;
     change the track in the menu while casting: the TV switches.
5. The TV's remote while casting: OK/Enter and the play-pause button
   pause and resume (once per press, never twice); ←/→ seek 10 s (hold:
   faster, one seek at release); Back does not close the receiver. The
   bottom bar and the small top-right line show on each key and while
   paused. On the page the play button, seek bar and time follow
   each change within about a second. If no key does anything, the keys
   don't reach the page (see the CAF media session option).

