// The wire protocol between the sender (the site's page) and our Cast Web
// Receiver (src/pages/receiver.astro), path B of docs/decisions/cast.md:
//
// 1. Signalling, on the Cast custom namespace (JSON): hello (protocol
//    version), the WebRTC offer, the answer and ICE candidates, bye. Each
//    side checks the message as text: what an SDK already parsed is
//    serialised again first, so the size cap and the schema always apply.
// 2. Control and bytes, on one ordered, reliable WebRTC data channel:
//    text messages (JSON) for the load, play/pause/seek/rate, media status,
//    read requests and their replies; binary frames `[u32 read id][bytes]`
//    for the bytes of a read, after its text `reply`.
//
// Nothing that names a file, a torrent or a device ever crosses: no file
// name, info-hash, magnet or device label in any message. Each side checks
// every message it reads with the parsers below before acting on it: a
// size cap first, then an exact schema (unknown fields, wrong types,
// non-integers and out-of-range numbers are rejected as a whole). A message
// that fails is dropped, never half-used.

import { MAX_RATE, MIN_RATE } from "../player/speed.ts";
import { audioChoice, type AudioChoice } from "./audio.ts";

/** Our custom namespace (Cast namespaces start with `urn:x-cast:`). */
export const NAMESPACE = "urn:x-cast:dev.magnet-stream.cast";
/** Bumped on any incompatible change; both sides say theirs in `hello`. */
export const PROTOCOL_VERSION = 2;

/** Longest signalling message read (Cast itself caps custom messages at 64 KB). */
export const MAX_SIGNAL_CHARS = 16 * 1024;
/** Longest SDP (a data-channel-only offer is about 1 KB). */
export const MAX_SDP_CHARS = 12 * 1024;
/** Longest ICE candidate line. */
export const MAX_CANDIDATE_CHARS = 1024;
/** Longest data-channel text message read. */
export const MAX_CONTROL_CHARS = 1024;

/** Largest read the receiver may ask for, and the sender answers. */
export const MAX_READ = 1024 * 1024;
/** Bytes after the 4-byte read id of a binary frame, at most. */
export const MAX_FRAME_PAYLOAD = 64 * 1024;
export const FRAME_HEADER = 4;
/** Read and load ids: 1 … 2³² − 1. */
export const MAX_ID = 0xffff_ffff;
/** Positions and durations, integer milliseconds: at most ~115 days. */
export const MAX_MS = 10_000_000_000;
/** Command numbers (the machine's `seq`, echoed back as `ack`). */
export const MAX_SEQ = Number.MAX_SAFE_INTEGER;

/**
 * What the sender says the file is (from its extension, format.ts): only the
 * name the receiver serves it under, so the TV's <video> gets a sensible
 * Content-Type. Every file is tried; the TV decides what it can play (an
 * error comes back as `failed`). "other": no known extension, served as plain
 * bytes (the browser sniffs the container).
 */
export const CAST_FORMATS = ["mp4", "webm", "mkv", "mov", "avi", "ts", "ogv", "mpg", "wmv", "flv", "other"] as const;
export type CastFormat = (typeof CAST_FORMATS)[number];

/** The file name the receiver serves a load under (the streaming worker takes its Content-Type from the extension). */
export const castFileName = (format: CastFormat): string => (format === "other" ? "video" : `video.${format}`);

/** What the receiver's media element is doing. */
export const MEDIA_STATES = ["loading", "playing", "paused", "buffering", "ended"] as const;
export type MediaState = (typeof MEDIA_STATES)[number];

/** Why the receiver could not play a load (from its media element's error, or the worker missing). */
export const RECEIVER_LOAD_FAILURES = ["unsupported", "decode", "network", "receiver"] as const;
export type ReceiverLoadFailure = (typeof RECEIVER_LOAD_FAILURES)[number];

export interface IceCandidateInit {
	candidate: string;
	sdpMid: string | null;
	sdpMLineIndex: number | null;
}

// ---------------------------------------------------------------- messages

