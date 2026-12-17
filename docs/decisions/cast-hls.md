# Technical analysis: Cast through Google's media player (HLS/DASH)

Status: **proposal, not scheduled** (written 2026-12-16 after the first
on-device trial of path B, `docs/decisions/cast.md`). Nothing here is built.
The human likes this option but does not want it developed yet; the task
breakdown is in `docs/decisions/cast-hls-tasks.md`.

Facts below are marked **verified** (seen in this repository's code or on the
human's Chromecast), **from docs** (Google's Cast documentation or the
libraries' public behaviour, as known when this was written, not re-read
for this document) or **to verify** (an assumption a spike must settle).
Anything not marked is reasoning.

## 1. Why

Path B as built (cast.md, U4-04) sends the file's **raw bytes** over a WebRTC
data channel to a plain `<video>` on our own receiver page. On the human's
Chromecast HD (Android TV receiver, Chrome 140) that gave:

| goal | with the raw-bytes receiver | why |
|---|---|---|
| choose the audio language | **not possible** (verified: `audioTracks: no`) | a plain `<video>` plays the file's default track; the TV browser hides `HTMLMediaElement.audioTracks` behind a flag |
| play any video | only what the TV decodes **and** its browser can open | no remux, no conversion; the TV gets the file as it is |
| subtitles on the TV | none | the page's subtitles are not sent |
| control from the TV remote / Google Home / phone | partly (keys handled by our own code, to retest) | no Cast media session, so system controls and other senders see no media |

Google's media player on the receiver (Cast Application Framework, CAF)
plays HLS/DASH, exposes **audio and text tracks**, switches them with a
standard request, and owns the **Cast media session** (system overlay,
Google Home, phone notification, other senders). It needs manifests and
segments it can fetch. Ours live in the sender's page, so the page must
**produce** them.

## 2. Target design

```
 page (sender)                                        TV (CAF receiver)
 ┌──────────────────────────────┐   data channel     ┌─────────────────────────────┐
 │ ByteSource (torrent)         │◀══════════════════▶│ receiver page               │
 │  └ index / demux (libmedia)  │  requests: GET url │  service worker /cast/…     │
 │  └ segmenter (worker)        │  replies: bytes    │  CAF player (Shaka/MPL)     │
 │      init + media segments   │                    │   loads /cast/<token>/…m3u8 │
 │      (copy video, audio →    │                    │   tracks, seek, rate        │
 │       AAC if needed)         │  Cast channel      │                             │
 │  Cast machine (existing)     │◀──────────────────▶│  CAF media session          │
 └──────────────────────────────┘  LOAD / EDIT_TRACKS└─────────────────────────────┘
```

1. The page loads the media with a standard Cast `LoadRequest`
   (`MediaInformation`: `contentUrl` of a manifest on the receiver's own
   origin, `contentType` `application/x-mpegurl`, `tracks` for the audio and
   subtitle renditions, `activeTrackIds`).
2. The receiver's CAF player fetches the manifest and segments with
   `fetch`/XHR. A **service worker on the receiver** (already proven on the
   device, B5, **verified**) answers `/cast/<token>/…` by asking the page
   over the existing data channel. The data-channel protocol stays (version
   bump), with the byte-range requests replaced by URL requests.
3. The page answers each request from a **segmenter**: it reads the file
   through the existing `ByteSource` (so the torrent recovery keeps steering
   by what is read, as today), demuxes with libmedia, and writes
   **fragmented MP4 (CMAF)** init and media segments. Video is **copied**
   (no re-encode) when the TV decodes it. Audio is copied, or converted to
   AAC when the TV lacks its codec.
4. **Tracks:** one HLS media playlist per audio track
   (`#EXT-X-MEDIA:TYPE=AUDIO`, with `LANGUAGE`, `NAME`, `DEFAULT`) and
   optionally per subtitle track (WebVTT). CAF shows them as `MediaTrack`s.
   The page switches the language with an `EDIT_TRACKS_INFO` request
   (`activeTrackIds`), which is **from docs** the standard way; the same
   request works from Google Home or another sender.
