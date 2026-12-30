// FFmpeg's demuxers for the containers libmedia can't open, driven by ../scripts/ffmpeg-format.mjs.
// The page's reads are asynchronous: wasm-opt's --asyncify lets `read_at` suspend everything below an export.
#include <libavformat/avformat.h>
#include <libavformat/internal.h>
#include <libavutil/mem.h>
#include <string.h>

__attribute__((import_module("page"), import_name("read_at"))) int read_at(int64_t position, uint8_t *into, int size);

#define EXPORT __attribute__((visibility("default"), used))
#define IO_BUFFER (64 * 1024)
/** How much FFmpeg may read to recognise the container. */
#define PROBE_SIZE (1024 * 1024)

static AVFormatContext *format;
static AVPacket *packet;
static int64_t position, file_size;
static int64_t info[32];
/** What wasm-opt's asyncify saves the stack in: its first two words are the bounds. */
static uint32_t suspended[16 * 1024];

static int read_packet(void *opaque, uint8_t *into, int size) {
	if (position >= file_size) return AVERROR_EOF;
	if (size > file_size - position) size = file_size - position;
	int got = read_at(position, into, size);
	if (got <= 0) return got < 0 ? AVERROR_EXIT : AVERROR_EOF;
	position += got;
	return got;
}

static int64_t seek_to(void *opaque, int64_t offset, int whence) {
	whence &= ~AVSEEK_FORCE;
	if (whence == AVSEEK_SIZE) return file_size;
	if (whence == SEEK_CUR) offset += position;
	else if (whence == SEEK_END) offset += file_size;
	else if (whence != SEEK_SET) return AVERROR(EINVAL);
	if (offset < 0) return AVERROR(EINVAL);
	return position = offset;
}

EXPORT void *demux_suspended(void) {
	suspended[0] = (uint32_t)(suspended + 2);
	suspended[1] = (uint32_t)(suspended + sizeof(suspended) / sizeof(*suspended));
	return suspended;
}

EXPORT int64_t *demux_info(void) { return info; }

EXPORT void demux_close(void) {
	if (format) {
		AVIOContext *io = format->pb;
		avformat_close_input(&format);
		if (io) av_freep(&io->buffer);
		avio_context_free(&io);
	}
	av_packet_free(&packet);
}

/** Video in Ogg by its AVI name (an OGM): unlike Ogg's own codecs, it has times of decoding only. */
static int is_ogm(const AVStream *s) {
	const enum AVCodecID id = s->codecpar->codec_id;
	return !strcmp(format->iformat->name, "ogg") && s->codecpar->codec_type == AVMEDIA_TYPE_VIDEO &&
		id != AV_CODEC_ID_THEORA && id != AV_CODEC_ID_VP8 && id != AV_CODEC_ID_DIRAC;
}

/** Opens the file: 0, or an error. */
EXPORT int demux_open(int64_t size) {
	av_log_set_level(AV_LOG_QUIET);
	demux_close();
	position = 0;
	file_size = size;
	packet = av_packet_alloc();
	uint8_t *buffer = av_malloc(IO_BUFFER);
	format = avformat_alloc_context();
	if (!packet || !buffer || !format) return AVERROR(ENOMEM);
	format->pb = avio_alloc_context(buffer, IO_BUFFER, 0, NULL, read_packet, NULL, seek_to);
	if (!format->pb) return AVERROR(ENOMEM);
	format->flags |= AVFMT_FLAG_CUSTOM_IO | AVFMT_FLAG_GENPTS;
	format->probesize = PROBE_SIZE;
	AVIOContext *io = format->pb;
	int ret = avformat_open_input(&format, NULL, NULL, NULL);
	if (ret < 0) {
		av_freep(&io->buffer);
		avio_context_free(&io);
		return ret;
	}
	/** Its key is with the seller. */
	if (av_dict_get(format->metadata, "ASF_Protection_Type", NULL, 0)) return AVERROR_PATCHWELCOME;
	/** FFmpeg's parsers guess times of display, wrong ones after two B-frames in a row. */
	for (unsigned i = 0; i < format->nb_streams; i++)
		if (is_ogm(format->streams[i])) ffstream(format->streams[i])->need_parsing = AVSTREAM_PARSE_NONE;
	return 0;
}

