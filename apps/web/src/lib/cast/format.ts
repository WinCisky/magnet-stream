// Which files may be cast: every one (docs/decisions/cast.md › Decision
// 2026-12-16). The Cast button shows whenever a device is available,
// whatever the container or codecs; the TV decides. A file it can't play
// comes back from the receiver as a media error (`loadFailed`, usually
// `unsupported`): playback returns to the page's player at the kept position,
// the button hides for that file and a line says so (a hang ends with the
// machine's load timeout, the same way).
//
// What is known to play on the Chromecast with Google TV through the
// receiver's service worker (docs/decisions/cast.md › U4-04 findings):
//
// | container      | video | audio        |
// |----------------|-------|--------------|
// | MP4 (mp4, m4v) | H.264 | AAC, or none |
// | WebM           | VP9   | Opus, or none|
// | Matroska (mkv) | H.264 | AAC, or none |
//
// Anything else (HEVC, AV1, AC-3, MKV with several audio tracks…) is tried
// untested. Nothing is read from the file for the decision, so it costs no
// piece fetches: only the extension picks the name the receiver serves the
// bytes under (the Content-Type), `other` when it is none we know. Subtitles
// inside the file are not shown on the TV.

import type { CastFormat } from "./protocol.ts";

export type CastVerdict = { cast: true; format: CastFormat } | { cast: false; reason: string };

const BY_EXTENSION: Record<string, CastFormat> = {
	mp4: "mp4",
	m4v: "mp4",
	webm: "webm",
	mkv: "mkv",
	mov: "mov",
	avi: "avi",
	ts: "ts",
	m2ts: "ts",
	ogv: "ogv",
	mpg: "mpg",
	mpeg: "mpg",
	wmv: "wmv",
	flv: "flv",
};

/** The container a file extension names, for casting (m4v is MP4, m2ts is TS); null for one we don't know. */
export function castFormatOf(ext: string): CastFormat | null {
	const e = String(ext).toLowerCase();
	return Object.hasOwn(BY_EXTENSION, e) ? BY_EXTENSION[e] : null;
}

/**
 * Whether a file can be cast (always, but for an empty or nonsensical size); `format` goes to
 * `CastAdapter.load`: the container its extension names, `other` for an unknown one.
 * `size`, when given, must be a positive safe integer (the receiver refuses a load of 0 bytes).
 */
export function canCast(file: { ext: string; size?: number }): CastVerdict {
	if (file.size !== undefined && !(Number.isSafeInteger(file.size) && file.size > 0)) return { cast: false, reason: "empty file" };
	return { cast: true, format: castFormatOf(file.ext) ?? "other" };
}
