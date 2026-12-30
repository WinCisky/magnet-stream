// libmedia's renderer converts a picture from YUV unless its colour space says RGB, which FFmpeg's decoders leave out.
// Linked with --wrap: libmedia's decode.c gets its frames from here.
#include <libavcodec/avcodec.h>
#include <libavutil/pixdesc.h>

int __real_avcodec_receive_frame(AVCodecContext *context, AVFrame *frame);

int __wrap_avcodec_receive_frame(AVCodecContext *context, AVFrame *frame) {
	int ret = __real_avcodec_receive_frame(context, frame);
	if (ret >= 0 && context->codec_type == AVMEDIA_TYPE_VIDEO) {
		const AVPixFmtDescriptor *format = av_pix_fmt_desc_get(frame->format);
		if (format && format->flags & AV_PIX_FMT_FLAG_RGB) {
			frame->colorspace = AVCOL_SPC_RGB;
			frame->color_range = AVCOL_RANGE_JPEG;
		}
	}
	return ret;
}
