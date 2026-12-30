import { describe, expect, it } from "vitest";
import { DAMAGED, GENERIC, UNSUPPORTED, cantPlayReason, undecodableNotice } from "./errors";

describe("cantPlayReason", () => {
	it("a format the browser can't play", () => {
		for (const raw of [
			"The browser can't decode this file",
			"video codec not support",
			"software decoder not support",
			"open audio decoder failed, ret: -1",
			"DEMUXER_ERROR_NO_SUPPORTED_STREAMS: FFmpegDemuxer: no supported streams",
			"MEDIA_ERR_SRC_NOT_SUPPORTED",
			"format not support",
		]) {
			expect(cantPlayReason(raw), raw).toBe(UNSUPPORTED);
		}
	});

	it("a file that can't be read", () => {
		for (const raw of [
			"open stream failed, ret: -2",
			"analyze stream failed, ret: -2",
			"invalid data",
			"No audio or video in this file",
			"DEMUXER_ERROR_COULD_NOT_OPEN: FFmpegDemuxer: open context failed",
			"parse ac3 header failed",
			"decoder: invalid data",
			"video codec: corrupt frame",
			"malformed sample in the audio decoder",
		]) {
			expect(cantPlayReason(raw), raw).toBe(DAMAGED);
		}
	});

	it("anything else: a generic sentence", () => {
		expect(cantPlayReason("Playback failed")).toBe(GENERIC);
		expect(cantPlayReason("")).toBe(GENERIC);
		expect(cantPlayReason(null)).toBe(GENERIC);
	});

	it("tells a format nothing opens, or a protected file, from a damaged one", () => {
		expect(cantPlayReason("open stream failed, ret: -1")).toBe(UNSUPPORTED);
		expect(cantPlayReason("open stream failed, ret: -1094995529")).toBe(DAMAGED);
	});

	it("never repeats the raw text", () => {
		const raw = "open stream failed, ret: -1094995529";
		expect(cantPlayReason(raw)).not.toContain("ret");
	});
});

describe("undecodableNotice", () => {
	it("says which part doesn't play, and its format when it has a name", () => {
		expect(undecodableNotice([])).toBeNull();
		expect(undecodableNotice([{ kind: "audio", codec: "QDM2" }])).toBe("This file's audio (QDM2) can't be played here.");
		expect(undecodableNotice([{ kind: "audio", codec: null }])).toBe("This file's audio can't be played here.");
		expect(undecodableNotice([{ kind: "video", codec: "DNxHD" }])).toBe("This file's picture (DNxHD) can't be shown here.");
	});
});
