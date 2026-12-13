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
recovery the average bitrate (`engine.setBitrate`: window size in bytes,
socket thresholds). A 250 ms `tick` reads the clock.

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
  buffer, a click (or "Keep buffering") takes it back.
- Seek bar / ←→ (10 s): a seek before the first play picks where it
  starts and starts it.
- `data-player` (native | libmedia) and `data-buffered` (holds let go:
  `start:10.1`, `resume:5.0`, `…:end`) for tests and diagnostics.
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
  `tracks`, `webvtt`, `resume`; `stream/http`, `serve`; `torrent/stream`.
- `e2e:libmedia`: MKV through libmedia — start hold ≥ 10 s, a seek past
  what is recovered holds until 5 s, window from the bitrate; its SRT track
  is compressed with zlib (as mkvmerge writes it) and is shown without
  stopping playback; reopened, a
  seek before the first play starts there without going through the start
  of the file.
- `e2e:stream`: MP4 through the worker and the native player — start and
  resume holds, the worker stopped while a seek's range waits (playback
  carries on), 200/206/416/404, download.