/** Sender → receiver, on the namespace. `rtc` numbers a WebRTC attempt: stale answers and candidates are dropped. */
export type SenderSignal =
	| { t: "hello"; v: number }
	| { t: "offer"; rtc: number; sdp: string }
	| { t: "cand"; rtc: number; c: IceCandidateInit }
	| { t: "bye" };

/**
 * Receiver → sender, on the namespace. `hello.audioTracks`: the receiver's
 * browser has `HTMLMediaElement.audioTracks`, so it can play the audio track
 * the viewer picked (else the file's default plays).
 */
export type ReceiverSignal =
	| { t: "hello"; v: number; audioTracks?: boolean }
	| { t: "answer"; rtc: number; sdp: string }
	| { t: "cand"; rtc: number; c: IceCandidateInit };

/**
 * Sender → receiver, data-channel text. `id` is the load, `r` a read; `at`
 * in ms; `seq` numbers the commands (the machine's), and the receiver
 * echoes the last one it applied as `ack` in its statuses.
 */
export type SenderControl =
	/** `audio`: the track to play (null: the file's default). */
	| { t: "load"; id: number; size: number; format: CastFormat; at: number; rate: number; play: boolean; audio: AudioChoice | null; seq: number }
	/** Another audio track (null: the file's default). */
	| { t: "audio"; id: number; audio: AudioChoice | null; seq: number }
	| { t: "play"; id: number; seq: number }
	| { t: "pause"; id: number; seq: number }
	| { t: "seek"; id: number; at: number; seq: number }
	| { t: "rate"; id: number; rate: number; seq: number }
	/** The `length` bytes of read `r` follow as binary frames (`min(asked, size − offset)`). */
	| { t: "reply"; r: number; length: number }
	/** Read `r` failed (the page's file went away, too many reads…): no detail on the wire. */
	| { t: "fail"; r: number }
	| { t: "ping" }
	| { t: "bye" };

/** Receiver → sender, data-channel text. */
export type ReceiverControl =
	| { t: "read"; id: number; r: number; offset: number; length: number }
	| { t: "cancel"; r: number }
	/**
	 * `at`, `duration` in ms (duration null: not known yet; while "loading",
	 * `at` is the position asked for); `ack`: the last `seq` applied; `rate`:
	 * the playback rate in effect.
	 */
	| { t: "status"; id: number; state: MediaState; at: number; duration: number | null; ack: number; rate: number }
	| { t: "failed"; id: number; code: ReceiverLoadFailure }
	| { t: "ping" };

// ---------------------------------------------------------------- field checks

type Fields = Record<string, unknown>;

/** A JSON object of at most `max` characters, or null. */
function parseObject(raw: unknown, max: number): Fields | null {
	if (typeof raw !== "string" || raw.length === 0 || raw.length > max) return null;
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return null;
	}
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : null;
}

/** Exactly these keys (no more, none missing). */
function keys(m: Fields, expected: readonly string[]): boolean {
	const own = Object.keys(m);
	return own.length === expected.length && expected.every((k) => Object.hasOwn(m, k));
}

/** An id: integer 1 … 2³² − 1. */
export const isId = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_ID;
/** A count: safe integer `min` … `max`. */
const isCount = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
/** Milliseconds: integer, 0 … MAX_MS. */
const isMs = (v: unknown): v is number => isCount(v, 0, MAX_MS);
const isSeq = (v: unknown): v is number => isCount(v, 0, MAX_SEQ);
const isRate = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= MIN_RATE && v <= MAX_RATE;
const isOneOf = <T extends string>(v: unknown, set: readonly T[]): v is T => typeof v === "string" && (set as readonly string[]).includes(v);
const isSdp = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_SDP_CHARS && v.startsWith("v=0");

