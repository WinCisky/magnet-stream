# Player internals

How a video recovered from a magnet plays in the page: which player is
chosen, how its reads reach the verified pieces and steer the recovery,
when playback starts, waits and resumes, and how failures are handled.
Design context: docs/architecture.md › Playback. Code:
`apps/web/src/lib/player/`, `apps/web/src/lib/stream/`,
`apps/web/src/lib/torrent/stream.ts`, `engine.ts`, and for casting
`apps/web/src/lib/cast/` (below, Casting).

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
| `player/volume.ts` | volume: clamp to [0, 1], 0.05 grid, kept in localStorage |
| `player/wake-lock.ts` | keeps the screen awake while the video plays on the page (Screen Wake Lock) |
| `player/health.ts` | the speed tag's state: download rate (EMA) over the rate the video needs at the current speed, colour, hysteresis (below) |
| `player/probe.ts`, `codecs.ts` | codecs from the MP4 `moov` / WebM `Tracks`; native verdict; libmedia wasm URLs |
| `player/tracks.ts`, `webvtt.ts`, `quirks.ts` | track labels, subtitle conversion, subtitle encoding and timing fixes |
| `player/image-subtitles.ts` | PGS, VobSub and DVB subtitles: FFmpeg's decoders, the pictures' place over the video, when each shows |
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
   audio tracks and shows the subtitles inside).

If the `<video>` then reports `MEDIA_ERR_SRC_NOT_SUPPORTED` or
`MEDIA_ERR_DECODE`, `onUnsupported(reason, atMs)` replaces it with libmedia
over the same bytes, from where it stood (also once playing).

