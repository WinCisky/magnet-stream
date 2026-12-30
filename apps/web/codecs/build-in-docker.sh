#!/usr/bin/env bash
# Runs inside the emsdk image (build.sh): one FFmpeg build, then one .wasm per decoder.
set -euo pipefail

FFMPEG_REPO=https://github.com/zhaohappy/FFmpeg.git
# The commit of libmedia 1.3.1's own decoders: the structs must match its TypeScript.
FFMPEG_COMMIT=a216f26d6ed993bdc12d842cdab3f91bd0b31909

# file name: the FFmpeg decoders inside it
declare -A DECODERS=(
	[mlp]="mlp truehd"
	[alac]="alac"
	[wavpack]="wavpack"
	[tta]="tta"
	[flv]="flv"
	[vp6]="vp6 vp6a vp6f"
	[ffv1]="ffv1"
	[prores]="prores"
	[cinepak]="cinepak"
	[atrac3]="atrac3"
)

LIBMEDIA=/node_modules/@libmedia
SRC=/work/ffmpeg
BUILD=/work/build
OUT=/codecs/decode
SIMD="-O3 -msimd128 -fvectorize -fslp-vectorize -mbulk-memory"

if [ ! -d "$SRC/.git" ]; then
	git init -q "$SRC"
	git -C "$SRC" remote add origin "$FFMPEG_REPO"
fi
if [ "$(git -C "$SRC" rev-parse -q --verify HEAD || true)" != "$FFMPEG_COMMIT" ]; then
	git -C "$SRC" fetch -q --depth 1 origin "$FFMPEG_COMMIT"
	git -C "$SRC" checkout -qf FETCH_HEAD
	rm -rf "$BUILD"
fi

enable=()
for name in "${!DECODERS[@]}"; do
	for decoder in ${DECODERS[$name]}; do enable+=("--enable-decoder=$decoder"); done
done

key=$(printf '%s\n' "${enable[@]}" | sort | cat - "$0" | sha256sum)
mkdir -p "$BUILD"
cd "$BUILD"
if [ "$(cat configured 2>/dev/null || true)" != "$key" ]; then
	emconfigure "$SRC/configure" \
		--cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib \
		--cpu=generic --target-os=none --arch=webassembly --enable-cross-compile \
		--disable-everything --disable-autodetect --disable-programs --disable-doc \
		--disable-avdevice --disable-avfilter --disable-avformat --disable-postproc \
		--disable-swresample --disable-swscale --disable-pixelutils --disable-network \
		--disable-runtime-cpudetect --disable-debug \
		--enable-pthreads --enable-pic --enable-asm --enable-websimd128 --disable-wasmatomic \
		"${enable[@]}" \
		--extra-cflags="-I$LIBMEDIA/cheap/include $SIMD -pthread" >configure.log 2>&1 ||
		{ tail -40 configure.log ffbuild/config.log; exit 1; }
	echo "$key" >configured
fi
emmake make -j"$(nproc)" libavcodec/libavcodec.a libavutil/libavutil.a >make.log 2>&1 || { tail -60 make.log; exit 1; }

# A list of codecs with one decoder in it leaves the linker free to drop the others.
build() {
	local name=$1 dir=$BUILD/one/$1
	rm -rf "$dir"
	mkdir -p "$dir/list/libavcodec" "$dir/wrapper/libavutil"
	{
		echo "static const FFCodec * const codec_list[] = {"
		for decoder in ${DECODERS[$name]}; do echo "    &ff_${decoder}_decoder,"; done
		echo "    NULL };"
	} >"$dir/list/libavcodec/codec_list.c"
	emcc $SIMD -pthread -fPIC -std=c11 -DHAVE_AV_CONFIG_H -D_POSIX_C_SOURCE=200112 -w \
		-I"$dir/list" -I"$BUILD" -I"$SRC" -I"$LIBMEDIA/cheap/include" \
		-c "$SRC/libavcodec/allcodecs.c" -o "$dir/allcodecs.o"

	# The wrapper is libmedia's, with the config.h its own build gives it.
	printf '#include <libavcodec/avcodec.h>\n#define ENABLE_FFMPEG_LOG_LEVEL 0\n#define ENABLE_DEBUG 0\n' >"$dir/wrapper/config.h"
	cp "$BUILD"/libavutil/{avconfig,ffversion}.h "$dir/wrapper/libavutil/"
	cp -r "$LIBMEDIA"/avcodec/src/clib/. "$dir/wrapper/"
	emcc $SIMD -w --no-entry -Wl,--no-check-features -Wl,--wrap=avcodec_receive_frame \
		"$dir/wrapper/decode.c" "$dir/wrapper/logger/log.c" /codecs/rgb-frames.c "$dir/allcodecs.o" \
		"$BUILD/libavcodec/libavcodec.a" "$BUILD/libavutil/libavutil.a" \
		-I"$dir/wrapper" -I"$SRC" -I"$LIBMEDIA/cheap/include" \
		-s WASM=1 -s FILESYSTEM=0 -s FETCH=0 -s ASSERTIONS=0 -s ALLOW_MEMORY_GROWTH=1 \
		-s IMPORTED_MEMORY=1 -s INITIAL_MEMORY=17367040 -s USE_PTHREADS=0 -s MAIN_MODULE=2 \
		-s SIDE_MODULE=0 -s MALLOC=none -s ERROR_ON_UNDEFINED_SYMBOLS=0 \
		-o "$dir/$name.wasm"
	node /codecs/trim-zeros.mjs "$dir/$name.wasm" "$OUT/$name-simd.wasm"
	echo "$name: $(stat -c %s "$OUT/$name-simd.wasm") bytes"
}

