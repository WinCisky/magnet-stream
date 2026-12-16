import { describe, expect, it } from "vitest";
import {
	encode,
	frameFor,
	MAX_CONTROL_CHARS,
	MAX_FRAME_PAYLOAD,
	MAX_READ,
	MAX_SIGNAL_CHARS,
	parseFrame,
	parseReceiverControl,
	parseReceiverSignal,
	parseSenderControl,
	parseSenderSignal,
	PROTOCOL_VERSION,
} from "./protocol";

const SDP = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n";
const CAND = { candidate: "candidate:1 1 udp 2122260223 0b1f.local 50000 typ host", sdpMid: "0", sdpMLineIndex: 0 };
const json = (m: unknown) => JSON.stringify(m);

describe("signalling messages", () => {
	it("takes the valid ones, both ways", () => {
		expect(parseSenderSignal(json({ t: "hello", v: PROTOCOL_VERSION }))).toEqual({ t: "hello", v: PROTOCOL_VERSION });
		expect(parseSenderSignal(json({ t: "offer", rtc: 3, sdp: SDP }))).toEqual({ t: "offer", rtc: 3, sdp: SDP });
		expect(parseSenderSignal(json({ t: "cand", rtc: 3, c: CAND }))).toEqual({ t: "cand", rtc: 3, c: CAND });
		expect(parseSenderSignal(json({ t: "cand", rtc: 3, c: { candidate: "", sdpMid: null, sdpMLineIndex: null } }))).not.toBeNull();
		expect(parseSenderSignal(json({ t: "bye" }))).toEqual({ t: "bye" });
		expect(parseReceiverSignal(json({ t: "hello", v: 2, audioTracks: true }))).toEqual({ t: "hello", v: 2, audioTracks: true });
		// A receiver of protocol 1 said only its version: it can't pick a track (and the version check turns it down).
		expect(parseReceiverSignal(json({ t: "hello", v: 1 }))).toEqual({ t: "hello", v: 1, audioTracks: false });
		expect(parseReceiverSignal(json({ t: "hello", v: 2, audioTracks: "yes" }))).toBeNull();
		expect(parseReceiverSignal(json({ t: "hello", v: 2, audioTracks: true, x: 1 }))).toBeNull();
		expect(parseReceiverSignal(json({ t: "answer", rtc: 9, sdp: SDP }))).toEqual({ t: "answer", rtc: 9, sdp: SDP });
		expect(parseReceiverSignal(json({ t: "cand", rtc: 9, c: CAND }))).toEqual({ t: "cand", rtc: 9, c: CAND });
	});

	it("drops malformed input", () => {
		for (const raw of [undefined, null, 42, {}, { t: "hello", v: 1 }, "", "not json", "[1,2]", "null", '"hello"', "{"]) {
			expect(parseSenderSignal(raw)).toBeNull();
			expect(parseReceiverSignal(raw)).toBeNull();
		}
	});

	it("drops oversized messages before parsing them", () => {
		const big = json({ t: "offer", rtc: 1, sdp: SDP + "a=x\r\n".repeat(MAX_SIGNAL_CHARS / 5) });
		expect(big.length).toBeGreaterThan(MAX_SIGNAL_CHARS);
		expect(parseSenderSignal(big)).toBeNull();
		// An SDP over its own cap inside a message under the message cap.
		expect(parseSenderSignal(json({ t: "offer", rtc: 1, sdp: SDP + "x".repeat(13_000) }))).toBeNull();
		expect(parseSenderSignal(json({ t: "cand", rtc: 1, c: { ...CAND, candidate: "candidate:" + "1".repeat(1100) } }))).toBeNull();
	});

	it("drops wrong types and out-of-range numbers", () => {
		const bad = [
			{ t: "hello", v: "1" },
			{ t: "hello", v: 0 },
			{ t: "hello", v: 1.5 },
			{ t: "offer", rtc: 0, sdp: SDP },
			{ t: "offer", rtc: -1, sdp: SDP },
			{ t: "offer", rtc: 2 ** 32, sdp: SDP },
			{ t: "offer", rtc: "1", sdp: SDP },
			{ t: "offer", rtc: 1, sdp: 42 },
			{ t: "offer", rtc: 1, sdp: "not an sdp" },
			{ t: "cand", rtc: 1, c: "candidate:1" },
			{ t: "cand", rtc: 1, c: null },
			{ t: "cand", rtc: 1, c: { ...CAND, candidate: "javascript:alert(1)" } },
			{ t: "cand", rtc: 1, c: { ...CAND, sdpMLineIndex: -1 } },
			{ t: "cand", rtc: 1, c: { ...CAND, sdpMid: 5 } },
			{ t: "nope" },
		];
		for (const m of bad) expect(parseSenderSignal(json(m)), json(m)).toBeNull();
	});

	it("drops unknown fields, also nested and __proto__", () => {
		expect(parseSenderSignal(json({ t: "hello", v: 1, name: "Living Room TV" }))).toBeNull();
		expect(parseSenderSignal(json({ t: "bye", why: "x" }))).toBeNull();
		expect(parseSenderSignal(json({ t: "cand", rtc: 1, c: { ...CAND, usernameFragment: "abcd" } }))).toBeNull();
		expect(parseSenderSignal('{"t":"bye","__proto__":{"polluted":1}}')).toBeNull();
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(parseReceiverSignal(json({ t: "answer", rtc: 1, sdp: SDP, infoHash: "00".repeat(20) }))).toBeNull();
	});

	it("keeps each direction's messages apart", () => {
		expect(parseReceiverSignal(json({ t: "offer", rtc: 1, sdp: SDP }))).toBeNull();
		expect(parseReceiverSignal(json({ t: "bye" }))).toBeNull();
		expect(parseSenderSignal(json({ t: "answer", rtc: 1, sdp: SDP }))).toBeNull();
	});
});