libmedia picks its demuxer by probing the bytes (the extension is only a
hint): FLV, MP4/MOV, MPEG-TS, MPEG-PS, Matroska/WebM, AVI, MP3, AAC, FLAC,
WAV and raw H.264/H.265/H.266. ASF (WMV), RealMedia (RM, RMVB), MXF, Ogg
(OGV, OGM) and anything it doesn't recognise go to **FFmpeg's demuxers**,
built here (below, FFmpeg's demuxers). Decoders:
WebCodecs first (hardware), else the FFmpeg wasm decoders the site ships
(`scripts/codecs.json`: MPEG-1/2, H.264, HEVC, MPEG-4 Part 2 / DivX / Xvid,
MS-MPEG4, WMV1-3 and VC-1, RealVideo, Theora, DV, MJPEG, AC3, E-AC3, DTS,
MP1-3, AAC, Vorbis, Opus, FLAC, PCM, WMA…), and the ones libmedia doesn't
publish, built here (`apps/web/codecs/README.md`): TrueHD and MLP, ALAC,
WavPack, TTA, ATRAC3, Sorenson H.263 (FLV1), VP6, FFV1, ProRes, Cinepak. FFV1
(380 Mbit/s) and ProRes HQ (185 Mbit/s) keep up at 1080p24 on a laptop.

**A track with no decoder** (Sorenson Video, QDM2, DNxHD, Indeo…):
the other one plays, and a notice in the frame, shown with the controls,
names it: "This file's audio (QDM2) can't be played here."
(`undecodable` in the player's state, `errors.ts`). If a file has several
audio tracks, playback starts with one that can be decoded and the others are
disabled in the audio menu. With nothing to decode at all, the file fails as
unsupported.

## libmedia player (`VideoPlayer`)

### libmedia patches (build time)

`apps/web/scripts/vite-libmedia.mjs` patches libmedia's chunks as they are
served (dev) or copied (build): each patch matches exact code, and the
build fails if libmedia changed (`vite-libmedia.test.mjs` and
`matroska-zlib.test.mjs` check them against the installed version). What a
patch injects is plain functions, unit-tested on their own, that can't
refer to anything outside themselves.

- **Subtitle renderer**: SRT/WebVTT markup (`<i>`, `&amp;`…) becomes ASS
  tags (`subtitle-markup.mjs`). Its clock no longer stops once the file is
  read, which left the last subtitle up to the end. After a seek it forgets
  what it held right after the demuxer's seek, not at the end of it: the lines
  read in between were lost. Turned off, it only hides: subtitles turned on
  later show at once. Image tracks go to `image-subtitles.ts` (below).
- **Matroska demuxer, zlib blocks**: libmedia 1.3.1 undoes only header
  stripping (ContentCompAlgo 3) and throws on zlib (algo 0). mkvmerge
  compresses subtitle tracks with zlib by default, so many MKV releases
  have one: the first such block stopped the demuxer with
  `analyze stream failed, ret: -2` (while loading) or
  `demux error, code: -2` (while playing). The patch inflates those
  blocks (`matroska-zlib.mjs`: `DecompressionStream`, zlib then raw
  deflate, at most 16 MiB per block; data that won't inflate goes through
  as is). A track that names no method means zlib, its default: libmedia
  read it as not compressed.
- **AVI audio in whole frames** (`avi-demuxer.mjs`: `audioFrameSplitter`,
  `readAviPacket`): VirtualDub and AVI-Mux GUI store constant-bitrate audio
  in chunks of a fixed size, so frames straddle chunks. libmedia gave each
  chunk to the decoder as if it were a frame: scrambled AC3, silent MP3
  (most XviD DVD rips). Chunks of AC3, MPEG audio and DTS are cut into
  frames, each with the time of its first byte. A chunk that is one whole
  frame goes through as is, and so does a track where no frame is found in
  its first 64 KiB.
- **AVI seek** (`seekAvi`): after a seek each track starts at its own
  index entry and what the file stores before it is dropped. libmedia gave
  those packets the target's time, so files that store the audio ahead
  (VirtualDub: 500 ms) lost sync by that much after every seek; and it
  compared the index of audio with a sample size, in bytes, with times.
- **Codec names** (`codec-tags.mjs` and tables): FourCCs in any case
  (`div3`, `xvid`); WMV3, WVC1 and RV30 FourCCs; MP2 and MPEG-1 in MKV and
  AVI go to the decoders that play them (mp3, mpeg2video); the format of
  WAVEFORMATEXTENSIBLE audio (5.1 AVI) is read from its GUID; PCM in MKV
  follows its bit depth; DTS, H.263 and MJPEG in MP4/MOV/3GP; RealVideo in
  MKV skips the RealMedia header.
- **MPEG audio and DTS filters** (TS, PS): the DTS filter threw when a
  frame header was cut (DVD streams), and looked for a wrong sync word; the
  MPEG audio one timed frames by their bytes instead of their samples, read
  the first frame's header for all of them, and took any sync bits for a
  header (a seek in an MPG with MP2 could end playback).

The rest is in `demuxer-fixes.mjs`:

- **Matroska** (`completeTrack`, `readWaveFormat`, `completePacket`): the
  headers its ALAC, TTA, WavPack and ProRes tracks leave out and FFmpeg's
  decoders need; the codec of `A_MS/ACM` tracks (WMA).
- **MOV** (`movPcmFormat`, `readMovSoundBox`, `indexPcmChunk`): PCM in all its
  names and byte orders, ALAC, and the sample entries of ProRes, MJPEG, DV,
  Cinepak… libmedia made one index entry per PCM *sample* (millions for a
  film): packets of 1024 samples now. Box lists that end with four zero bytes
  open; files without a list of key frames can be sought.
- **MPEG-TS** (`tsStreamType`, `isBluRay`, `isAc3Core`, `splitTrueHd`,
  `vc1Headers`): Blu-ray's own stream types (PCM, DTS-HD, TrueHD, E-AC3, VC-1),
  DVB's AC3, E-AC3 and DTS descriptors. A Blu-ray TrueHD track has an AC3
  copy inside, which is dropped; its packets are cut into units with a time
  each, or sound was up to 0.4 s off after a seek.
- **MPEG-TS subtitles** (`tsTrack`, `tsSubtitlePids`): PGS and DVB tracks, with
  their languages. They exist from the start: a track was only known from its
  first packet, minutes in for a film.
- **H.264 key frames** (`hasRecoveryPoint`): broadcasts mark them with a
  message that libmedia looked for only in first place among the others. With
  none found, a seek never ended.
- **Stream analysis**: the bit rate a WMA track declares stays. libmedia put the
  one it measures in its place, and WMA's tables depend on it: noise.
- **MPEG-PS** (`readSoundHeader`, `pictureTimes`): DVD PCM. A DVD gives a time
  every few pictures; libmedia spread the others evenly in the order they are
  stored, so B-pictures came late and a third of the frames were dropped: each
  one's own place in its group says when it is shown. A seek forgets what was
  half read where it looked before.

### FFmpeg's demuxers

`apps/web/codecs/demux.c` is a small interface (open, streams, read, seek)
over FFmpeg's ASF, RealMedia, MXF and Ogg demuxers, 1.3 MB of wasm
(`/libmedia/demux/demux.wasm`), fetched only when a file needs it.
`scripts/ffmpeg-format.mjs` makes it one of libmedia's demuxers:

- **Where it comes in**: `vite-libmedia.mjs` has libmedia's format probe answer
  "IVF" for those containers (`isFfmpegFormat`) and for a format it doesn't
  know, and puts `ffmpegFormat` in the place of its IVF demuxer, which no
  torrent needs. The module comes through `getWasm`, asked for by a made-up
  codec id (`DEMUXER`).
- **Reads**: FFmpeg reads synchronously, pieces arrive later. The module is
  built with Binaryen's Asyncify: `read_at` suspends the whole call until
  libmedia's reader has the bytes, then resumes it (`openDemuxer`). It needs no
  thread and no shared memory.
- **Opening**: the first packets (at most 200) say when the file starts, which
  becomes 0, and which streams it really has: of the pictures a RealMedia or
  ASF file may hold for several connection speeds, only the best is kept. A
  duration the file doesn't give is read from its last packets. A file with
  DRM is turned down ("This browser can't play its format.").
- **Seeking**: FFmpeg goes to the index entry before the moment; if no key frame
  before it follows, 5, 10, 20… s further back. Pictures that come after the
  key frame but are shown before it are dropped: they need the ones before the
  seek, and libmedia ends playback at a decoder's error there. A seek to the
  start opens the file again.
- **Times in decoding order**: ASF and OGM have one time per packet, and some MXF
  repeat it as the time of display (the first picture tells:
  `repeatsDecodeTimes`). libmedia's `NO_PTS` flag hands them to the pictures as
  they come out; otherwise B-frames came late, and up to a third of the
  pictures were dropped. FFmpeg guesses the missing times of an OGM, wrongly
  after two B-frames in a row, so `demux.c` turns its parser off there.

### Image subtitles

PGS (Blu-ray), VobSub (DVD) and DVB subtitles are pictures.
`apps/web/codecs/subtitle.c` is an interface over FFmpeg's three decoders
(`/libmedia/subtitle/subtitle.wasm`, 431 KB, on the page's thread: a packet
takes milliseconds, damaged or not), fetched when such a track is first shown.

- **Where it comes in**: libmedia's subtitle renderer asks
  `container.imageSubtitles(codecId, extradata)`, which `player.ts` sets, and
  hands it the track's packets; it draws every 50 ms, as text does.
- **Place** (`screenOf`, `placement`): a picture has its place on a screen of its
  own (1920×1080, 720×576…), as wide as the video and centred on it. DVD and DVB
  pixels aren't square: their screen is 4:3 or 16:9, whichever is nearer the
  video. On a cropped film subtitles made for the whole screen fall in the
  black bar, or are moved up to the player's edge when there is none. It is CSS
  (container units), so a resize costs nothing.
- **The layer** has libmedia's class (`.ASS-box`): the control bar lifts it and the
  cast hides it as it does text.
- **After a seek** libmedia sends the packets since the key frame: they are
  decoded without showing what is already over.
- **An error** turns the subtitles off and is said in the menu
  (`subtitleError`).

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
  rejection → `IOError.ABORT`.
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

**`play()` waits for seeks.** libmedia 1.3.1's `play()` takes a player
that is loaded (never played) or paused; in any other status (seeking,
or a first play still getting its frames out) it throws "player status
is not loaded, please call load method first", which was the error
screen. So once libmedia played, `play()` waits for the first play
(`launching`) and for the seek under way with the seeks queued behind it
(`seeking`) before it calls libmedia; then it checks again that it is
still wanted. A seek and a play made at once (the page taking playback
back from a cast, or Play pressed while a seek waits for its data) run
in that order. `pause()` and `seek()` take any status (a pause during a
seek leaves libmedia paused when the seek ends). The player says "paused"
as soon as it's asked, and a `play()` waits for the pause: the second of two
quick presses used to pause again. `player.test.ts` drives
the wrapper against a fake AVPlayer that keeps these rules.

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
(libmedia picks tracks as it starts). Subtitles: embedded tracks of text
(SRT, ASS/SSA, WebVTT, mov_text, TTML) and of images (above), other kinds
listed but disabled, and the torrent's subtitle files (fetched as recovered
files when picked, from the saved pieces when they are there, normalised to
UTF-8 / `\n`, `loadExternalSubtitle`). Changes are serialised
(`subtitleQueue`); off stays off across libmedia's renderer restarts (seek,
replay). libmedia needs cross-origin isolation for subtitles
(`subtitlesBlocked`).

