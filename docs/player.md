# Player internals

How a video recovered from a magnet plays in the page: which player is
chosen, how its reads reach the verified pieces and steer the recovery,
when playback starts, waits and resumes, and how failures are handled.
Design context: docs/architecture.md › Playback. Code:
`apps/web/src/lib/player/`, `apps/web/src/lib/stream/`,
`apps/web/src/lib/torrent/stream.ts`, `engine.ts`.

## Data path

```
                        ┌──────────── native (MP4/WebM the browser decodes) ────────────┐
 <video src=/stream/…> ─► service worker (sw.ts, serve.ts) ─► page (bridge.ts) ─┐        │
                                                                                 ▼        │
 libmedia AVPlayer ─► CustomIOLoader ─► ReadCursor (cursor.ts) ──────────► FileStream.read (torrent/stream.ts)
                                                                                 │ missing piece: wait + demand(piece)
                                                                                 ▼
                                                     RecoveryEngine (engine.ts) ─► session worker picker
```

Neither player touches the network. Every byte comes from
`FileStream.read(offset, into)`, which copies verified pieces (OPFS or
memory) and, when the piece at `offset` is missing, waits for it and calls
`demand(piece)`: the engine moves the picker's window there unless the
window already covers it. Reads steer recovery.

| file | role |
|---|---|
| `player/video-player.svelte` | controls, keyboard, seek bar; chooses and creates the player; falls back native → libmedia |
| `player/player.ts` | `VideoPlayer`: libmedia (`@libmedia/avplayer` 1.3.1), loaded lazily |
| `player/native.ts` | `NativePlayer`: a plain `<video>` over the streaming URL |
| `player/cursor.ts` | `ReadCursor`: libmedia's IO position, waiting detection, resume hold hook |
| `player/buffering.ts` | start (10 s) / resume (5 s) thresholds, seconds ↔ bytes at the average bitrate |
| `player/speed.ts` | playback speed: clamp to [1, 3], 0.05 grid, Shift+> / Shift+< steps, display, sessionStorage, effective bitrate |
| `player/health.ts` | the speed tag's state: download rate (EMA) over the rate the video needs at the current speed, colour, hysteresis (below) |
| `player/probe.ts`, `codecs.ts` | codecs from the MP4 `moov` / WebM `Tracks`; native verdict; libmedia wasm URLs |
| `player/tracks.ts`, `webvtt.ts`, `quirks.ts` | track labels, subtitle conversion, AVI fourcc and subtitle encoding fixes |
| `stream/sw.ts`, `serve.ts`, `http.ts` | the service worker: `/stream/<ih>/<file>`, ranges, 200/206/416/404 |
| `stream/bridge.ts` | the page side: answers the worker's open/read requests from `FileStream` |
| `torrent/stream.ts` | `FileStream`: piece reads, waiters, 32 MiB LRU cache, 4 MiB read-ahead from storage |
| `torrent/engine.ts` | `demand`, `seek`, `followPlayback` (position to the worker, ≤ 1/s), `setBitrate` |

## Choosing the player

`video-player.svelte › choose` runs once the page knows whether the
streaming worker controls it (`served` URL):

1. No URL (no worker in control, e.g. after a hard reload) or the
   extension isn't `mp4`/`m4v`/`webm` the browser claims → libmedia.
2. `probeCodecs` reads the index through the same `ByteSource` (waiting
   for its pieces like any read; the picker fetches head and tail first).
   Unreadable or unusual → libmedia (never a wrong native verdict).
3. `nativePlayable`: every codec decodable by `canPlayType`, ≤ 1 video and
   ≤ 1 audio track, no subtitle tracks inside. Otherwise libmedia (it picks
   audio tracks and shows embedded text subtitles).

If the `<video>` then reports `MEDIA_ERR_SRC_NOT_SUPPORTED` or
`MEDIA_ERR_DECODE`, `onUnsupported(reason, atMs)` replaces it with libmedia
over the same bytes, from where it stood (also once playing).