describe("data-channel messages", () => {
	const load = { t: "load", id: 1, size: 1000, format: "mp4", at: 5000, rate: 1.5, play: true, audio: null, seq: 3 };

	it("takes the valid sender messages", () => {
		expect(parseSenderControl(json(load))).toEqual(load);
		for (const format of ["mov", "avi", "ts", "other"]) expect(parseSenderControl(json({ ...load, format }))).toEqual({ ...load, format });
		expect(parseSenderControl(json({ t: "play", id: 1, seq: 4 }))).toEqual({ t: "play", id: 1, seq: 4 });
		expect(parseSenderControl(json({ t: "pause", id: 1, seq: 5 }))).toEqual({ t: "pause", id: 1, seq: 5 });
		expect(parseSenderControl(json({ t: "seek", id: 1, at: 0, seq: 6 }))).toEqual({ t: "seek", id: 1, at: 0, seq: 6 });
		expect(parseSenderControl(json({ t: "rate", id: 1, rate: 3, seq: 7 }))).toEqual({ t: "rate", id: 1, rate: 3, seq: 7 });
		expect(parseSenderControl(json({ t: "reply", r: 7, length: MAX_READ }))).toEqual({ t: "reply", r: 7, length: MAX_READ });
		expect(parseSenderControl(json({ t: "fail", r: 7 }))).toEqual({ t: "fail", r: 7 });
		expect(parseSenderControl(json({ t: "ping" }))).toEqual({ t: "ping" });
		expect(parseSenderControl(json({ t: "bye" }))).toEqual({ t: "bye" });
	});

	it("carries the audio track with a load and on its own, every field checked", () => {
		const audio = { index: 1, lang: "ita", codec: "ac3" };
		expect(parseSenderControl(json({ ...load, audio }))).toEqual({ ...load, audio });
		expect(parseSenderControl(json({ ...load, audio: { index: 0, lang: null, codec: null } }))).toEqual({ ...load, audio: { index: 0, lang: null, codec: null } });
		expect(parseSenderControl(json({ t: "audio", id: 1, audio, seq: 8 }))).toEqual({ t: "audio", id: 1, audio, seq: 8 });
		expect(parseSenderControl(json({ t: "audio", id: 1, audio: null, seq: 8 }))).toEqual({ t: "audio", id: 1, audio: null, seq: 8 });
		const { audio: _omitted, ...withoutAudio } = load;
		const bad = [
			withoutAudio,
			{ ...load, audio: { ...audio, index: -1 } },
			{ ...load, audio: { ...audio, index: 1.5 } },
			{ ...load, audio: { ...audio, index: 500 } },
			{ ...load, audio: { ...audio, lang: "Italian" } },
			{ ...load, audio: { ...audio, lang: "ITA" } },
			{ ...load, audio: { ...audio, lang: "it<script>" } },
			{ ...load, audio: { ...audio, codec: "AC 3" } },
			{ ...load, audio: { ...audio, title: "Director's commentary" } },
			{ ...load, audio: { index: 1, lang: "ita" } },
			{ ...load, audio: [1, "ita", "ac3"] },
			{ ...load, audio: "ita" },
			{ t: "audio", id: 1, audio, seq: -1 },
			{ t: "audio", id: 0, audio, seq: 1 },
			{ t: "audio", id: 1, seq: 1 },
			{ t: "audio", id: 1, audio: { ...audio, lang: 7 }, seq: 1 },
		];
		for (const m of bad) expect(parseSenderControl(json(m)), json(m)).toBeNull();
	});

	it("takes the valid receiver messages", () => {
		expect(parseReceiverControl(json({ t: "read", id: 1, r: 2, offset: 0, length: 262_144 }))).toEqual({ t: "read", id: 1, r: 2, offset: 0, length: 262_144 });
		expect(parseReceiverControl(json({ t: "cancel", r: 2 }))).toEqual({ t: "cancel", r: 2 });
		const status = { t: "status", id: 1, state: "playing", at: 12_345, duration: null, ack: 3, rate: 1.25 };
		expect(parseReceiverControl(json(status))).toEqual(status);
		expect(parseReceiverControl(json({ ...status, duration: 120_000 }))).toEqual({ ...status, duration: 120_000 });
		expect(parseReceiverControl(json({ t: "failed", id: 1, code: "unsupported" }))).toEqual({ t: "failed", id: 1, code: "unsupported" });
		expect(parseReceiverControl(json({ t: "ping" }))).toEqual({ t: "ping" });
	});

	it("drops wrong types and out-of-range numbers", () => {
		const senderBad = [
			{ ...load, size: 0 },
			{ ...load, size: 2 ** 53 },
			{ ...load, size: 1.5 },
			{ ...load, format: "exe" },
			{ ...load, at: -1 },
			{ ...load, at: 1.5 },
			{ ...load, at: 1e11 },
			{ ...load, rate: 0.5 },
			{ ...load, rate: 3.5 },
			{ ...load, play: "yes" },
			{ ...load, seq: -1 },
			{ ...load, id: 0 },
			{ t: "seek", id: 1, at: "10", seq: 1 },
			{ t: "reply", r: 1, length: MAX_READ + 1 },
			{ t: "reply", r: 1, length: -1 },
			{ t: "fail", r: 0 },
		];
		for (const m of senderBad) expect(parseSenderControl(json(m)), json(m)).toBeNull();
		const receiverBad = [
			{ t: "read", id: 1, r: 2, offset: -1, length: 10 },
			{ t: "read", id: 1, r: 2, offset: 0, length: 0 },
			{ t: "read", id: 1, r: 2, offset: 0, length: MAX_READ + 1 },
			{ t: "read", id: 1, r: 2, offset: 0.5, length: 10 },
			{ t: "status", id: 1, state: "exploded", at: 0, duration: null, ack: 0, rate: 1 },
			{ t: "status", id: 1, state: "playing", at: Number.NaN, duration: null, ack: 0, rate: 1 },
			{ t: "status", id: 1, state: "playing", at: 0, duration: "120", ack: 0, rate: 1 },
			{ t: "status", id: 1, state: "playing", at: 0, duration: null, rate: 1 },
			{ t: "status", id: 1, state: "playing", at: 0, duration: null, ack: 0, rate: 20 },
			{ t: "failed", id: 1, code: "kaboom" },
			{ t: "cancel", r: "2" },
		];
		for (const m of receiverBad) expect(parseReceiverControl(json(m)), json(m)).toBeNull();
	});

	it("drops unknown fields and oversized messages", () => {
		expect(parseSenderControl(json({ ...load, name: "film.mp4" }))).toBeNull();
		expect(parseSenderControl(json({ t: "ping", x: 1 }))).toBeNull();
		expect(parseReceiverControl(json({ t: "status", id: 1, state: "playing", at: 0, duration: null, ack: 0, rate: 1, device: "TV" }))).toBeNull();
		const padded = json({ t: "ping" }).replace("}", `,"pad":"${"x".repeat(MAX_CONTROL_CHARS)}"}`);
		expect(parseSenderControl(padded)).toBeNull();
		expect(parseReceiverControl(" ".repeat(MAX_CONTROL_CHARS) + '{"t":"ping"}')).toBeNull();
	});

	it("keeps each direction's messages apart", () => {
		expect(parseReceiverControl(json(load))).toBeNull();
		expect(parseSenderControl(json({ t: "read", id: 1, r: 2, offset: 0, length: 10 }))).toBeNull();
		expect(parseReceiverControl(json({ t: "bye" }))).toBeNull();
	});

	it("round-trips through encode", () => {
		expect(parseSenderControl(encode(load as never))).toEqual(load);
	});
});

describe("binary frames", () => {
	it("carries the read id and the bytes", () => {
		const frame = frameFor(0xfedc_ba98, 3);
		frame.set([1, 2, 3], 4);
		const parsed = parseFrame(frame.buffer);
		expect(parsed?.r).toBe(0xfedc_ba98);
		expect([...parsed!.payload]).toEqual([1, 2, 3]);
	});

	it("drops anything else", () => {
		expect(parseFrame("text")).toBeNull();
		expect(parseFrame(new Uint8Array(10))).toBeNull(); // a view, not the ArrayBuffer the channel hands out
		expect(parseFrame(new ArrayBuffer(4))).toBeNull(); // no payload
		expect(parseFrame(frameFor(0, 10).buffer)).toBeNull(); // read id 0
		expect(parseFrame(new ArrayBuffer(4 + MAX_FRAME_PAYLOAD + 1))).toBeNull(); // too big
		expect(parseFrame(frameFor(1, MAX_FRAME_PAYLOAD + 1).buffer)).toBeNull(); // one byte over the cap
		expect(parseFrame(frameFor(1, MAX_FRAME_PAYLOAD).buffer)).not.toBeNull();
	});
});