libmedia starts with the subtitle track that is to show
(`startWithSubtitle`). It goes on with what it had read of the track it leaves,
so a change to another embedded one reads again from the same moment.
libmedia does one thing at a time: `change` runs a change of audio or subtitles
after the play, pause, seek or change under way, and `play()`, `pause()` and
`seek()` wait for it. A play made during one was the error screen of row 14
below.

While the control bar shows, subtitles move up so the bar never covers
them, and go back down when it hides (`video-player.svelte`, U5-05):
libmedia's renderer (`.ASS-box`) is drawn above the bar's gradient and
lifted past the seek bar (`--cue-lift`: the bar's height minus its
see-through top, plus 8 px); native `<track>` cues live inside the
`<video>`, under the bar, so Chromium's cue container is lifted by the
whole bar (`--bar-lift`). No transition (design.md §7). While the cast
still shows, libmedia's cues are hidden (they would draw over it).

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
- **Screen awake** (`player/wake-lock.ts`): while the video plays on the
  page (not paused, ended, failed or cast) the player holds a `screen` wake
  lock, so the display doesn't sleep. libmedia draws on a canvas, so without
  it the browser sees no playing video. The browser drops the lock when the
  page is hidden; it is asked for again when the page shows. A refused
  request (no API, battery saver, policy) changes nothing else and is not
  retried until the next play or the page showing again.
- **Volume** (`player/volume.ts`): the level set with the slider is kept
  across videos, tabs and reloads in `localStorage["mw-volume"]`, read
  once the player mounts and applied to every player made (the libmedia
  fallback included). Untrusted: a plain decimal in (0, 1], on the 0.05
  grid; anything else is 1. Dragging to 0 mutes and is not kept (the last
  audible level comes back); mute itself (button, `m`) is not kept.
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
  `playbackRate` state is what the speed tag's colour (UX-03) is computed from. The start /
  resume holds stay in video seconds.
- **Detail line**: "Playback window X · video N Mbit/s" shows the video's
  own bitrate (`averageBitrate`); at a speed other than 1× it adds
  "· needed N Mbit/s at 1.5×" from `sm` up (on mobile it is left out, so
  the line stays one line). Its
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
- **The tag**: plain text inside the "NN.N % recovered" line, after
  "recovered" (same size, colour, baseline and spacing): a dot coloured by
  the health (neutral while `measuring`) and the download rate, in a
  fixed-width, left-aligned box with `tabular-nums`, refreshed with the
  progress text (≤ 1/s, at once on a change of state). Always a rate
  ("0.0 KB/s" until one is measured, then "2.1 MB/s"), "Complete" once the
  file is recovered. No ratio, no tooltip, not a control: the rate needed
  and the relay server's state are not shown on the page. The live region
  (`role="status"`) is only a visually hidden summary of the band (slower
  than / about as fast as / faster than the video, complete), so no number
  is announced.
- For tests: `data-testid="speed-tag"`, `data-state`, `data-level` (two
  decimals), `data-ratio`, `data-escalation` (joining | joined |
  unavailable | none).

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
  It sits above the control bar (`z-10`): at 375 px the bar's touch areas
  reach under it.
- Click on the picture: play/pause; while the first play waits for its
  buffer, a click takes it back.
- Seek bar / ←→ (10 s): a seek before the first play picks where it
  starts and starts it. On touch the bar has a 44 px hit area (`::before`).
- **The control bar** (design §6; `narrow` is `max-width: 639.98px`, the
  `sm` breakpoint). Controls are `.control`, 36 × 36 px, 44 × 44 px on
  touch (`pointer: coarse`).
  - From `sm` up: play/pause, Back and Forward 10 s (as ← and →; the
    receiver's position while casting), mute and the volume `Slider`
    (variant `player`; both `aria-disabled` while casting, with the tooltip "Volume is set
    on the TV"), the time, then Cast, Download, Subtitles (when there are
    tracks), Audio (when more than one), Settings ⚙, Full screen.
  - Below `sm`: play/pause, the time, Cast, Download, ⚙, Full screen. No
    Back/Forward (the seek bar) and no mute or volume (the device's
    volume).
- **Settings ⚙** (design §6.1): from `sm` up, Speed opens its panel as a
  sub-menu. Below `sm` the list has the rows "Speed · 1.25×", "Subtitles ·
  <track or Off>" (when there are tracks) and "Audio · <track>" (when more
  than one); a row opens its panel in place of the list, headed by a "Back
  to settings" item (focus goes into the panel, and back to the row). The
  menu stays in the frame from `sm` up and in full screen; below `sm`
  outside full screen it opens over the page (portaled to `body`), upward
  from ⚙, still `dark`: the frame (about 190 px tall at 375) can't hold its
  44 px rows. Shift+> / Shift+< step the speed (above).
- **Can't play** (design §6): the overlay says "This video can't be played
  here" and why in a plain sentence (`player/errors.ts` `cantPlayReason`:
  the browser can't play its format, the file looks damaged, or a generic
  one), then "Recovery carries on." and the Download control. The
  player's raw error text goes to the Diagnostics report only
  (`diagnostics/recorder.ts` › playback, scrubbed; no file names).