function candidate(v: unknown): IceCandidateInit | null {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
	const c = v as Fields;
	if (!keys(c, ["candidate", "sdpMid", "sdpMLineIndex"])) return null;
	if (typeof c.candidate !== "string" || c.candidate.length > MAX_CANDIDATE_CHARS) return null;
	// An empty candidate is the end-of-candidates marker; anything else is a candidate line.
	if (c.candidate !== "" && !/^candidate:/.test(c.candidate)) return null;
	if (c.sdpMid !== null && (typeof c.sdpMid !== "string" || c.sdpMid.length > 32)) return null;
	if (c.sdpMLineIndex !== null && !isCount(c.sdpMLineIndex, 0, 63)) return null;
	return { candidate: c.candidate, sdpMid: c.sdpMid as string | null, sdpMLineIndex: c.sdpMLineIndex as number | null };
}

// ---------------------------------------------------------------- signalling parsers

/** Read by the receiver: a message from a sender on the namespace. */
export function parseSenderSignal(raw: unknown): SenderSignal | null {
	const m = parseObject(raw, MAX_SIGNAL_CHARS);
	if (!m) return null;
	switch (m.t) {
		case "hello":
			return keys(m, ["t", "v"]) && isCount(m.v, 1, 1000) ? { t: "hello", v: m.v } : null;
		case "offer":
			return keys(m, ["t", "rtc", "sdp"]) && isId(m.rtc) && isSdp(m.sdp) ? { t: "offer", rtc: m.rtc, sdp: m.sdp } : null;
		case "cand": {
			if (!keys(m, ["t", "rtc", "c"]) || !isId(m.rtc)) return null;
			const c = candidate(m.c);
			return c ? { t: "cand", rtc: m.rtc, c } : null;
		}
		case "bye":
			return keys(m, ["t"]) ? { t: "bye" } : null;
		default:
			return null;
	}
}

/** Read by the sender: a message from the receiver on the namespace. */
export function parseReceiverSignal(raw: unknown): ReceiverSignal | null {
	const m = parseObject(raw, MAX_SIGNAL_CHARS);
	if (!m) return null;
	switch (m.t) {
		case "hello":
			// A receiver of protocol 1 said no more than its version (the version check turns it down).
			if (!isCount(m.v, 1, 1000)) return null;
			if (keys(m, ["t", "v"])) return { t: "hello", v: m.v, audioTracks: false };
			return keys(m, ["t", "v", "audioTracks"]) && typeof m.audioTracks === "boolean" ? { t: "hello", v: m.v, audioTracks: m.audioTracks } : null;
		case "answer":
			return keys(m, ["t", "rtc", "sdp"]) && isId(m.rtc) && isSdp(m.sdp) ? { t: "answer", rtc: m.rtc, sdp: m.sdp } : null;
		case "cand": {
			if (!keys(m, ["t", "rtc", "c"]) || !isId(m.rtc)) return null;
			const c = candidate(m.c);
			return c ? { t: "cand", rtc: m.rtc, c } : null;
		}
		default:
			return null;
	}
}

// ---------------------------------------------------------------- data-channel parsers