libmedia picks its demuxer by probing the bytes (the extension is only a
hint): FLV, MP4/MOV, MPEG-TS, MPEG-PS, Ogg, Matroska/WebM, AVI, MP3, AAC,
FLAC, WAV, IVF and raw H.264/H.265/H.266. It has **no ASF (WMV) or
RealMedia demuxer**: those files fail at load. Decoders: WebCodecs first
(hardware), else the FFmpeg wasm decoders the site ships
(`scripts/codecs.json`: MPEG-2, H.264, HEVC, MPEG-4 Part 2 / DivX / Xvid,
MS-MPEG4, WMV1-3 video, AC3, E-AC3, DTS, MP3, AAC, Vorbis, Opus, FLAC, PCM,
WMA…); a codec with neither is reported unsupported.

## libmedia player (`VideoPlayer`)

### libmedia patches (build time)

`apps/web/scripts/vite-libmedia.mjs` patches libmedia's chunks as they are
served (dev) or copied (build): each patch is an exact string, and the
build fails if libmedia changed (`matroska-zlib.test.mjs` checks them
against the installed version).

- **Subtitle renderer**: SRT/WebVTT markup (`<i>`, `&amp;`…) becomes ASS
  tags (`subtitle-markup.mjs`).
- **Matroska demuxer, zlib blocks**: libmedia 1.3.1 undoes only header
  stripping (ContentCompAlgo 3) and throws on zlib (algo 0). mkvmerge
  compresses subtitle tracks with zlib by default, so many MKV releases
  have one: the first such block stopped the demuxer with
  `analyze stream failed, ret: -2` (while loading) or
  `demux error, code: -2` (while playing). The patch inflates those
  blocks (`matroska-zlib.mjs`: `DecompressionStream`, zlib then raw
  deflate, at most 16 MiB per block; data that won't inflate goes through
  as is). Both copies of the demuxer (`573`, `630`) are patched.

### Load

`load()` imports libmedia, creates `AVPlayer` (WebCodecs, hardware, worker
threads; WebGPU off on desktop Linux Chromium where it flickers) and calls
`load()` with a `CustomIOLoader` over `ReadCursor`. libmedia reads the
container header (and the index: MKV cues, AVI `idx1`, MP4 `moov` may be at
the end; reading there moves the recovery window there, then back). Once
loaded: duration, streams, tracks, default subtitles (`initialSubtitle`:
default-flagged, else forced, else off); the `loaded` event gives the
recovery the average bitrate, times the playback speed (`engine.setBitrate`:
window size in bytes, socket thresholds; see Playback speed). A 250 ms
`tick` reads the clock.

### IO: `ReadCursor`

- `read(into)` reads at `pos` and advances; 0 bytes → `IOError.END`, a
  rejection → `IOError.ABORT`. AVI headers get their lower-case fourccs
  upper-cased (`quirks.ts`).
- A read pending > 400 ms marks the cursor waiting.
- A read that waited, once its data is in, goes through `hold` (the resume
  hold below) before libmedia gets it.
- A `seek` made while a read is pending wins: the read's end doesn't move
  the position back.

### First play

`play()` (a click: it also unlocks the `AudioContext`):

1. waits for `load`;
2. **start hold**: `waitForBuffer("start")` until ~10 s are verified from
   where playback starts (`byteAt(ms)`: bytes spread evenly over time), or
   to the end of the file. A one-byte read at that byte (`hint`) moves the
   recovery window there; if a seek moves the start meanwhile, the hint
   follows it;
3. if the viewer paused (took the play back) meanwhile, or a later
   `play()` superseded this one, stops here;
4. **pre-play seek**: a remembered position (`resumeAt`, M3-04) or a seek
   made before the first play is handed to libmedia *before* `play()`:
   libmedia (status loaded) seeks the demuxer without decoding and starts
   playback there. Seeks arriving meanwhile queue behind it (`seekTarget`);
5. `libmedia.play()` resolves once the first frames are out (decode mode);
   MSE mode reports the start on the first `time` event;
6. if the clock is still > 5 s before the target (the pre-play seek didn't
   take), it seeks there once.

### Seeks

`seek(ms)` before the first play only moves where it will start. After:
libmedia ignores a seek while one runs ("player is seeking now"), so the
latest target is kept in `seekTarget` and `runSeeks` repeats until it
stops changing (quick skips add up). Seeks also wait for the first
`play()` to be under way. A read held by the resume hold is let go at
once. From `ended`, libmedia's own seek replays from the target.

### Waiting, stalls and the resume hold

libmedia reads ahead of what it shows, so a waiting read doesn't mean the
picture stopped. The clock decides:

- **stalled** = not playing, mid-seek, or the clock hasn't moved forward
  for 750 ms (the first sample after a seek or a play only sets the
  baseline);
