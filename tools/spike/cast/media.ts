// Test media for the Cast spike (U4-01, docs/decisions/cast.md), made with
// ffmpeg from synthetic sources: one file per row of the codec matrix. Not
// shipped; the files go to a folder outside the repository.
//
// The device clips are 120 s. From Chromium's source
// (media/base/remoting_constants.h), not verified here:
// - Chrome hides remote playback for media of 15 s or less;
// - its switch to remoting needs more than 60 s, unless remoting was
//   requested, which may exempt Remote Playback (docs/decisions/cast.md ›
//   Thresholds).
// check.ts makes 40 s clips: above 15 s, below 60 s.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { extname, join } from "node:path";

export interface MediaKind {
	file: string;
	/** What the row of the matrix is. */
	label: string;
	/** MIME type with codecs (MSE, canPlayType). */
	type: string;
	/** ffmpeg output arguments (after the two lavfi inputs). */
	args: string[];
	/** Encoders the row needs. */
	encoders: string[];
}

const H264 = ["-c:v", "libx264", "-preset", "veryfast", "-profile:v", "high", "-level", "3.1", "-pix_fmt", "yuv420p", "-b:v", "2M", "-g", "60"];
const AAC = ["-c:a", "aac", "-b:a", "128k"];

export const MEDIA: MediaKind[] = [
	{ file: "h264-aac.mp4", label: "H.264/AAC MP4 (moov first)", type: 'video/mp4; codecs="avc1.64001f, mp4a.40.2"', args: [...H264, ...AAC, "-movflags", "+faststart"], encoders: ["libx264", "aac"] },
	{ file: "h264-aac-moov-end.mp4", label: "H.264/AAC MP4 (moov at the end, as many torrents)", type: 'video/mp4; codecs="avc1.64001f, mp4a.40.2"', args: [...H264, ...AAC], encoders: ["libx264", "aac"] },
	{ file: "h264-aac-frag.mp4", label: "H.264/AAC fragmented MP4 (MSE)", type: 'video/mp4; codecs="avc1.64001f, mp4a.40.2"', args: [...H264, ...AAC, "-movflags", "+frag_keyframe+empty_moov+default_base_moof"], encoders: ["libx264", "aac"] },
	{ file: "vp9-opus.webm", label: "VP9/Opus WebM", type: 'video/webm; codecs="vp9, opus"', args: ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1", "-b:v", "2M", "-g", "60", "-c:a", "libopus", "-b:a", "128k"], encoders: ["libvpx-vp9", "libopus"] },
	{ file: "hevc-aac.mp4", label: "HEVC Main/AAC MP4 (hvc1)", type: 'video/mp4; codecs="hvc1.1.6.L93.B0, mp4a.40.2"', args: ["-c:v", "libx265", "-preset", "ultrafast", "-tag:v", "hvc1", "-pix_fmt", "yuv420p", "-b:v", "2M", "-g", "60", "-x265-params", "log-level=error", ...AAC, "-movflags", "+faststart"], encoders: ["libx265", "aac"] },
	{ file: "h264-aac.mkv", label: "H.264/AAC Matroska", type: 'video/x-matroska; codecs="avc1.64001f, mp4a.40.2"', args: [...H264, ...AAC], encoders: ["libx264", "aac"] },
];

export const MIME_BY_EXT: Record<string, string> = { ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mkv": "video/x-matroska" };

/** The media files of `dir`, with the type of the generated ones. */
export function listMedia(dir: string): { name: string; size: number; type: string }[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => MIME_BY_EXT[extname(name).toLowerCase()] !== undefined)
		.sort()
		.map((name) => ({
			name,
			size: statSync(join(dir, name)).size,
			type: MEDIA.find((m) => m.file === name)?.type ?? MIME_BY_EXT[extname(name).toLowerCase()] ?? "application/octet-stream",
		}));
}

function encoders(): string {
	const out = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" });
	if (out.status !== 0) throw new Error("ffmpeg not found (it makes the test media)");
	return out.stdout;
}

/**
 * Writes the matrix to `dir` (existing files are kept). `seconds` long,
 * `size` frames (1280x720 by default). Returns what was made or skipped.
 */
export function makeMedia(dir: string, options: { seconds?: number; size?: string; only?: string[] } = {}): { file: string; made: boolean; reason?: string }[] {
	const seconds = options.seconds ?? 120;
	const size = options.size ?? "1280x720";
	const have = encoders();
	mkdirSync(dir, { recursive: true });
	const results: { file: string; made: boolean; reason?: string }[] = [];
	for (const kind of MEDIA) {
		if (options.only && !options.only.includes(kind.file)) continue;
		const out = join(dir, kind.file);
		if (existsSync(out)) {
			results.push({ file: kind.file, made: false, reason: "exists" });
			continue;
		}
		const missing = kind.encoders.filter((e) => !new RegExp(`\\s${e}\\s`).test(have));
		if (missing.length > 0) {
			results.push({ file: kind.file, made: false, reason: `ffmpeg lacks ${missing.join(", ")}` });
			continue;
		}
		const args = [
			"-hide_banner", "-loglevel", "error", "-y",
			"-f", "lavfi", "-i", `testsrc2=size=${size}:rate=30`,
			"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
			"-t", String(seconds), "-shortest",
			...kind.args, out,
		];
		const run = spawnSync("ffmpeg", args, { encoding: "utf8" });
		results.push(run.status === 0 ? { file: kind.file, made: true } : { file: kind.file, made: false, reason: run.stderr.trim().split("\n").slice(-1)[0] ?? "ffmpeg failed" });
	}
	return results;
}
