import { describe, expect, it } from "vitest";
import type { ByteSource } from "../player/source";
import { canCast, castFormatOf, probeCastCodecs } from "./format";

const codecs = (video: string[], audio: string[] = []) => ({ video, audio });

describe("canCast (only what played on the device)", () => {
	it("allows MP4 H.264/AAC, WebM VP9/Opus and Matroska H.264/AAC", () => {
		expect(canCast({ ext: "mp4", codecs: codecs(["h264"], ["aac"]) })).toEqual({ cast: true, format: "mp4" });
		expect(canCast({ ext: "M4V", codecs: codecs(["h264"], ["aac"]) })).toEqual({ cast: true, format: "mp4" });
		expect(canCast({ ext: "webm", codecs: codecs(["vp9"], ["opus"]) })).toEqual({ cast: true, format: "webm" });
		expect(canCast({ ext: "mkv", codecs: codecs(["h264"], ["aac"]) })).toEqual({ cast: true, format: "mkv" });
		// No audio track is fine.
		expect(canCast({ ext: "mp4", codecs: codecs(["h264"]) })).toEqual({ cast: true, format: "mp4" });
	});

	it("refuses HEVC and every codec not tested on a device", () => {
		for (const [ext, video, audio] of [
			["mp4", "hevc", "aac"],
			["mkv", "hevc", "aac"],
			["mp4", "av1", "aac"],
			["webm", "vp8", "vorbis"],
			["webm", "vp9", "vorbis"],
			["mp4", "h264", "ac3"],
			["mp4", "h264", "mp3"],
			["mkv", "h264", "dts"],
			["mkv", "h264", "eac3"],
			["webm", "h264", "aac"],
			["mp4", "?xyz", "aac"],
		] as const) {
			expect(canCast({ ext, codecs: codecs([video], [audio]) }), `${ext} ${video}/${audio}`).toMatchObject({ cast: false });
		}
	});

	it("refuses unknown codecs, other containers, several tracks and empty files", () => {
		expect(canCast({ ext: "mp4", codecs: null })).toEqual({ cast: false, reason: "codecs unknown" });
		expect(canCast({ ext: "avi", codecs: codecs(["h264"], ["aac"]) })).toEqual({ cast: false, reason: "container" });
		expect(canCast({ ext: "", codecs: codecs(["h264"], ["aac"]) })).toMatchObject({ cast: false });
		expect(canCast({ ext: "mp4", codecs: codecs([], ["aac"]) })).toEqual({ cast: false, reason: "no video track" });
		expect(canCast({ ext: "mp4", codecs: codecs(["h264", "h264"], ["aac"]) })).toMatchObject({ cast: false });
		expect(canCast({ ext: "mkv", codecs: codecs(["h264"], ["aac", "aac"]) })).toEqual({ cast: false, reason: "several audio tracks" });
		expect(canCast({ ext: "mp4", codecs: codecs(["h264"], ["aac"]), size: 0 })).toMatchObject({ cast: false });
	});

	it("maps extensions to containers", () => {
		expect(castFormatOf("MKV")).toBe("mkv");
		expect(castFormatOf("mov")).toBeNull();
	});
});

// A minimal Matroska file (DocType "matroska"): EBML header, Segment, Tracks.
const concat = (...parts: Uint8Array[]) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
};
const el = (id: number[], body: Uint8Array) => concat(Uint8Array.from(id), Uint8Array.of(0x01, 0, 0, 0, (body.length >>> 24) & 255, (body.length >>> 16) & 255, (body.length >>> 8) & 255, body.length & 255), body);
const str = (id: number[], s: string) => concat(Uint8Array.from(id), Uint8Array.of(0x80 | s.length), new TextEncoder().encode(s));
const track = (type: number, codec: string) => el([0xae], concat(Uint8Array.of(0x83, 0x81, type), str([0x86], codec)));
const matroska = (...tracks: Uint8Array[]) =>
	concat(el([0x1a, 0x45, 0xdf, 0xa3], str([0x42, 0x82], "matroska")), el([0x18, 0x53, 0x80, 0x67], concat(el([0x16, 0x54, 0xae, 0x6b], concat(...tracks)), el([0x1f, 0x43, 0xb6, 0x75], new Uint8Array(500)))));

function source(bytes: Uint8Array): ByteSource {
	return {
		size: async () => bytes.length,
		read: async (offset, into) => {
			const n = Math.max(0, Math.min(into.length, 700, bytes.length - offset));
			into.set(bytes.subarray(offset, offset + n));
			return n;
		},
	};
}

describe("probeCastCodecs", () => {
	it("reads a Matroska file's tracks (WebM's layout), so an H.264/AAC MKV can be cast", async () => {
		const file = matroska(track(1, "V_MPEG4/ISO/AVC"), track(2, "A_AAC"), track(0x11, "S_TEXT/UTF8"));
		const found = await probeCastCodecs(source(file), "mkv");
		expect(found).toEqual({ video: ["h264"], audio: ["aac"] });
		expect(canCast({ ext: "mkv", codecs: found })).toEqual({ cast: true, format: "mkv" });
		const hevc = await probeCastCodecs(source(matroska(track(1, "V_MPEGH/ISO/HEVC"), track(2, "A_AAC"))), "mkv");
		expect(canCast({ ext: "mkv", codecs: hevc })).toMatchObject({ cast: false });
	});

	it("gives null for other containers and unreadable files", async () => {
		expect(await probeCastCodecs(source(new Uint8Array(100)), "avi")).toBeNull();
		expect(await probeCastCodecs(source(new Uint8Array(100)), "mkv")).toBeNull();
		expect(await probeCastCodecs(source(new Uint8Array(100)), "mp4")).toBeNull();
	});
});
