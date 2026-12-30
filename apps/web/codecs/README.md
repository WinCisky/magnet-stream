# Decoders and demuxers of our own

libmedia publishes wasm builds of FFmpeg's common decoders
(`../scripts/codecs.json`, `files`). The ones here fill its gaps, built the
same way and served from the same place:

| file (`decode/…-simd.wasm`) | plays |
|---|---|
| `mlp` | TrueHD, MLP |
| `alac` | Apple Lossless |
| `wavpack` | WavPack |
| `tta` | True Audio |
| `atrac3` | ATRAC3 (RealMedia) |
| `flv` | Flash Video (Sorenson H.263) |
| `vp6` | VP6 (AVI, FLV, with alpha) |
| `ffv1` | FFV1 |
| `prores` | ProRes |
| `cinepak` | Cinepak |

`demux/demux.wasm` is FFmpeg's demuxers for the containers libmedia can't open:
ASF (WMV), RealMedia, MXF and Ogg. `demux.c` is its interface,
`../scripts/ffmpeg-format.mjs` its other half in the page (`docs/player.md` ›
FFmpeg's demuxers).

`subtitle/subtitle.wasm` is FFmpeg's decoders of image subtitles: PGS, VobSub and
DVB. `subtitle.c` is its interface, `../src/lib/player/image-subtitles.ts` its
other half (`docs/player.md` › Image subtitles).

## Building

```sh
npm ci && ./build.sh            # everything, or only some: ./build.sh alac demux subtitle
```

It needs Docker. The first run downloads the Emscripten image
(`emscripten/emsdk:3.1.74`, 2.6 GB) and keeps FFmpeg's source and objects in
the Docker volume `magnet-stream-codecs`; the ones after take about 30
seconds. The build ends with `node ../scripts/fetch-codecs.mjs --own`, which
writes the SHA-256 of each file in `codecs.json` (`own`): `dev` and `build`
refuse a file that doesn't match. The same sources give the same bytes.

- **FFmpeg** is libmedia's fork at the commit of its own decoders
  (`FFMPEG_COMMIT` in `build-in-docker.sh`): the structs a decoder shares with
  the page must match libmedia's TypeScript. When `@libmedia/avplayer` is
  upgraded, take the commit its new decoders come from and build again.
- **The entry points** are libmedia's `decode.c`, from
  `node_modules/@libmedia/avcodec`. `rgb-frames.c` marks RGB pictures (Cinepak,
  RGB FFV1) as RGB: libmedia's renderer took them for YUV. `trim-zeros.mjs`
  takes out the empty tables at the end of a decoder (16 MB in ATRAC3).
- **The demuxers** and **the subtitle decoders** are builds of FFmpeg of their
  own, without threads or SIMD, each on its own memory; `wasm-opt --asyncify`
  lets the demuxers wait for data.

To add a decoder: a line in `DECODERS` (`build-in-docker.sh`), its codec ids in
`DECODER_FILES` (`src/lib/player/codecs.ts`), then check that libmedia's
demuxers name the codec and give the decoder the data it expects
(`scripts/vite-libmedia.mjs`, `scripts/demuxer-fixes.mjs`). To add a demuxer: its
name in `DEMUXERS`, its codecs' parsers in `PARSERS`, and its first bytes in
`isFfmpegFormat` (`scripts/ffmpeg-format.mjs`).

## License

LGPL 3 or later: libmedia's `decode.c` is, and FFmpeg, configured without
`--enable-gpl` and `--enable-nonfree`, is LGPL 2.1 or later. FFmpeg's source is
<https://github.com/zhaohappy/FFmpeg> at the commit above, unmodified; this
folder and libmedia's npm packages are everything else the files are made from.