- `data-player` (native | libmedia), `data-buffered` (holds let go:
  `start:10.1`, `resume:5.0`, `…:end`), `data-rate` (the playback rate
  the player reports) and `data-current-ms` (the player's clock in ms,
  read every 250 ms by libmedia: the e2e measures the speed with it) for
  tests and diagnostics.
- Position saved every 5 s and on page hide; reopened, playback resumes
  there unless within 10 s of the start or 30 s / 5 % of the end
  (`resume.ts`).
- **Casting** (U4-05, design §6.3): the player runs one Cast machine per
  opened file through `cast/controller.ts` (below, The UI wiring).
  `data-cast` on the frame is the machine's state, for tests.

### The UI wiring (U4-05)

- **`cast/controller.ts`** is the machine's host, made when the player
  mounts and disposed when it unmounts (the adapter with it: a session
  ends with the player, whose bytes the receiver reads). It owns the clock
  (`startTimer` / `cancelTimer` become `setTimeout`, firing a `timeout`
  with the timer's id), runs the commands in order and processes events
  one at a time (an answer given inside a command waits for the commands
  after it). Adapter commands map one to one onto `CastAdapter`; `load`
  adds the player's `ByteSource` and the format from `canCast`.
  `pauseLocal` / `resumeLocal` go to the player; `showError` only counts
  (the line is drawn from the state).
- **The file.** On mount the player sends `format { key, canCast: false }`;
  `key` is `file-<n>`, a counter per opened file (never the info-hash or
  the name). Every file is tried (decision 2026-12-16, docs/decisions/
  cast.md): once the player is ready, `canCast({ ext })` (the file's
  extension; nothing is read from the file) gives the format name the
  receiver serves it under, and the page sends `format` again with
  `canCast: true`. Only then is the adapter made (`createCastAdapter`) and
  told `setCastable(true)`. The sender SDK script still loads only when a
  device may exist (a Cast platform, a valid App ID, a device around).
  Without a valid `PUBLIC_CAST_APP_ID` (and no test hook) no adapter is
  made at all. A file the TV can't play comes back as `loadFailed`
  `unsupported` (the receiver's `<video>` `error`: source not supported,
  or a decode error before the first frame), and the machine hides the
  button for that file (`ctx.rejected`) while playback returns here.
- **Cast** (the idle button) sends `cast { at, playing, rate, audio }` from the
  click itself, so the machine's `connect` reaches `adapter.connect` within
  the user gesture (the device picker needs it). `at` is the player's
  position (the remembered start position before the first play, 0 from
  the end); `playing` is true while it plays or its first play waits for
  its buffer; `audio` is the audio track the player plays (`cast/audio.ts`
  `AudioChoice`: its place among the file's audio tracks, its language tag
  and codec, from `tracks.ts`; null without a track menu, as with the
  native player), so the load asks the receiver for the same track.
- **The audio track while casting.** Picking another track in the audio
  menu switches the page's (paused) player and sends `audio { audio }`;
  the machine sends `setAudio` (or, while loading or rejoining, the next
  load or first status carries it). Whether the TV can honour it comes
  with `sessionStarted { audioTracks }` (the receiver's hello). When it
  can't (`audioTracks: false`, the TV's browser lacks
  `HTMLMediaElement.audioTracks`), the audio menu shows one note, "Audio
  language is set by the file on the TV", and its items are disabled
  until the cast ends (`castView().audioNote`): the TV plays the file's
  default track. docs/decisions/cast.md › Audio tracks.
- **`pauseLocal`** pauses the page's player (a first play still waiting is
  taken back). Nothing else stops: the engine, the speed tag and the
  progress block go on, and the receiver's reads steer the recovery.
- **While `isRemote`** (connecting … reconnecting), play/pause, the seek
  bar, ←/→, the speed (menu, panel, Shift+> / Shift+<) and a click on the
  picture send `play`, `pause`, `seek { at }`, `rate { rate }` to the
  machine instead of the player. The seek bar, the time and the play
  button show the machine's position, duration and play state; the speed
  shown is its rate (the page's player gets the rate too, so it is in
  force when playback comes back, and kept for the session). The
  position kept for next time follows the receiver; the paused player's
  own position reports are not passed on meanwhile. If the page's player
  fails while casting, its error screen waits: the controls stay and keep
  driving the receiver; the error shows once playback comes back.
- **The frame's top slot** (design §6.3). `cast-overlay.svelte` owns one
  container at the top centre of the frame (`flex-col items-center gap-2`,
  `data-testid="frame-top"`): the cast line first (a polite live region, no
  gap while empty), then what the player passes as the overlay's children:
  "Turn on sound" (the browser refused sound and the page's player plays,
  not while casting). Both are the shared `FramePill`
  (`components/frame-pill.svelte`; with `onclick` it is the light button
  variant), so a failed cast whose local restart is refused sound shows
  both stacked, never overlapping, at 375 px or any width.
- **Volume while casting.** While `isRemote` the mute button and the volume
  slider stay in the bar (no layout shift) but are `aria-disabled` (a
  click, a drag and the slider's keys do nothing; the slider goes back to
  the page's value) with the tooltip "Volume is set on the TV"
  (`VOLUME_NOTE`, as the Download control's tooltip: a tap shows it
  too, closed when the controls hide or the cast ends). The `m` key is
  ignored (there is no other volume shortcut). The receiver protocol has
  no volume; the page's own volume and mute are untouched and apply again
  when playback comes back.
- **The TV's remote.** A pause, play or seek made on the receiver (its
  remote, `receiver/remote.ts`) is reported at once in a status that
  carries the receiver's current `ack`: the machine follows it (play
  state, position), so the play button, the seek bar and the time move
  with it. A status older than a command still on its way doesn't undo
  that command (`seq` / `ack` below).
- **Focus.** When the cast button goes (Stop, Cancel, a failure) while it
  or its menu had focus, and focus would fall to the page, it goes to the
  play control.
