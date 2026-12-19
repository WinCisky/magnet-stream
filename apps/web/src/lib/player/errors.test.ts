import { describe, expect, it } from "vitest";
import { DAMAGED, GENERIC, UNSUPPORTED, cantPlayReason } from "./errors";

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
			"open stream failed, ret: -1",
			"analyze stream failed, ret: -2",
			"invalid data",
			"No audio or video in this file",
			"DEMUXER_ERROR_COULD_NOT_OPEN: FFmpegDemuxer: open context failed",
			"parse ac3 header failed",
			// Strong damage words win over the decoder or codec that reported them.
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

	it("never repeats the raw text", () => {
		const raw = "open stream failed, ret: -1094995529";
		expect(cantPlayReason(raw)).not.toContain("ret");
	});
});