- **spinner** (`waiting`) = start hold running, or a read waiting while
  stalled (before the first play: any waiting read);
- **resume hold** (`holdResume`): a read that waited is held until ~5 s are
  verified from its offset, *only if playback is stalled*; while the clock
  still moves on what libmedia had read ahead, the data goes through at
  once (holding it would cause the very stall it guards against);
- `waited` (diagnostics) = how long the picture stood still.

### Ended

libmedia's `ended` event, or the clock within 0.5 s of the duration and
not moving for 2 s.

### Tracks and subtitles

Audio: libmedia's streams; the choice is applied once playback started
(libmedia picks tracks as it starts). Subtitles: embedded text tracks
(SRT, ASS/SSA, WebVTT, mov_text, TTML; image subtitles listed but
disabled) and the torrent's subtitle files (fetched as recovered files
when picked, normalised to UTF-8 / `\n`, `loadExternalSubtitle`). Changes
are serialised (`subtitleQueue`); off stays off across libmedia's renderer
restarts (seek, replay). libmedia needs cross-origin isolation for
subtitles (`subtitlesBlocked`).

## Native player (`NativePlayer`)

- `<video preload=metadata src=/stream/<ih>/<file>>`. Chromium issues range
  requests; the worker asks the page (`bridge.ts`) for each 256 KiB chunk,
  which reads `FileStream`. A range cancelled by a seek closes its port and
  aborts its pending reads.
- **Start hold**: after `loadedmetadata`, a one-byte hint at the start byte,
  then `waitForBuffer("start")`. Paused (taken back) meanwhile → no play.
  Blocked autoplay with sound → plays muted, offers "Turn on sound".