- **`resumeLocal { at, play, file }`**: with `file: "current"`, the player
  seeks to `at` (before its first play, `resumeAt`: where it will start)
  and plays if `play`: `seek` and `play` are called at once, and the
  player runs them in that order (libmedia: `play()` waits for seeks,
  above). From `ended` a seek replays (both players), so with `play`
  false the player is paused once the seek is done. Before the first
  play, the next cast starts from where the last one left the player
  (its clock), not from the remembered position. With `"previous"`
  nothing is applied: `at` and `play` are another file's.
- **Diagnostics** (`onCast` → `diagnostics.cast`): casts started, failed
  by error code, fallbacks (local playback back after a failure), ended
  elsewhere (`session_ended`: not a failure, counted apart), stopped,
  picker cancelled, rejoins asked and rejoined, in the visit
  record's `cast`; the Diagnostics menu's *Casting* adds them up over the
  recorded visits, and the export has them as `cast`. No device name, file
  or info-hash.
- **Test hook.** A build with `PUBLIC_CAST_TEST_HOOK=1` (only `e2e:cast`)
  takes the adapter and the machine's timeouts from the page
  (`cast/test-hook.ts`); without it the code is not in the bundle
  (`check:dist`). The hook's `soundPill()` (`window.__mwCastTestSoundPill`)
  makes the player show "Turn on sound" while it plays here (Chromium
  never refuses sound in the e2e), to check it beside the cast line.

## Casting

Path B of UX-Q1 (docs/decisions/cast.md): the Cast Web Sender SDK starts
our own receiver page on the device, and the page serves it the file's
bytes over a WebRTC data channel. Three parts:

- the state machine, `cast/machine.ts` (U4-03, below);
- the adapter (U4-04), which turns the machine's commands into SDK and
  receiver calls and the SDK's and the receiver's news into events;
- the UI (U4-05, design §6.3), which sends the viewer's actions as events
  and runs the page's side of the commands.

### The state machine (`cast/machine.ts`)

`step(state, event)` returns `{ state, commands }`. It is pure and sans-IO:

- the state passed in is never changed;
- it reads no clock: timers are commands, and they come back as events;
- it does no IO and never logs.

The host runs the commands in order.

```
                 devices                    cast (canStartCast): pauseLocal, connect(cast)
 unavailable ◄────────────► available ──────────────────────────────────┐
      ▲                       ▲    ▲                                    ▼
      │                       │    └── sessionFailed (cancelled) ── connecting ◄──┐ sessionStarting:
      │                       │        resumeLocal                      │  │      │ the connect timer
      │                       │                                         │  └──────┘ restarts (connectMs)
      │                       │                                         │ sessionStarted: load(at)
      │                       │                                         ▼
      │                       │    reconnecting ── sessionStarted ──► loading ◄──┐ status `loading`, or
      │                       │     ▲  ▲   │       (load(at)), or       │  │     │ one older than the
      │                       │     │  │   │       status `loading`     │  ├─────┘ load: nothing changes
      │                       │     │  └───┼──── lost (receiverGone) ───┘  │
      │                       │     │      │                               │ first playback status
      │                       │     │      │ playback status               ▼ of the loaded media
      │                       │     │      │ (media intact)
      │                       │     │      └─────────────────────► playing ◄──► paused
      │                       │     │                                ▲    ╲  ╱    ▲
      │                       │     │ lost: rejoin(cast),            ▼     ╳      ▼
      │                       │     │ once per cast               buffering ◄──► ended
      │                       │     └──────────────────────────── (any of the four)
      │                       │
      │                       │ sessionEnded, sessionFailed,        stop, or another file:
      │                       │ receiverGone, timeout               disconnect, resumeLocal
      ├───────────────────────┼──────────────── disconnecting ◄──── (connecting … reconnecting)
      │                       │ timeout (errorMs)
      └───────────────────────┴──────────────── error ◄──────────── fatal error or timeout:
                                                                    disconnect, resumeLocal,
                                                                    showError (connecting … reconnecting)
```

How to read the diagram:

- `playing`, `paused`, `buffering` and `ended` follow the receiver's
  playback statuses: any of them can follow any other.
- **Lost** means `receiverGone` (in `loading` and in those four states),
  or the `status` timer firing (in those four states only). In `loading`
  the timer is the `load` timer, and it ends in `error` (`load_timeout`).
- A cast ends in `available`, or in `unavailable` if `devices` said
  meanwhile that no device is left.

**Every pair is decided.** `TABLE` (frozen) has an entry for every
(state, event type) pair: either a handler or `IGNORE`. An ignored pair
gives back the same state and no command. Before the table, an adapter
event of another cast is dropped the same way (below, Casts). The unit
test spells out the whole matrix (below, Tests).

**Every state but `unavailable` and `available` arms exactly one timer.**
So nothing waits forever for an event that may never come.