/** Fills `info` with a stream's properties, in the order ffmpeg-format.mjs reads them. */
EXPORT void demux_stream(int index) {
	const AVStream *s = format->streams[index];
	const AVCodecParameters *p = s->codecpar;
	const AVRational rate = s->avg_frame_rate.num ? s->avg_frame_rate : s->r_frame_rate;
	const AVRational shape = s->sample_aspect_ratio.num ? s->sample_aspect_ratio : p->sample_aspect_ratio;
	const AVDictionaryEntry *language = av_dict_get(s->metadata, "language", NULL, 0);
	const AVDictionaryEntry *title = av_dict_get(s->metadata, "title", NULL, 0);
	int64_t duration = s->duration;
	if (duration == AV_NOPTS_VALUE && format->duration != AV_NOPTS_VALUE) duration = av_rescale_q(format->duration, AV_TIME_BASE_Q, s->time_base);
	int64_t *at = info;
	*at++ = p->codec_type;
	*at++ = p->codec_id;
	*at++ = p->codec_tag;
	*at++ = (uint32_t)p->extradata;
	*at++ = p->extradata_size;
	*at++ = p->format;
	*at++ = p->bit_rate;
	*at++ = p->bits_per_coded_sample;
	*at++ = p->bits_per_raw_sample;
	*at++ = p->profile;
	*at++ = p->level;
	*at++ = p->width;
	*at++ = p->height;
	*at++ = shape.num;
	*at++ = shape.den;
	*at++ = rate.num;
	*at++ = rate.den;
	*at++ = p->ch_layout.nb_channels;
	*at++ = p->ch_layout.order == AV_CHANNEL_ORDER_NATIVE ? p->ch_layout.u.mask : 0;
	*at++ = p->sample_rate;
	*at++ = p->block_align;
	*at++ = p->frame_size;
	*at++ = s->time_base.num;
	*at++ = s->time_base.den;
	*at++ = s->start_time;
	*at++ = duration;
	*at++ = s->nb_frames;
	*at++ = s->disposition;
	*at++ = language ? (uint32_t)language->value : 0;
	*at++ = title ? (uint32_t)title->value : 0;
	/** 1: times of decoding only, as ASF has. 2: maybe, some MXF give them as times of display too. */
	*at++ = !strcmp(format->iformat->name, "asf") || is_ogm(s) ? 1 : !strcmp(format->iformat->name, "mxf") ? 2 : 0;
}

/** Streams can turn up, and Ogg's codec headers do, while packets are read. */
EXPORT int demux_count(void) { return format->nb_streams; }

/** Has a stream's packets skipped. */
EXPORT void demux_discard(int index) { format->streams[index]->discard = AVDISCARD_ALL; }

/** Reads the next packet into `info`: 0, or an error. */
EXPORT int demux_read(void) {
	av_packet_unref(packet);
	int ret = av_read_frame(format, packet);
	if (ret < 0) return ret;
	int64_t *at = info;
	*at++ = packet->stream_index;
	*at++ = packet->pts;
	*at++ = packet->dts;
	*at++ = packet->duration;
	*at++ = packet->flags;
	*at++ = packet->pos;
	*at++ = packet->size;
	*at++ = (uint32_t)packet->data;
	return 0;
}

/** Goes to the last key frame at or before `timestamp`, in the stream's time base. */
EXPORT int demux_seek(int index, int64_t timestamp) {
	int ret = av_seek_frame(format, index, timestamp, AVSEEK_FLAG_BACKWARD);
	return ret < 0 ? avformat_seek_file(format, index, INT64_MIN, timestamp, INT64_MAX, 0) : ret;
}

/** Goes to a place in the file: ASF's packets are all of one size, and only their starts can be read from. */
EXPORT int demux_seek_byte(int64_t to) {
	const int64_t data = ffformatcontext(format)->data_offset;
	if (to < data) to = data;
	if (format->packet_size > 0) to -= (to - data) % format->packet_size;
	return av_seek_frame(format, -1, to, AVSEEK_FLAG_BYTE);
}
