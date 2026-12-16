// Which files may be cast: a conservative list, only what played on the
// Chromecast with Google TV through the receiver's service worker
// (docs/decisions/cast.md › U4-04 findings):
//
// | container      | video | audio        |
// |----------------|-------|--------------|
// | MP4 (mp4, m4v) | H.264 | AAC, or none |
// | WebM           | VP9   | Opus, or none|
// | Matroska (mkv) | H.264 | AAC, or none |
//
// One video track, at most one audio track (the receiver's <video> offers
// no track choice). HEVC, AV1, VP8, AC-3, MP3, Vorbis… are refused until
// they are tested on a device; so is anything whose codecs aren't known
// (null: not probed, or unreadable). Subtitles inside the file are allowed:
// the TV doesn't show them, the picture and sound are right. The device may
// still refuse a file (an older Chromecast has no VP9): the receiver then
// reports `loadFailed("unsupported")` and local playback goes on.

import { probeCodecs } from "../player/probe.ts";
import type { ByteSource } from "../player/source.ts";
import type { CastFormat } from "./protocol.ts";

/** The codecs of a file, as probe.ts names them ("h264", "aac"…). */
export interface CastCodecs {
	video: readonly string[];
	audio: readonly string[];
}

export type CastVerdict = { cast: true; format: CastFormat } | { cast: false; reason: string };

const ALLOWED: Record<CastFormat, { video: readonly string[]; audio: readonly string[] }> = {
	mp4: { video: ["h264"], audio: ["aac"] },
	webm: { video: ["vp9"], audio: ["opus"] },
	mkv: { video: ["h264"], audio: ["aac"] },
};

/** The container a file extension names, for casting (m4v is MP4). */
export function castFormatOf(ext: string): CastFormat | null {
	const e = ext.toLowerCase();
	if (e === "mp4" || e === "m4v") return "mp4";
	if (e === "webm") return "webm";
	if (e === "mkv") return "mkv";
	return null;
}

/** Whether a file with this extension and these codecs can be cast; `format` goes to `CastAdapter.load`. */
export function canCast(file: { ext: string; codecs: CastCodecs | null; size?: number }): CastVerdict {
	const format = castFormatOf(file.ext);
	if (!format) return { cast: false, reason: "container" };
	if (file.size !== undefined && !(Number.isSafeInteger(file.size) && file.size > 0)) return { cast: false, reason: "empty file" };
	const codecs = file.codecs;
	if (!codecs) return { cast: false, reason: "codecs unknown" };
	if (codecs.video.length !== 1) return { cast: false, reason: codecs.video.length === 0 ? "no video track" : "several video tracks" };
	if (codecs.audio.length > 1) return { cast: false, reason: "several audio tracks" };
	const allowed = ALLOWED[format];
	if (!allowed.video.includes(codecs.video[0])) return { cast: false, reason: `video codec ${codecs.video[0]}` };
	if (codecs.audio.length === 1 && !allowed.audio.includes(codecs.audio[0])) return { cast: false, reason: `audio codec ${codecs.audio[0]}` };
	return { cast: true, format };
}

/**
 * The codecs `canCast` needs, read through the player's ByteSource as the
 * player does (waiting for the pieces it needs). Matroska shares WebM's
 * EBML layout and `Tracks` element, which probe.ts reads without looking at
 * the DocType, so an `.mkv` is read as WebM. Null: not one of the formats,
 * or unreadable.
 */
export async function probeCastCodecs(source: ByteSource, ext: string, signal?: AbortSignal): Promise<CastCodecs | null> {
	const format = castFormatOf(ext);
	if (!format) return null;
	const codecs = await probeCodecs(source, format === "mp4" ? "mp4" : "webm", signal);
	return codecs ? { video: codecs.video, audio: codecs.audio } : null;
}
