export const UNSUPPORTED = "This browser can't play its format.";
export const DAMAGED = "The file looks damaged, or isn't a video.";
export const GENERIC = "Something went wrong while playing it.";

const BROKEN_RE = /corrupt|malformed|invalid data|damaged/i;
const UNSUPPORTED_RE = /not support|unsupported|no[\s_]?supported|SRC_NOT_SUPPORTED|can't decode|cannot decode|decoder|codec|wasm/i;
const DAMAGED_RE = /invalid|parse|demux|open stream failed|analyze stream failed|no audio or video|header|end of file|\beof\b/i;

export function cantPlayReason(message: string | null | undefined): string {
	const text = message ?? "";
	if (BROKEN_RE.test(text)) return DAMAGED;
	if (UNSUPPORTED_RE.test(text)) return UNSUPPORTED;
	if (DAMAGED_RE.test(text)) return DAMAGED;
	return GENERIC;
}
