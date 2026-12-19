// Why a video can't be played, in words (docs/design.md §6, decision Q6):
// the can't-play overlay says "This video can't be played here" and one
// plain sentence from this; the player's raw error text (libmedia, MSE,
// the browser's MediaError) goes to the Diagnostics report only
// (diagnostics/recorder.ts › playback, scrubbed there).

/** The browser has no decoder or demuxer for the file's codecs or container. */
export const UNSUPPORTED = "This browser can't play its format.";
/** The container or its streams couldn't be read: a broken file, or not a video at all. */
export const DAMAGED = "The file looks damaged, or isn't a video.";
/** Anything else. */
export const GENERIC = "Something went wrong while playing it.";

/** Words that say the bytes are wrong, whatever reported them ("decoder: invalid data" is a damaged file). */
const BROKEN_RE = /corrupt|malformed|invalid data|damaged/i;
const UNSUPPORTED_RE = /not support|unsupported|no[\s_]?supported|SRC_NOT_SUPPORTED|can't decode|cannot decode|decoder|codec|wasm/i;
const DAMAGED_RE = /invalid|parse|demux|open stream failed|analyze stream failed|no audio or video|header|end of file|\beof\b/i;

/** The overlay's sentence for a player error message (raw, as the player reports it). */
export function cantPlayReason(message: string | null | undefined): string {
	const text = message ?? "";
	if (BROKEN_RE.test(text)) return DAMAGED;
	if (UNSUPPORTED_RE.test(text)) return UNSUPPORTED;
	if (DAMAGED_RE.test(text)) return DAMAGED;
	return GENERIC;
}