5. **Control:** play, pause, seek, rate and status are CAF's own messages.
   The existing state machine keeps its states and timeouts; the adapter maps
   the machine's commands to CAF requests and CAF's `MEDIA_STATUS` to the
   machine's `mediaStatus` events. Our `seq`/`ack` handshake is replaced by
   CAF's request ids (the machine already treats `ack` as optional).

The current raw-bytes receiver stays as the **direct mode**. The page picks
per file (§ 6): direct when the TV can play the file as it is and no other
language is wanted, HLS otherwise.

## 3. What the page must produce

### 3.1 Segmenting without transcoding

- **Index first.** HLS needs the segment list (`#EXTINF` per segment) before
  playback: the whole file's keyframe positions. MP4 has them in `moov`
  (possibly at the end of the file, which the recovery already fetches
  first); MKV has `Cues` (often at the end); AVI has `idx1`; MPEG-TS has
  none. A file without a usable index would need a scan of the whole file,
  which is not possible while the torrent is incomplete. **Rule:** such files
  use the direct mode or are refused with a clear line (to decide in the
  spike, § 8).
- **Segments on keyframes** of the video track, about 4 to 6 s each (HLS
  allows variable durations). Audio renditions are separate playlists with
  their own segments aligned to the same timeline.
- **fMP4 init segments** (`ftyp` + `moov` with `mvex`) per rendition, from
  the codec configuration records (avcC, esds, dOps…) that libmedia has
  already parsed. **to verify:** that libmedia's muxer (the
  `@libmedia/avtranscoder` and format packages shipped with the player) can
  write fMP4 per segment on demand, from an arbitrary starting packet, with
  correct `tfdt` timestamps, off the main thread.
- **On demand.** A segment is built when the receiver asks. A seek anywhere
  works as soon as the index is known; the recovery then reads from there.
- **Prefetch.** The player buffers ahead by itself; the page keeps a small
  cache of recent segments (bounded, memory only) for replays after a seek.

### 3.2 Audio

- **Copy** when the TV decodes the codec (AAC, MP3 in fMP4, Opus, AC-3/EAC-3
  on devices that list them: **to verify** with the receiver's capability
  report).
- **Convert to AAC-LC stereo (or 5.1 where the device allows)** otherwise
  (AC-3, E-AC-3, DTS, TrueHD). CPU cost is small. **to verify:** that
  libmedia's WASM build includes an AAC encoder (or that WebCodecs
  `AudioEncoder` with `mp4a.40.2` is available in the sender's browser,
  which is **from docs** common in Chromium). Priming and segment boundaries
  need care (§ 7).
- Several audio tracks become several renditions; only the active one is
  fetched.

### 3.3 Video

