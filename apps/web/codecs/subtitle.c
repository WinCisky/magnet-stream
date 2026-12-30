// FFmpeg's decoders of subtitles stored as pictures (Blu-ray, DVD, DVB), driven by ../src/lib/player/image-subtitles.ts.
#include <libavcodec/avcodec.h>
#include <libavcodec/codec_internal.h>
#include <libavutil/mem.h>
#include <string.h>

#define EXPORT __attribute__((visibility("default"), used))
/** Larger than any subtitle: what a damaged file asks for beyond this isn't drawn. */
#define MAX_PIXELS (4096 * 2304)

extern const FFCodec ff_pgssub_decoder, ff_dvdsub_decoder, ff_dvbsub_decoder;

static AVCodecContext *context;
static AVPacket *packet;
static AVSubtitle subtitle;
static uint8_t *input, *pixels;
static double info[8];

EXPORT double *subtitle_info(void) { return info; }

/** Where the page writes `size` bytes for the next call. */
EXPORT uint8_t *subtitle_input(int size) {
	av_freep(&input);
	return input = size < 0 ? NULL : av_mallocz((size_t)size + AV_INPUT_BUFFER_PADDING_SIZE);
}

EXPORT void subtitle_close(void) {
	avsubtitle_free(&subtitle);
	avcodec_free_context(&context);
	av_packet_free(&packet);
	av_freep(&input);
	av_freep(&pixels);
}

/** Opens a decoder, with the codec's own data in the input: 0, or an error. */
EXPORT int subtitle_open(int codec, int size, int width, int height) {
	const AVCodec *decoder = codec == AV_CODEC_ID_HDMV_PGS_SUBTITLE ? (const AVCodec *)&ff_pgssub_decoder
		: codec == AV_CODEC_ID_DVD_SUBTITLE ? (const AVCodec *)&ff_dvdsub_decoder
		: codec == AV_CODEC_ID_DVB_SUBTITLE ? (const AVCodec *)&ff_dvbsub_decoder : NULL;
	if (!decoder) return AVERROR_DECODER_NOT_FOUND;
	context = avcodec_alloc_context3(decoder);
	packet = av_packet_alloc();
	if (!context || !packet) return AVERROR(ENOMEM);
	if (size > 0) {
		context->extradata = input;
		context->extradata_size = size;
		input = NULL;
	}
	context->width = width;
	context->height = height;
	context->pkt_timebase = (AVRational){ 1, 1000 };
	return avcodec_open2(context, decoder, NULL);
}

/** Decodes the packet in the input. 1: a subtitle is there, in `info`; 0: not yet; below 0: an error. */
EXPORT int subtitle_decode(int size, double pts, double duration) {
	int got = 0;
	avsubtitle_free(&subtitle);
	// DVB in a TS file: two bytes stand before the segments.
	const int header = context->codec_id == AV_CODEC_ID_DVB_SUBTITLE && size >= 2 && input[0] == 0x20 && input[1] == 0 ? 2 : 0;
	packet->data = input + header;
	packet->size = size - header;
	packet->pts = packet->dts = (int64_t)pts;
	packet->duration = (int64_t)duration;
	int ret = avcodec_decode_subtitle2(context, &subtitle, &got, packet);
	if (ret < 0) return ret;
	if (!got) return 0;
	double shown = subtitle.pts == AV_NOPTS_VALUE ? pts : subtitle.pts / 1000.0;
	info[0] = shown + subtitle.start_display_time;
	info[1] = subtitle.end_display_time == UINT32_MAX || subtitle.end_display_time <= subtitle.start_display_time ? -1 : shown + subtitle.end_display_time;
	info[2] = subtitle.num_rects;
	info[3] = context->width;
	info[4] = context->height;
	return 1;
}

/** The pixels of one picture, in RGBA, its place in `info`; NULL when there is nothing to draw. */
EXPORT uint8_t *subtitle_picture(unsigned index) {
	av_freep(&pixels);
	if (index >= subtitle.num_rects) return NULL;
	const AVSubtitleRect *rect = subtitle.rects[index];
	if (rect->type != SUBTITLE_BITMAP || !rect->data[0] || !rect->data[1] || rect->w <= 0 || rect->h <= 0) return NULL;
	if ((int64_t)rect->w * rect->h > MAX_PIXELS || !(pixels = av_malloc((size_t)rect->w * rect->h * 4))) return NULL;
	uint32_t palette[AVPALETTE_COUNT] = { 0 };
	memcpy(palette, rect->data[1], FFMIN(FFMAX(rect->nb_colors, 0), AVPALETTE_COUNT) * 4);
	for (int i = 0; i < AVPALETTE_COUNT; i++) {
		const uint32_t c = palette[i];
		palette[i] = (c & 0xff00ff00) | (c >> 16 & 0xff) | (c & 0xff) << 16;
	}
	uint32_t *out = (uint32_t *)pixels;
	for (int y = 0; y < rect->h; y++) {
		const uint8_t *line = rect->data[0] + (ptrdiff_t)y * rect->linesize[0];
		for (int x = 0; x < rect->w; x++) *out++ = palette[line[x]];
	}
	info[0] = rect->x;
	info[1] = rect->y;
	info[2] = rect->w;
	info[3] = rect->h;
	return pixels;
}

EXPORT void subtitle_flush(void) {
	avsubtitle_free(&subtitle);
	avcodec_flush_buffers(context);
}