/** Read by the receiver: a text message from the sender on the data channel. */
export function parseSenderControl(raw: unknown): SenderControl | null {
	const m = parseObject(raw, MAX_CONTROL_CHARS);
	if (!m) return null;
	switch (m.t) {
		case "load": {
			if (!keys(m, ["t", "id", "size", "format", "at", "rate", "play", "audio", "seq"])) return null;
			if (!isId(m.id) || !isCount(m.size, 1, Number.MAX_SAFE_INTEGER) || !isOneOf(m.format, CAST_FORMATS)) return null;
			if (!isMs(m.at) || !isRate(m.rate) || typeof m.play !== "boolean" || !isSeq(m.seq)) return null;
			const audio = m.audio === null ? null : audioChoice(m.audio);
			if (m.audio !== null && !audio) return null;
			return { t: "load", id: m.id, size: m.size, format: m.format, at: m.at, rate: m.rate, play: m.play, audio, seq: m.seq };
		}
		case "audio": {
			if (!keys(m, ["t", "id", "audio", "seq"]) || !isId(m.id) || !isSeq(m.seq)) return null;
			const audio = m.audio === null ? null : audioChoice(m.audio);
			if (m.audio !== null && !audio) return null;
			return { t: "audio", id: m.id, audio, seq: m.seq };
		}
		case "play":
		case "pause":
			return keys(m, ["t", "id", "seq"]) && isId(m.id) && isSeq(m.seq) ? { t: m.t, id: m.id, seq: m.seq } : null;
		case "seek":
			return keys(m, ["t", "id", "at", "seq"]) && isId(m.id) && isMs(m.at) && isSeq(m.seq) ? { t: "seek", id: m.id, at: m.at, seq: m.seq } : null;
		case "rate":
			return keys(m, ["t", "id", "rate", "seq"]) && isId(m.id) && isRate(m.rate) && isSeq(m.seq) ? { t: "rate", id: m.id, rate: m.rate, seq: m.seq } : null;
		case "reply":
			return keys(m, ["t", "r", "length"]) && isId(m.r) && isCount(m.length, 0, MAX_READ) ? { t: "reply", r: m.r, length: m.length } : null;
		case "fail":
			return keys(m, ["t", "r"]) && isId(m.r) ? { t: "fail", r: m.r } : null;
		case "ping":
		case "bye":
			return keys(m, ["t"]) ? { t: m.t } : null;
		default:
			return null;
	}
}

/** Read by the sender: a text message from the receiver on the data channel. */
export function parseReceiverControl(raw: unknown): ReceiverControl | null {
	const m = parseObject(raw, MAX_CONTROL_CHARS);
	if (!m) return null;
	switch (m.t) {
		case "read":
			if (!keys(m, ["t", "id", "r", "offset", "length"]) || !isId(m.id) || !isId(m.r)) return null;
			if (!isCount(m.offset, 0, Number.MAX_SAFE_INTEGER) || !isCount(m.length, 1, MAX_READ)) return null;
			return { t: "read", id: m.id, r: m.r, offset: m.offset, length: m.length };
		case "cancel":
			return keys(m, ["t", "r"]) && isId(m.r) ? { t: "cancel", r: m.r } : null;
		case "status":
			if (!keys(m, ["t", "id", "state", "at", "duration", "ack", "rate"]) || !isId(m.id) || !isOneOf(m.state, MEDIA_STATES)) return null;
			if (!isMs(m.at) || (m.duration !== null && !isMs(m.duration)) || !isSeq(m.ack) || !isRate(m.rate)) return null;
			return { t: "status", id: m.id, state: m.state, at: m.at, duration: m.duration as number | null, ack: m.ack, rate: m.rate };
		case "failed":
			return keys(m, ["t", "id", "code"]) && isId(m.id) && isOneOf(m.code, RECEIVER_LOAD_FAILURES) ? { t: "failed", id: m.id, code: m.code } : null;
		case "ping":
			return keys(m, ["t"]) ? { t: "ping" } : null;
		default:
			return null;
	}
}

/** Serialize a message for the wire (the parsers are the only way back). */
export const encode = (m: SenderSignal | ReceiverSignal | SenderControl | ReceiverControl): string => JSON.stringify(m);

// ---------------------------------------------------------------- binary frames

/** A frame of `payload` bytes for read `r`; the caller fills `frame.subarray(FRAME_HEADER)`. */
export function frameFor(r: number, payload: number): Uint8Array<ArrayBuffer> {
	const frame = new Uint8Array(FRAME_HEADER + payload);
	new DataView(frame.buffer).setUint32(0, r);
	return frame;
}

/** A binary frame from the sender: its read id and bytes (1 … MAX_FRAME_PAYLOAD), or null. */
export function parseFrame(data: unknown): { r: number; payload: Uint8Array } | null {
	if (!(data instanceof ArrayBuffer)) return null;
	if (data.byteLength <= FRAME_HEADER || data.byteLength > FRAME_HEADER + MAX_FRAME_PAYLOAD) return null;
	const r = new DataView(data).getUint32(0);
	if (r === 0) return null;
	return { r, payload: new Uint8Array(data, FRAME_HEADER) };
}