- **Copy** H.264 (and HEVC/VP9/AV1 where the device decodes them: the
  receiver's capability report decides). This is the cheap, common case.
- **Convert to H.264** only as an optional last stage, with WebCodecs
  `VideoDecoder`/`VideoEncoder` on the sender (hardware where available).
  Heavy: it must run in real time or faster, for as long as the TV plays;
  see § 7. Without it, a file whose video the TV can't decode is refused
  with the existing "can't play on <device>" line.

### 3.4 Subtitles (bonus)

The page already parses subtitle tracks (`webvtt.ts`, `tracks.ts`). They can
become WebVTT renditions, which CAF shows as text tracks with its own styling
and toggle (also from the system overlay). Not required for the audio goal.

## 4. Receiver changes

- Load CAF's players: `skipPlayersLoad` becomes `false` (today `true`), so the
  receiver loads Google's player libraries from `gstatic.com`. **to verify:**
  that those scripts send `Cross-Origin-Resource-Policy: cross-origin` so the
  page stays cross-origin isolated (the framework script does, **verified**
  in the spike; the player libraries were not checked). If not, the receiver
  page can drop COEP (it needs isolation only for what the service worker
  does, which does not need `SharedArrayBuffer`): the site's `_headers` can
  differ for `/receiver/`.
- Keep our service worker, now scoped to `/cast/`: it forwards requests to
  the sender and streams the replies back. Keep the **unique-URL-per-load**
  rule (it fixed the cache problem found in U4-04).
- A **`LOAD` message interceptor** is mandatory (§ 5): it validates that the
  URL is ours, in the current token, and rewrites nothing else.
- Keep the receiver-side remote-key code only if CAF does not give the
  TV remote the same control (**to verify**; CAF integrates with the system
  media session, so remotes normally work without our code).
- Keep the small diagnostics line (protocol, capabilities). It should report
  `cast.framework.system.DeviceCapabilities` and `canDisplayType` results, so
  the page can choose copy or convert per file.

## 5. Security

CAF changes who can control the TV. Today our own namespace is the only
control surface. With CAF, **any sender connected to the session** (Google
Home, another phone on the LAN that joins the same app) can send `LOAD`,
`SEEK`, `EDIT_TRACKS_INFO`, queue commands, and read `MEDIA_STATUS`.

- **`LOAD` interceptor** (`PlayerManager.setMessageInterceptor(LOAD, …)`):
  accept only a `contentUrl` of the form `/cast/<current token>/master.m3u8`
  on our origin; reject everything else (so a stranger cannot make the
  receiver fetch an arbitrary URL, tracker pixel or LAN host). Strip
  `customData`, `credentials`, `queueData`, `playbackConfig` fields we do not
  use. Cap sizes. **from docs:** interceptors can return `null` to refuse.
- **Session scope:** keep `PAGE_SCOPED` auto-join (today, **verified** in
  U4-04); a second sender joining sees media status. Decide whether other
  senders may control playback at all (probably yes: that is the point), but
  never load.
- **The service worker** answers only `/cast/<token>/…` and only while that
  token is current; the token stays 160 random bits (today's rule).
- **Data-channel requests from the receiver** are validated as today: the
  page serves only URLs it generated, with bounds on every number; the page
  never serves arbitrary file ranges for a URL the segmenter did not issue.
- **Privacy:** `MediaInformation.metadata` (title, images) is shown on every
  controller on the network. Send **no file name or info-hash**; use a
  generic title ("Video") unless the user opts in (a later setting). No
  device name or file name in logs or diagnostics (existing rule).
- **No new third-party script on the site pages.** The receiver page loads
  Google's player libraries only for Cast; the site's CSP/COEP rules stay.

## 6. When to use which path

The receiver reports its capabilities in the hello (device codecs, containers,
audio tracks API). The page chooses per file:

| file / wish | path |
|---|---|
| H.264/AAC MP4, default language | direct (today's path): fewer moving parts, no CPU |
| another audio language wanted | HLS (copy video, selected audio) |
| container the TV browser can't open (AVI, TS, odd MKV) | HLS (copy streams) |
| audio codec the TV lacks (AC-3/DTS) | HLS with audio converted to AAC |
| video codec the TV lacks | HLS with video converted to H.264 if the sender can; else "can't play on <device>" |
| no usable index (file incomplete, no cues) | direct, or refuse with a line |

An alternative is to always use HLS once it is solid, to have one path. That
decision belongs to the end of milestone H2 (§ tasks), after measuring.

## 7. Risks and costs

| risk | detail | mitigation |
|---|---|---|
| **service worker under CAF's fetch** | proven for our own `<video>` (B5); CAF/Shaka makes its requests in the page, which the worker should intercept, but nobody has run it | spike H0 on the device before anything else |
| **HLS/fMP4 and codec support on the device** | the receiver's player, per model: fMP4 HLS, separate audio renditions, HEVC, AC-3 | capability report; spike with static test assets |
| **index cost / unusable index** | no keyframe list for some files while incomplete | direct mode / refusal; fetch the index first (already done for MP4 tails) |
| **seek latency** | each seek needs the data at the new position first (torrent) and a fresh segment | existing recovery steering; segment cache; keep segments short |
| **throughput** | the data channel measured 22 to 24 Mbit/s on the device; remuxed segments add container overhead of about 1 to 2 % | same ceiling as today; the page may refuse files above it |
| **sender CPU and tab state** | remux is light; audio conversion light; video conversion heavy; a hidden or throttled tab slows timers and workers; sleep stops everything | worker-based segmenter; screen Wake Lock while casting; warn on video conversion; fall back to direct/refuse |
| **audio segment boundaries** | AAC priming and 1024-sample frames at segment edges can click or drift | align audio segments to frame multiples; test with long files |
| **timestamps** | MKV/AVI timestamps start at odd values, B-frames reorder; `tfdt`/`baseMediaDecodeTime` must be continuous across renditions | normalise in the segmenter; golden tests |
| **receiver idle timers and CAF quirks** | idle timeout, `maxInactivity`, behaviour on `LOAD` while loading | set explicitly; test on device |
| **our state machine vs CAF's** | two state machines (ours, CAF's `playerState`) must agree after errors and reconnects | the adapter is the only translator; the machine stays authoritative for fallbacks to local playback |
| **protocol and version skew** | an old sender tab against a new receiver | keep the existing protocol version check; the receiver shows "Update the page" |
| **maintenance** | libmedia internals, WASM size, CAF API changes | pin versions; keep the direct path as the fallback |
| **hosting and cost** | none new: same Pages site, same App ID | |

Rough size, to be refined by the spike: segmenter (index, init, fMP4
segments, playlists) is the largest part; the audio conversion and the CAF
receiver/adapter are each medium; video conversion is large and optional.

## 8. Open questions for the spike (milestone H0)

1. Does CAF's fetch go through our service worker on the receiver, with a
   hand-written VOD HLS playlist and fMP4 segments from a static file?
2. Which players and codecs does the human's Chromecast load and decode (HLS
   fMP4 H.264/AAC, separate audio renditions, HEVC, AC-3), from
   `DeviceCapabilities` and from playing test assets?
3. Does `EDIT_TRACKS_INFO` switch the audio rendition without stalling, and
   how long does the switch take?
4. Do the system controls (TV remote, Google Home, phone notification) work
   with our `LOAD`, with no code of ours?
5. Do the player libraries load under the receiver page's COEP, or must the
   receiver page drop isolation?
6. Can libmedia write fMP4 segments on demand from a partial file in a
   worker, and how fast (segments per second at 1080p, 20 Mbit/s)?
7. Is there an AAC encoder available (libmedia WASM or WebCodecs
   `AudioEncoder`)?
8. What happens to files without a usable index: how many of the common
   torrent files are affected?
9. Does `playbackRate` (our 1×–3× speed) work through CAF on the device?

## 9. Alternatives considered

- **Keep the raw-bytes receiver and add a plain remux (MSE).** Fixes
  language and odd containers without CAF. No system controls, no subtitles
  on the TV, and a second receiver pipeline of our own. A good smaller step if
  Google Home control is not needed: its cost is the segmenter (milestone CH1)
  plus an MSE receiver, without the CAF receiver and adapter work (CH2).
- **Shaka Player directly on our receiver page** (no CAF player): tracks and
  adaptive loading without CAF's media session. Less Google-script
  coupling, but no system controls either.
- **Transcode on the VPS.** Rejected: media through the VPS and bandwidth
  and CPU costs against the architecture (no persistent storage, bounded
  in-memory caches only, OQ-22).
- **Remote Playback API.** Already measured and dropped (cast.md, path A).

## 10. Recommendation

Do the spike first (milestone H0, one device session). If the service worker
serves CAF's requests and the device plays fMP4 HLS with separate audio, the
rest is engineering: the segmenter (H1) and the receiver and adapter (H2)
deliver the language choice and any container; audio conversion (H3) adds
AC-3/DTS; subtitles can come with H3; video conversion (H4) stays optional.
If the spike fails on the service worker, the fallback is the MSE variant of
§ 9 (the same segmenter, our own receiver pipeline).