| state | meaning | page's player | timer (default) | on timeout |
|---|---|---|---|---|
| `unavailable` | no Cast device | plays | none | |
| `available` | a device; the button works if `canStartCast` (the file can be cast and the receiver didn't refuse it) | plays | none | |
| `connecting` | a session was asked for: the picker is open, then the picked device starts our receiver and opens the data channel | paused where the cast started | `connect`: `pickMs` 60 s, then from the pick `connectMs` 30 s | `error` (`connect_timeout`) |
| `loading` | `load(at)` was sent (or a rejoined receiver reported `loading`); no playback status of the loaded media yet | paused | `load`: `loadMs` 30 s, not restarted by a `loading` status or one older than the load | `error` (`load_timeout`) |
| `playing`, `paused`, `buffering`, `ended` | the receiver plays the file | paused | `status`: `statusMs` 10 s, restarted by each playback status (not by `loading`) | lost: `reconnecting`, or `error` (`receiver_lost`) once the rejoins are used |
| `reconnecting` | the one rejoin attempt | paused | `rejoin`: `rejoinMs` 15 s | `error` (`receiver_lost`) |
| `disconnecting` | after `stop` or another file: the page plays again; the session is ending | plays | `disconnect`: `disconnectMs` 5 s | `available` / `unavailable` |
| `error` | the cast ended on its own; one status line shows | plays | `error`: `errorMs` 5 s (design §6.3) | `available` / `unavailable` |

**Configuration.** The timeouts are exported constants (`*_TIMEOUT_MS`,
`CAST_DEFAULTS`). They can be changed per machine:
`initialState({ config })`, clamped by `castConfig` to between 1 ms and
1 h. `maxRejoins` defaults to 1 and is counted per cast.

**Events.** Positions are in ms. The adapter's events of a session carry
`cast` (below, Casts).

| from | event | |
|---|---|---|
| UI | `cast { at, playing, rate }` | the viewer presses Cast. The fields are the page player's position, play state and rate; an invalid `at` drops the event. Ignored unless `canStartCast` |
| UI | `stop` | stop casting; also "Cancel" while connecting |
| UI | `play`, `pause`, `seek { at }`, `rate { rate }` | the controls while `isRemote(state)`. Sent at once while the media plays on the receiver. While `connecting`, `loading` or `reconnecting`, they only change what was asked for, which is sent with the load or with the first playback status. Ignored elsewhere: the page's player has playback |
| UI | `format { key, canCast }` | the current file and whether it can be cast; sent when the page opens a file. `key` is an opaque identity (a counter, never the info-hash or the file name: the state may be logged), at most 256 characters; a longer one drops the event (and `initialState({ key })` keeps no key). During a cast it is only recorded, except that another `key` ends the cast like `stop`, with `resumeLocal { file: "previous" }`. The receiver's refusal (`unsupported`) holds while `key` stays the same |
| adapter | `devices { available }` | whether any Cast device is available (no names, no `cast`) |
| adapter | `sessionStarting { cast, device }` | optional: a device was picked. The connect timer restarts with `connectMs` |
| adapter | `sessionStarted { cast, device }` | the session is ready to load: the receiver is up and the data channel is open. In `reconnecting`: rejoined, but the media must be loaded again |
| adapter | `sessionFailed { cast, reason: "cancelled" \| "error" }` | the session couldn't start, or the rejoin failed. `cancelled` means the viewer closed the picker: no error is shown |
| adapter | `sessionEnded { cast }` | the session ended, after `disconnect` or from elsewhere (Chrome's Cast menu, another sender, the TV) |
| adapter | `mediaStatus { cast, state, at, duration?, rate?, ack? }` | the receiver's status, about once a second and on every change. `state`: `loading` (not loaded yet: moves no position, feeds no watchdog), `playing`, `paused`, `buffering` (wants to play, waits for data) or `ended`. `at` is kept within `duration` (or about 115 days). `rate`: the rate in force. In `loading` and `reconnecting`, a status whose `ack` is older than the last `load` counts as `loading` |
| adapter | `loadFailed { cast, reason: "unsupported" \| "error" }` | the receiver can't play the file, at load or later. `unsupported`: this file can't be cast again (until `format` names another) |
| adapter | `receiverGone { cast }` | the receiver or the connection to it is lost: the data channel closed, or the SDK dropped the session |
| host | `timeout { timer, id }` | a timer started by `startTimer` fired. Only the timer that is armed counts; a stale id is ignored |

**Commands.**

| to | command | |
|---|---|---|
| adapter | `connect { cast }` | ask for a session (opens the device picker), for the cast numbered `cast` |
| adapter | `load { at, play, rate, seq }` | load the file on the receiver |
| adapter | `play { seq }`, `pause { seq }`, `seek { at, seq }`, `setRate { rate, seq }` | the controls, on the receiver |
| adapter | `rejoin { cast }` | try once to get the lost session back. Then `sessionStarted` (the media is gone), `mediaStatus` (the media is intact) or `sessionFailed` |
| adapter | `disconnect` | end the session, or give up the pending request (and end its session if it starts later). Idempotent; `sessionEnded` follows, at once if there is no session |
| UI | `pauseLocal` | the receiver takes over: pause the page's player and show "Connecting to / Playing on <device>" |
| UI | `resumeLocal { at, play, file }` | the page's player takes playback back at `at`, playing or paused. `file: "current"`: `at` is a position in the file the page has open. `file: "previous"`: the cast ended because the page opened another file (`format` with a new key); `at` and `play` are the old file's, so the page must not seek the new file to them |
| UI | `showError { code }` | one status line while in `error`. Codes: `connect_failed`, `connect_timeout`, `load_failed`, `unsupported`, `load_timeout`, `receiver_lost`, `session_ended` |
| host | `startTimer { timer, ms, id }`, `cancelTimer { timer }` | a start replaces a timer of the same name. A timer that fires is not cancelled afterwards |

**Casts.** Each `cast` event starts a new cast: `ctx.castId` goes up by
one, and `connect` and `rejoin` carry it. The adapter puts the `cast` of
the `connect` or `rejoin` that made a session on every event of that
session. An adapter event whose `cast` isn't the current one is dropped
(`fromOtherCast`), whatever the state:

- a late `sessionEnded` of the previous cast can't fail the next one;
- a picker given up by the previous cast can't start or cancel the next
  one;
- a late status or loss of the previous cast can't act on the next one's
  load or playback.

An adapter event without a valid `cast` (an integer ≥ 0) is malformed.
`devices`, the UI's events and timeouts have none.

**Position and play state carried back to the page.** Every way out of a
cast emits `resumeLocal` once. The stops (`stop`, another file, the picker
closed) emit it at once; after another file it says `file: "previous"`,
and `"current"` everywhere else. The failures emit it with the error, whatever the
state and the cause. Its `at` is the last known position:

1. where the cast started;
2. then each `seek` asked for (kept within the duration, once known);
3. then each playback status (`loading` doesn't count).

With no status yet (a connect failure, a load timeout), that is where the
cast started. Its `play` is the play state:

- as asked for;
- or as the receiver reports it, once the receiver has applied what was
  asked (a pause on the TV is followed).

**The playback state shown follows what was asked.** In `playing`,
`paused`, `buffering` and `ended`, `ctx.playing` is always true exactly in
`playing` and `buffering`:

- `play` moves `paused` or `ended` to `playing` at once, and `pause` moves
  `playing` or `buffering` to `paused`;
- a seek from `ended` leaves it at once, for `paused` (or `buffering` if
  play was asked); so does the first status after a rejoin that finds the
  media at the end while a seek was asked;
- a status the receiver sent before it applied them doesn't move them
  back (an `ended` sent before a seek doesn't bring `ended` back);
- a `loading` status shows as `buffering` (play asked) or `paused`.

**`seq` and `ack`.** Commands to the receiver carry a `seq` that rises with
each command. The receiver echoes the last `seq` it applied as `ack` in its
statuses. A status with an older `ack` doesn't undo a seek, a pause or a
rate that is still on its way. While loading, a status older than the
`load` (`ack` < `loadSeq`) isn't of the loaded media yet: it counts as
`loading`. Without an `ack`, every status counts as current.

**Rate.** The adapter or the receiver may clamp the rate it is asked for.
When a status carries `rate` (and is current), `ctx.rate` follows it. At
the first playback status after a load or a rejoin, the rate asked for is
sent again instead if it was asked meanwhile, or if the receiver hadn't
applied it (`ack` older than the `setRate`) when the session was lost.

**Device names.** `deviceLabel(friendlyName)` makes an opaque label:

- its text is cleaned, at most 64 code points. Taken out: C0 and C1
  controls; zero-width, invisible and blank-looking characters (soft
  hyphen, combining grapheme joiner, the Hangul fillers, the Mongolian
  vowel separator, the interlinear annotation marks, the tag characters
  U+E0000–E007F, the BOM); bidi marks, overrides and isolates;
- `String()` and JSON show it as "[device]", so the state and the
  commands can be logged or put in diagnostics without the name;
- `deviceName(label)` gives the name back, for display only;
- an object that only looks like a label is dropped.

**Devices (the adapter).** `devices { available }` is true once the SDK
is set up and either the browser's own watch
(`PresentationRequest("cast:<id>").getAvailability()`, kept for as long
as the file may be cast, its objects held, asked again when the page
shows) or the SDK's cast state sees a device. A device is reported at
once; a loss only after `DEVICES_LOSS_MS` (1.5 s) with no source seeing
one, so Chrome's first-seconds flapping (false, true, false, true…) never
hides the button. An SDK load that fails is tried again while a device is
around (`SDK_ATTEMPTS` 3, `SDK_RETRY_MS` 5 s apart, or at the next report
of a device). docs/decisions/cast.md › Device findings.

**What the adapter must do (U4-04):**

- put the `cast` of the `connect` or `rejoin` on every event of the
  session it made;
- send `sessionStarted` only when a load can start;
- send nothing from a session after its `receiverGone`;
- make `disconnect` idempotent;
- not auto-join sessions the page didn't ask for (the SDK's
  `PAGE_SCOPED` auto-join policy). A session of the current cast that
  starts while the machine is in `unavailable`, `available`,
  `disconnecting` or `error` gets a `disconnect`;
- map `chrome.cast.ErrorCode.CANCEL` to `cancelled`, and every other code
  to `error`;
- send positions and durations in ms, and the receiver's `loading` state
  as `loading`.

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
| 14 | libmedia, a cast ending | A cast that ended any way (failure, Stop, the receiver lost) while the page's libmedia player had played left it on the error screen "player status is not loaded, please call load method first": `resumeLocal` seeks then plays, and libmedia's `play()` came while its `seek()` ran (status seeking). Also Play pressed while a seek waited for data, and a second play during the first. Reported on a device | `play()` waits for the first play and the seeks under way |
| 15 | cast from `ended`, both players | A cast started after the end and handed back paused started playing here: a seek from `ended` replays | paused again after the seek |
| 16 | libmedia AVI demuxer | Scrambled or missing sound in XviD rips, and sound and picture up to half a second apart after a seek. Reported on an XviD/AC3 DVD rip | build-time patches: audio cut into whole frames; each track starts at its own index entry after a seek |
| 17 | libmedia, 16-bit PCM and DV | 16-bit little-endian PCM (AVI, MKV) was silent: libmedia's decoder lookup starts one id too late. DV had no picture: its list of codecs omits it, though it ships the decoder | the site's own lookup; codecs with a shipped decoder are allowed |
| 18 | libmedia, MPEG-TS and MPEG-PS | A recording that starts at 2:00:00 on its own clock showed that time, past its duration; seeks and subtitle files were off by as much (1.4 s for most files) | `VideoPlayer` counts from the first frame (`startOf`) and shifts subtitle files (`shiftSubtitle`) |
| 19 | libmedia, subtitles inside the file | The last one stayed up to the end; lines were lost after a seek; after a change of track the old one's lines went on; turned on, they came up to 5 s late | build-time patches of the renderer; a change of track reads again from the same moment |
| 20 | libmedia, a change of track | Play right after a change of audio or subtitles while paused gave the error screen of row 14; two changes at once lost the second | changes take turns with play, pause and seek |
| 21 | play/pause | The second of two quick presses was lost | "paused" is said at once; play waits for the pause |
| 22 | libmedia, H.264 broadcasts | A seek never ended in recordings whose key frames are marked late in their messages | build-time patch: every message is looked at |
| 23 | subtitle files, both players | "Timed out fetching the file" for a file that shares a piece with a video already recovered: the session keeps no bytes and took that piece as done, so it never came. Reported with the video at 100% | the piece is read from the saved ones, or downloaded again |

Known limitations (not changed):

- **Seek while libmedia waits for data.** libmedia's demuxer finishes its
  current read before a seek runs, so a seek made while a read waits for a
  missing piece also waits for that piece (it is in the window, so it
  comes first). The resume hold is let go at once, though.
- **Bytes ↔ time is linear** (`byteAt`): holds and hints assume a constant
  bitrate. For VBR files the 10 s / 5 s are approximate.
- **Subtitles that aren't shown**: teletext, XSUB, and `.idx`/`.sub` and `.sup`
  files next to the video. A VOB's own are listed only when one appears in its
  first seconds. An image subtitle that began before the key frame a seek
  starts from is missing until the next one.
- **WMA starts up to 0.1 s early**: its decoder skips two blocks when it opens
  and libmedia doesn't wait for them. A seek puts it right.
- **QuickTime files with a compressed header** (`cmov`) don't open.
- **Interlaced VP6** has no decoder in FFmpeg: the sound plays, the picture
  doesn't, and nothing says so.
- **libmedia errors after start are fatal** (the error screen; the
  recovery carries on).

## Tests

- Unit (`npm test`): `buffering`, `cursor`, `codecs`, `probe`, `quirks`,
  `tracks`, `webvtt`, `resume`, `speed` (clamp, steps, rounding, keys,
  sessionStorage), `libmedia-rate` (libmedia's rate handling, for
  `unclampRate`), `health` (thresholds, oklch interpolation, hysteresis
  at the yellow and red thresholds and ±4 % around 1.0, ramps to 1.0, 1.5
  and 0.8 that settle on their true colour and text, the EMA against the
  clock, unknown bitrate or rate, the speed scaling the need); `stream/http`, `serve`;
  `torrent/stream`.
- Unit, `cast/availability`: the device's late, flapping availability
  (false, then true/false/true/false/true) through the real adapter and
  the controller, the SDK stuck on NO_DEVICES_AVAILABLE, the file set
  before and after; the 1.5 s loss debounce, the SDK load retry, the
  re-ask when the page shows.
- Unit, `cast/receiver/remote` and `receiver/session`: the TV's keys and
  keyCodes, holds (throttled steps mid-file; a keyboard hold with its
  500 ms first repeat makes one seek, at keyup), Back taken, a Media
  Session echo of a key dropped; a sender of protocol 1 answered with a
  hello it can read and "Update the page" on the TV; local pause,
  play and seek applied and reported at once with the current `ack`; the
  audio track enabled by place or language where `audioTracks` exists,
  and the hello's `audioTracks`.
- Unit, `cast/machine`:
  - the matrix of every state and every event, with representative
    variants (32 columns, among them the `loading` status, a status older
    than the load, another file, and each adapter event from another cast). Each cell gives the next
    state, "handled, stays" or "ignored", and the test checks it against
    the machine's `TABLE`;
  - each state's timer and where its timeout leads;
  - stale and cancelled timers;
  - the `loading` status: it keeps the cast's position and the load timer
    (a receiver stuck loading ends in `load_timeout`), moves no position
    and feeds no watchdog while playing, and brings a rejoin back to
    `loading`;
  - adapter events of another cast:
    - a late `sessionEnded` doesn't fail the next cast;
    - a given-up picker neither starts nor cancels it;
    - late statuses, losses and load failures don't act on its load or
      playback;
  - statuses older than the load (`ack` < `loadSeq`): ignored while
    loading, after a reload on a rejoin too; while reconnecting they mean
    the media isn't back yet;
  - one rejoin then the fallback, `maxRejoins` 0 and 2; a rate not applied
    before the loss is sent again;
  - the position carried to the page: from statuses, from where the cast
    started, a seek not yet acknowledged, kept within the duration;
  - the file: the same key is only recorded, another key ends the cast
    (`resumeLocal` with `file: "previous"`), the receiver's refusal lasts
    until another key, an over-long key is no key;
  - what was asked while loading or reconnecting is sent with the first
    status;
  - the playback state follows what was asked, a seek from `ended` leaves
    it at once; the rate in force follows the receiver;
  - acks, validation, immutability, device labels;
  - a seeded random walk: 300 runs of 250 events, malformed ones and
    events of other casts included. It must reach every (state, event
    type) pair, and see another cast's events and a `loading` status in
    every state. After every step:
    - the host's timers match the machine's;
    - another cast's event changes nothing;
    - the page's player has playback exactly outside the remote states;
    - each `resumeLocal` carries the last known position and play state,
      and says `file: "previous"` exactly after another file;
    - `connect` and `rejoin` carry the current cast;
    - `seq` rises;
    - the playback state matches the play state asked for;
    - the position stays within the duration;
    - no device name shows;
    - firing only the armed timers brings the machine back to rest within
      3 timeouts.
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
- `e2e:libmedia`, formats (`decoderChecks`): TrueHD through a decoder of our
  own, a sound nothing decodes (the notice), a WMV through FFmpeg's demuxer
  with seeks, and a PGS track in its place, changed for a text one and sought.
- Unit, `image-subtitles`: the real decoder over PGS, VobSub and damaged packets;
  places on players and films of several shapes; what shows when, after a
  seek, off and on.
- Unit, `player` (`VideoPlayer` over a fake AVPlayer with libmedia's
  status rules: `play()` throws unless loaded or paused; one change of track
  at a time): changes of track with a play, a pause or a seek; a seek then a
  play at once (paused, playing, quick seeks, from the end), a seek from
  the end then a pause, a second play during the first play's pre-play
  seek, a pause then a seek and a play while the first play gets its
  frames out: no error, libmedia's calls in an order it takes.
- `e2e:cast:libmedia` (`cast-libmedia-session.ts`, the fake adapter of
  `cast-fake.ts`, shared with `e2e:cast`): an MKV played by libmedia,
  cast from five states of the page's player (before the first play,
  playing, right after a seek, paused, after the end), each ended six
  ways (connect timeout, load failed, load timeout, receiver lost for
  good, Stop, load failed `unsupported`; reloaded after it): no error
  screen, the page's player at the kept position, playing exactly when the
  cast was; before the first play the Play button stays, and plays.
- `e2e:stream`: a subtitle file that shares the video's last piece, picked
  once the video is complete (saved, with no peer left; and not saved); MP4
  through the worker and the native player — start and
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
  the progress block, right of "recovered" with its font size, colour and
  baseline at 1280×720 and at 375×667.
- `e2e:few` (`few-seeders-session.ts`): with only a NATed seed slower than
  the video, the tag reflects the escalation (`data-escalation` joined;
  "joining" lasts milliseconds on loopback and is only reported), goes red
  (ratio < 0.8, judged only from 15 s after its first rate on), reads a
  plain rate (no button), then "Complete".
- `e2e:layout` (`tools/e2e/src/layout/`, docs/design.md): the
  player's states (loading, playing, complete, can't play, the Download
  tooltip, ⚙ and its speed panel, subtitles, the cast
  states) at 375×667 (touch) and 1920×1080, light and dark: every control
  reachable at its centre and, on touch, 44 × 44 px (the seek bar by its
  `::before`); at 375 the ⚙ menu over the
  page with its "Subtitles · …" row and the Subtitles panel; no text
  clipped or covered.