- **Rebuffer**: on `waiting` while playing, unless 5 s are already
  verified from the position, the video is paused until they are, then
  plays on; the spinner stays up until then (a `canplay` during the hold
  doesn't clear it). A pause by the viewer ends the hold.
- **Broken response** (`MEDIA_ERR_NETWORK`): the worker was stopped by the
  browser or replaced by an update, or the page's read failed. The element
  is loaded again and put back where it stood (playing on if it was),
  without a new `loaded` event; at most 5 times in 5 minutes, then the
  error shows. Its clock's reset to 0 meanwhile is ignored (the saved
  position isn't lost).
- **Decode error** → libmedia from the current position (above).
- One audio track only (Chromium offers no choice; files with more go to
  libmedia); subtitle files are converted to WebVTT `<track>`s.

## Playback speed

1× to 3× in steps of 0.05 (UX-04, docs/design.md §6.2). `MediaPlayer.setRate`
clamps and rounds (`speed.ts normalizeRate`); `PlayerState.rate` is the
rate the player reports back (`data-rate` on the frame, for tests).

- **Native**: `playbackRate` and `defaultPlaybackRate` both, with
  `preservesPitch = true` (voices keep their pitch). A reload after a
  broken response (`load()`) resets `playbackRate` to
  `defaultPlaybackRate`, so the rate survives it; seeks don't touch it.
- **libmedia**: `AVPlayer.setPlaybackRate`. libmedia keeps the rate in its
  `playRate` field and hands it to every pipeline it starts (first play,
  seeks, track switches), so it holds across seeks. Decoding, the audio is
  time-stretched (`setPlayTempo`: tempo without a pitch change), the video
  renderer's clock follows, and the software decoder skips frames at high
  rates (high frame rates only); in MSE mode its own `<video>` takes the
  rate, pitch kept by default. libmedia 1.3.1's `setPlaybackRate` clamps
  to [0.5, 2] though all of these take more: `unclampRate` (player.ts)
  makes `playRate` read our rate, so up to 3× reaches every pipeline
  through libmedia's own calls. `libmedia-rate.test.ts` checks this
  against the installed libmedia (an upgrade that changes it fails the
  tests); if the field disappears, the rate stays clamped at 2× and
  `getPlaybackRate` (hence `PlayerState.rate`) says so.
- **Asked for vs in force** (`video-player.svelte`): `wantedRate` is what
  the viewer asked for; it is kept in sessionStorage and applied to every
  player made, the libmedia one replacing a native player that can't
  decode the file included (fallback). `rate` is the rate in force, the
  one the player reports back (`PlayerState.rate`, followed in
  `onChange`): it is what the menu and panel show, what Shift+> / Shift+<
  step from, and what `onRate` tells the page. If libmedia stayed clamped
  at 2×, the page would show 2× and the bitrate would be computed at 2×,
  while 3× stays asked for. A player just made reports 1× for a moment,
  until its rate is applied (no bitrate is sent before `loaded` anyway).
- **Kept** for the browser session: `sessionStorage["mw-playback-rate"]`,
  read once the player mounts. Untrusted: a plain decimal number, clamped
  and rounded; anything else is 1×.
- **Controls**: Settings ⚙ › Speed (a sub-menu on desktop; below 640 px the
  panel replaces the list, with a back row), `components/playback-speed.svelte`:
  slider (arrow keys), − / +, presets 1, 1.25, 1.5, 2, 3.
  - Placement: the menu opens upward from ⚙ (`side="top"`, `align="end"`)
    and the desktop sub-menu to the list's left, both with the frame as
    collision boundary: they stay inside the player frame, in full screen
    too (where nothing else shows).
  - Focus: opening the sub-menu or the mobile panel focuses the slider;
    keys inside the panel (arrows, Home/End, PageUp/Down, Tab) stay in it
    (the menu would move between items, close the sub-menu on ←, or close
    on Tab), and Tab cycles through its controls. − / + reaching an end
    are disabled, so focus moves to the slider first; Back focuses the
    Speed row (the sub-menu's trigger on desktop). Focus never falls to
    the page.
  - Keyboard: Shift+> and Shift+< anywhere on the page (not while typing,
    in a dialog or in a menu) step by 0.25. They also count with AltGr
    (Ctrl+Alt on Windows), which types `>` / `<` on some layouts; the
    other shortcuts take plain keys only.
- **Effective bitrate**: the page (`file-view-step.svelte`) gets the rate
  in force through `onRate` (on mount and on every change) and sends
  `averageBitrate × rate`, capped at the engine's `MAX_BITRATE`, to
  `engine.setBitrate` on `loaded` and on every change: the picker's window
  (30 s of playback) and the socket threshold grow with the rate. Its
  `playbackRate` state is what the speed tag (UX-03) reads. The start /
  resume holds stay in video seconds.
- **Detail line**: "Playback window X · video N Mbit/s" shows the video's
  own bitrate (`averageBitrate`); at a speed other than 1× it adds
  "· needed N Mbit/s at 1.5×" from `sm` up (on mobile the speed tag's
  detail has the needed rate, and the line stays one line). Its
  `data-bitrate` stays the effective bitrate the engine was given (the
  e2e compare it).

## Speed tag

The page says whether the download keeps up with the video with one tag
on the "NN.N % recovered" line (design §5.4, UX-03; `components/speed-tag.svelte`,
state from `player/health.ts`). It replaced the "slower than the video"
alert, its "Keep buffering" button (which paused the player) and the
separate relay-server line: no alert box is left on the page, and the
engine's `belowBitrate` (after `PUBLIC_SLOW_NOTICE_SECONDS`) is no longer
shown.

- **`streamHealth({ rate, bitrate, playbackRate, phase, previous, now })`**
  (pure; the caller passes the last result back): needed = the video's
  average bitrate × the playback speed; ratio = smoothed rate / needed.
  - Smoothing: an EMA of the snapshot rate with a time constant of 5 s
    (`RATE_TAU_MS`), weighted by the time between calls
    (`1 − e^(−Δt/τ)`), bias-corrected (no pull towards 0 at the start).
  - The text shows the smoothed ratio (it refreshes ≤ 1/s anyway).
  - Hysteresis, on the colour only: the ratio the colour is drawn from
    (`held`) moves only when the smoothed one is more than 5 %
    (`HYSTERESIS`, relative) away, and then only to the band's edge; once
    the smoothed ratio has stayed within ±0.5 % (`STEADY`) of where it was
    for 3 s (`SETTLE_MS`), `held` settles on it (`settleRatio`). A ramp
    ends on its true colour; a ratio wavering around a threshold keeps
    the smoothed one moving and leaves the colour alone.
  - Level 0 at ratio ≤ 0.8 (red), 0.5 at 1.0 (yellow), 1 at ≥ 1.5 (green),
    linear in between; the colour interpolates the three oklch stops of
    design §3 (lightness, chroma and hue).
  - States: `measuring` (neutral) while the recovery hasn't started, for
    the first 2 s of rate samples (`WARMUP_MS`), or while the bitrate is
    unknown (the player hasn't read the container); `rate`; `complete`
    (green) once every piece of the file is verified.
- **The tag**: a `Badge` `status` pill (tint and dot from
  `--status-color`), minimum width and `tabular-nums`, text refreshed with
  the progress text (≤ 1/s, at once on a change of state or relay):
  "Measuring…", "2.1 MB/s" plus "· 1.4×" from `sm` up, "Complete". It is
  a button that opens its tooltip (hover or focus; a tap or Enter toggles
  it): the rate, the rate needed (with the speed when ≠ 1×) and the relay
  server while it matters: "…: asking the relay server to join…" (slow
  download or few peers), "Relay joined · 1 peer" / "· N peers" ("·
  waiting for peers" while none came in), "The relay server couldn't
  join". The live region (`role="status"`) is only a visually hidden
  summary of the band (slower than / about as fast as / faster than the
  video, complete): the button and its changing name sit outside it, so
  no number is announced. On mobile the tag sits under the percent,
  centred.
- For tests: `data-testid="speed-tag"`, `data-state`, `data-level` (two
  decimals), `data-ratio`, `data-escalation` (joining | joined |
  unavailable | none); the tooltip is `data-testid="speed-tag-detail"`.

## Streaming service worker

`/stream/<40-hex>/<index>` only, GET/HEAD. The worker asks the requesting
page first, then the other pages, which one has the file open
(`serveFile`); nobody → 404. Responses: `Accept-Ranges`, one range (several
→ whole file), 416 past the end, `no-store`, `nosniff`, CORP same-origin,
`?download=1` → attachment. The body is pulled chunk by chunk
(`highWaterMark: 0`): nothing is read ahead of what the browser takes. A
read pending 30 s checks its page still exists. The page pings the worker
every 20 s while streaming so it isn't stopped as idle; when it is anyway,
the native player reloads (above).

## The UI (`video-player.svelte`)

- Centre button: play (`pressed`), "Play again" at the end (seek to 0).
- Click on the picture: play/pause; while the first play waits for its
  buffer, a click takes it back.
- Seek bar / ←→ (10 s): a seek before the first play picks where it
  starts and starts it.
- Settings ⚙ (speed) and Shift+> / Shift+< (above).
- `data-player` (native | libmedia), `data-buffered` (holds let go:
  `start:10.1`, `resume:5.0`, `…:end`), `data-rate` (the playback rate
  the player reports) and `data-current-ms` (the player's clock in ms,
  read every 250 ms by libmedia: the e2e measures the speed with it) for
  tests and diagnostics.
- Position saved every 5 s and on page hide; reopened, playback resumes
  there unless within 10 s of the start or 30 s / 5 % of the end
  (`resume.ts`).

## Review (2026-12)

Bugs found and fixed:

| # | where | problem | fix |
|---|---|---|---|
| 1 | libmedia resume | A remembered position played from 0 first (the start hold waited at the resume point, then `play()` decoded from the start of the file, waiting for its pieces and pulling the recovery window back), and only then sought | pre-play seek: libmedia starts at the position |
| 2 | seek before the first play | Seek bar / arrows before pressing play left a "Loading…" spinner forever (`pressed` set, play never called); in libmedia the position was dropped | the seek picks where it starts and starts playback |
| 3 | libmedia seek queue | A seek while the pre-play seek or the first `play()` ran hit libmedia mid-seek and was dropped ("player is seeking now"): started at the wrong place | seeks queue behind them (`seekTarget`, `launching`) |
| 4 | start hold, both players | Pause / "Keep buffering" during the start hold didn't stop playback from starting once buffered; a second play doubled `play()` | play intent and call counter |
| 5 | libmedia waiting | The spinner showed (and `waited` was counted) whenever a read-ahead waited, though the picture kept playing | spinner and stalls follow the clock |
| 6 | libmedia resume hold | A read-ahead that waited was held for 5 s although playback was still running from libmedia's buffer: it drained it and caused a stall that wouldn't have happened | hold only when playback is stalled |
| 7 | libmedia start hold | A seek during the start hold changed the byte waited for but nothing told the recovery: the hold could wait for back-fill | the hint follows the start position |
| 8 | libmedia from `ended` | A seek after the end called `play()` first (replay from 0, waiting for the start's pieces), then sought | libmedia's seek replays from the target |
| 9 | native, worker stopped | The service worker stopped (idle, update) mid-response → `MEDIA_ERR_NETWORK` → "This video can't be played here" (reproduced in e2e: stopping the worker during a seek) | reload at the position, bounded |
| 10 | native rebuffer | `canplay` during the rebuffer hold cleared the spinner while the video stayed paused | spinner kept until the hold ends |
| 11 | native decode error once playing | fatal, though libmedia could play it | hands over to libmedia from the position |
| 12 | `ReadCursor` | a read finishing after a seek overwrote the seek's position | seek generation |
| 13 | libmedia Matroska demuxer | A track compressed with zlib (mkvmerge's default for subtitles) stopped playback: `analyze stream failed, ret: -2` (mobile, while loading) / `demux error, code: -2` (desktop, while playing). Reported on a 1080p x265 10-bit MKV series release | build-time patch: zlib blocks inflated |

Known limitations (not changed):

- **Seek while libmedia waits for data.** libmedia's demuxer finishes its
  current read before a seek runs, so a seek made while a read waits for a
  missing piece also waits for that piece (it is in the window, so it
  comes first). The resume hold is let go at once, though.
- **Bytes ↔ time is linear** (`byteAt`): holds and hints assume a constant
  bitrate. For VBR files the 10 s / 5 s are approximate.
- **No ASF/WMV or RealMedia** demuxer in libmedia; image subtitles
  (PGS, VobSub, DVB) aren't shown.
- **libmedia errors after start are fatal** (the error screen; the
  recovery carries on).
- The AVI fourcc fix only sees a `strf` chunk that lies within one read.

## Tests

- Unit (`npm test`): `buffering`, `cursor`, `codecs`, `probe`, `quirks`,
  `tracks`, `webvtt`, `resume`, `speed` (clamp, steps, rounding, keys,
  sessionStorage), `libmedia-rate` (libmedia's rate handling, for
  `unclampRate`), `health` (thresholds, oklch interpolation, hysteresis
  at the yellow and red thresholds and ±4 % around 1.0, ramps to 1.0, 1.5
  and 0.8 that settle on their true colour and text, the EMA against the
  clock, unknown bitrate or rate, the speed scaling the need); `stream/http`, `serve`;
  `torrent/stream`.
- `e2e:libmedia`: MKV through libmedia — start hold ≥ 10 s, a seek past
  what is recovered holds until 5 s, window from the bitrate; its SRT track
  is compressed with zlib (as mkvmerge writes it) and is shown without
  stopping playback; reopened, a
  seek before the first play starts there without going through the start
  of the file. Speed: Shift+> to 3× is kept for the session; once the file
  is complete, the reopened video plays at 3× (`data-current-ms` over 5 s,
  twice, each after a seek back: 2.7–3.3 s a second); in a fresh recovery
  from a slower peer (the window is reported throughout), ⚙ › Speed › 1.5
  then Shift+> to 3×: libmedia's rate and the picker's window follow.
- `e2e:stream`: MP4 through the worker and the native player — start and
  resume holds, the worker stopped while a seek's range waits (playback
  carries on), 200/206/416/404, download; speed in a fresh recovery from a
  slower peer: Shift+> to 1.5×, ⚙ › Speed › 3 (desktop sub-menu), the
  slider's ←, + back to 3× (focus kept), Back (focus on the Speed row), the
  mobile panel with its back row (2×), full screen; the menus stay inside
  the frame; `playbackRate` with the pitch kept, sessionStorage and the
  picker's window follow, and the rate holds through the first play and a
  seek (`-- --speed-screenshots <dir>` saves the panel at 1920×1080,
  375×667 and in full screen). The speed tag: green-ish (level ≥ 0.6,
  ratio ≥ 1.2; the peak is logged) before the file completes (the fake
  peer is about twice the video's bitrate), then "Complete", on line 1 of
  the progress block, to the right of the percent at 1280×720 and under
  it at 375×667.
- `e2e:few` (`few-seeders-session.ts`): with only a NATed seed slower than
  the video, the tag reflects the escalation (`data-escalation` joined;
  "joining" lasts milliseconds on loopback and is only reported), goes red
  (ratio < 0.8, judged only from 15 s after its first rate on), its
  detail reads the rates and "Relay joined · 1 peer", then "Complete".