# A build of FFmpeg without threads or SIMD, for the modules with a memory of their own; ends in its folder.
plain_ffmpeg() {
	local dir=$1 key
	shift
	mkdir -p "$dir"
	cd "$dir"
	key=$(printf '%s\n' "$@" | sort | cat - "$0" | sha256sum)
	if [ "$(cat configured 2>/dev/null || true)" != "$key" ]; then
		emconfigure "$SRC/configure" \
			--cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib \
			--cpu=generic --target-os=none --arch=webassembly --enable-cross-compile \
			--disable-everything --disable-autodetect --disable-programs --disable-doc \
			--disable-avdevice --disable-avfilter --disable-postproc --disable-swresample --disable-swscale \
			--disable-pixelutils --disable-network --disable-runtime-cpudetect --disable-debug \
			--disable-pthreads --disable-asm --disable-websimd128 \
			"$@" --extra-cflags="-Os -I$LIBMEDIA/cheap/include" >configure.log 2>&1 ||
			{ tail -40 configure.log ffbuild/config.log; exit 1; }
		echo "$key" >configured
	fi
	emmake make -j"$(nproc)" libavformat/libavformat.a libavcodec/libavcodec.a libavutil/libavutil.a >make.log 2>&1 || { tail -60 make.log; exit 1; }
}
PLAIN="-Os -w --no-entry -s STANDALONE_WASM=1 -s ALLOW_MEMORY_GROWTH=1 -s FILESYSTEM=0 -s ASSERTIONS=0"

# The demuxers libmedia lacks, in one file.
DEMUXERS="asf rm ivr mxf ogg"
PARSERS="aac ac3 av1 dca dirac dnxhd flac h264 hevc mjpeg mpeg4video mpegaudio mpegvideo opus rv34 vc1 vorbis vp3 vp8 vp9"
build_demux() {
	local enable=()
	for name in $DEMUXERS; do enable+=("--enable-demuxer=$name"); done
	for name in $PARSERS; do enable+=("--enable-parser=$name"); done
	plain_ffmpeg "$BUILD-demux" "${enable[@]}"
	emcc $PLAIN /codecs/demux.c libavformat/libavformat.a libavcodec/libavcodec.a libavutil/libavutil.a \
		-I. -I"$SRC" -s ERROR_ON_UNDEFINED_SYMBOLS=0 \
		-s STACK_SIZE=262144 -s EXPORTED_FUNCTIONS=_demux_open,_demux_close,_demux_count,_demux_stream,_demux_read,_demux_seek,_demux_seek_byte,_demux_info,_demux_suspended,_demux_discard \
		-o demux.wasm
	/emsdk/upstream/bin/wasm-opt --asyncify --pass-arg=asyncify-imports@page.read_at -Os --all-features demux.wasm -o demux.wasm
	mkdir -p /codecs/demux
	cp demux.wasm /codecs/demux/demux.wasm
	echo "demux: $(stat -c %s demux.wasm) bytes"
}

# The decoders of subtitles stored as pictures, in one file.
build_subtitle() {
	plain_ffmpeg "$BUILD-subtitle" --enable-decoder=pgssub --enable-decoder=dvdsub --enable-decoder=dvbsub
	emcc $PLAIN /codecs/subtitle.c libavcodec/libavcodec.a libavutil/libavutil.a \
		-I. -I"$SRC" -DHAVE_AV_CONFIG_H \
		-s STACK_SIZE=131072 -s EXPORTED_FUNCTIONS=_subtitle_open,_subtitle_close,_subtitle_input,_subtitle_decode,_subtitle_picture,_subtitle_info,_subtitle_flush \
		-o subtitle.wasm
	mkdir -p /codecs/subtitle
	cp subtitle.wasm /codecs/subtitle/subtitle.wasm
	echo "subtitle: $(stat -c %s subtitle.wasm) bytes"
}

mkdir -p "$OUT"
names=("$@")
[ ${#names[@]} -gt 0 ] || names=("${!DECODERS[@]}" demux subtitle)
pids=()
for name in "${names[@]}"; do
	if [ "$name" = demux ] || [ "$name" = subtitle ]; then
		"build_$name" &
		pids+=($!)
		continue
	fi
	[ -n "${DECODERS[$name]:-}" ] || { echo "no decoder named $name"; exit 1; }
	build "$name" &
	pids+=($!)
done
for pid in "${pids[@]}"; do wait "$pid"; done
