export const UNSUPPORTED = "This browser can't play its format.";
export const DAMAGED = "The file looks damaged, or isn't a video.";
export const GENERIC = "Something went wrong while playing it.";

const BROKEN_RE = /corrupt|malformed|invalid data|damaged/i;
/** libmedia's -1 is "format not supported". */
const UNSUPPORTED_RE = /stream failed, ret: -1$|not support|unsupported|no[\s_]?supported|SRC_NOT_SUPPORTED|can't decode|cannot decode|decoder|codec|wasm/i;
const DAMAGED_RE = /invalid|parse|demux|open stream failed|analyze stream failed|no audio or video|header|end of file|\beof\b/i;

export function cantPlayReason(message: string | null | undefined): string {
	const text = message ?? "";
	if (BROKEN_RE.test(text)) return DAMAGED;
	if (UNSUPPORTED_RE.test(text)) return UNSUPPORTED;
	if (DAMAGED_RE.test(text)) return DAMAGED;
	return GENERIC;
}

/** What of a file has no decoder here: `codec` is null when the file doesn't say, or this page has no name for it. */
export interface Undecodable {
	kind: "video" | "audio";
	codec: string | null;
}

/** The player's line for a file that plays without its picture or its sound. */
export function undecodableNotice(missing: readonly Undecodable[]): string | null {
	const [first] = missing;
	if (!first) return null;
	const codec = first.codec ? ` (${first.codec})` : "";
	return first.kind === "audio" ? `This file's audio${codec} can't be played here.` : `This file's picture${codec} can't be shown here.`;
}
