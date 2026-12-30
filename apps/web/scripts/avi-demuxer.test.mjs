import { describe, expect, it } from "vitest";
import { audioFrameSplitter, readAviPacket, seekAvi } from "./avi-demuxer.mjs";

const AC3 = 86019;
const MP3 = 86017;
const DTS = 86020;

/** AC3 at 48 kHz, 192 kbit/s: 768 bytes a frame, the payload telling frames apart. */
function ac3Frame(n) {
	const f = new Uint8Array(768).fill(n + 1);
	f.set([0x0b, 0x77, 0, 0, 20, 8 << 3]);
	return f;
}
/** MPEG-1 layer 3, 128 kbit/s at 44.1 kHz: 417 bytes, 418 with padding. */
function mp3Frame(n) {
	const padding = n % 2;
	const f = new Uint8Array(417 + padding).fill(n + 1);
	f.set([0xff, 0xfb, 0x90 | (padding << 1), 0]);
	return f;
}
function dtsFrame(n) {
	const size = 1006;
	const f = new Uint8Array(size).fill(n + 1);
	f.set([0x7f, 0xfe, 0x80, 0x01, 0xfc, 0x3c | ((size - 1) >> 12), ((size - 1) >> 4) & 255, ((size - 1) & 15) << 4]);
	return f;
}
function join(parts) {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}
const frames = (make, count) => Array.from({ length: count }, (_, n) => make(n));

/** Feeds `bytes` in chunks of `size`, timed in bytes as constant-bitrate tracks are. */
function split(codecId, bytes, size, from = 0) {
	const splitter = audioFrameSplitter(codecId);
	const out = [];
	for (let at = from; at < bytes.length; at += size) {
		const chunk = bytes.slice(at, at + size);
		out.push(...splitter.push(chunk, at, chunk.length));
	}
	return out;
}

describe("audioFrameSplitter", () => {
	it.each([
		["AC3", AC3, ac3Frame],
		["MP3", MP3, mp3Frame],
		["DTS", DTS, dtsFrame],
	])("puts %s frames split across chunks back together, each with its own time", (_, codecId, make) => {
		const whole = frames(make, 12);
		const bytes = join(whole);
		for (const size of [100, 417, 960, 1536, 5000]) {
			const out = split(codecId, bytes, size);
			expect(out.map((f) => f.data), `chunks of ${size}`).toEqual(whole);
			let at = 0;
			for (const f of out) {
				expect(f.start).toBe(at);
				at += f.data.length;
			}
		}
	});

	it("gives a chunk that is one whole frame straight back", () => {
		const frame = ac3Frame(0);
		expect(audioFrameSplitter(AC3).push(frame, 96, 1)).toEqual([{ data: frame, start: 96 }]);
	});

	it("starts at the first whole frame when it enters the track in the middle of one (after a seek)", () => {
		const whole = frames(ac3Frame, 6);
		const out = split(AC3, join(whole), 960, 300);
		expect(out.map((f) => f.data)).toEqual(whole.slice(1));
		expect(out[0].start).toBe(768);
	});

	it("doesn't take a sync word inside a frame for a frame", () => {
		const whole = frames(ac3Frame, 4);
		whole[0].set([0x0b, 0x77, 0, 0, 20, 8 << 3], 400);
		expect(split(AC3, join(whole), 960, 200).map((f) => f.data)).toEqual(whole.slice(1));
	});

	it("finds the frames again after damaged bytes", () => {
		const whole = frames(ac3Frame, 6);
		const out = split(AC3, join([...whole.slice(0, 2), new Uint8Array(333).fill(9), ...whole.slice(2)]), 960);
		expect(out.map((f) => f.data)).toEqual(whole);
	});

	it("leaves a track with no frames in it as it is", () => {
		const noise = new Uint8Array(80 * 1024).fill(7);
		const out = split(AC3, noise, 1024);
		expect(join(out.map((f) => f.data))).toEqual(noise);
		expect(out.every((f) => f.data.length === 1024)).toBe(true);
		const short = audioFrameSplitter(AC3);
		expect(short.push(noise.slice(0, 500), 0, 500)).toEqual([]);
		expect(short.end().map((f) => f.data.length)).toEqual([500]);
	});

	it("is only for codecs whose frames can be found", () => {
		expect(audioFrameSplitter(65536)).toBeNull();
		expect(audioFrameSplitter(86018)).toBeNull();
	});
});

/** A stand-in for libmedia's demuxer: `file` is the chunks in file order, one position unit each. */
function fakeAvi(file, streams) {
	const packet = 1000;
	const heap = new Map();
	const memory = {
		int32: (p) => heap.get(p) ?? 0,
		int64: (p) => heap.get(p) ?? -1n,
		setInt32: (p, v) => heap.set(p, v),
		setInt64: (p, v) => heap.set(p, v),
		data: (p) => heap.get(`data${p}`),
		setData: (p, d) => heap.set(`data${p}`, d),
	};
	let at = 0;
	const io = { getPos: () => BigInt(at), seek: async (pos) => void (at = Number(pos)) };
	const format = { streams, ioReader: io };
	const demuxer = {
		context: {},
		getDuration: (track, size) => (track.dwSampleSize ? BigInt(size) : 1n),
		async readAVPacket_(_, p) {
			const chunk = file[at];
			if (!chunk) return -1048576;
			const track = streams[chunk.stream].privData;
			const time = track.currentDts / BigInt(track.dwSampleSize || 1);
			memory.setInt32(p + 32, chunk.stream);
			memory.setInt64(p + 8, time);
			memory.setInt64(p + 16, time);
			memory.setInt64(p + 56, BigInt(at));
			memory.setData(p, chunk.data);
			track.currentDts += demuxer.getDuration(track, chunk.data.length);
			at++;
			return 0;
		},
	};
	const read = async () => {
		heap.clear();
		const code = await readAviPacket(demuxer, format, packet, audioFrameSplitter, memory);
		return code < 0 ? null : { stream: memory.int32(packet + 32), time: Number(memory.int64(packet + 16)), key: memory.int32(packet + 36) === 1, data: memory.data(packet) };
	};
	const seek = (stream, time) =>
		seekAvi(demuxer, format, streams[stream], BigInt(time), 0, (t, from, to) => (t * BigInt(from.num) * BigInt(to.den)) / (BigInt(from.den) * BigInt(to.num)), -1);
	return { read, seek };
}

/** One second of video a chunk, a keyframe every second one; audio of 100 bytes/s in samples of 4 bytes, stored 2 s early. */
function preloaded(audioCodec = 65536) {
	const file = [];
	const video = { index: 0, codecpar: { codecType: 0, codecId: 12 }, timeBase: { num: 1, den: 1 }, privData: { currentDts: 0n, dwSampleSize: 0, samples: [] } };
	const audio = { index: 1, codecpar: { codecType: 1, codecId: audioCodec }, timeBase: { num: 1, den: 25 }, privData: { currentDts: 0n, dwSampleSize: 4, samples: [] } };
	const put = (stream, second) => {
		const data = new Uint8Array(100).fill(second);
		const { samples } = [video, audio][stream].privData;
		samples.push({ pos: BigInt(file.length), size: 100, key: stream === 1 || second % 2 === 0, dts: BigInt(stream === 1 ? second * 100 : second) });
		file.push({ stream, data });
	};
	put(1, 0);
	put(1, 1);
	for (let s = 0; s < 10; s++) {
		put(1, s + 2);
		put(0, s);
	}
	return fakeAvi(file, [video, audio]);
}

describe("seekAvi and readAviPacket", () => {
	it("starts every track at the time asked for, whatever comes before it in the file", async () => {
		const avi = preloaded();
		await avi.seek(0, 7);
		const seen = [];
		for (let p = await avi.read(); p; p = await avi.read()) seen.push(p);
		const video = seen.filter((p) => p.stream === 0);
		const audio = seen.filter((p) => p.stream === 1);
		expect(video.map((p) => [p.time, p.data[0]])).toEqual([6, 7, 8, 9].map((s) => [s, s]));
		expect(video[0].key).toBe(true);
		expect(audio[0]).toMatchObject({ time: 6 * 25 });
		expect(audio.map((p) => p.time / 25)).toEqual(audio.map((p) => p.data[0]));
	});

	it("answers that it can't seek without an index", async () => {
		const track = { index: 0, codecpar: { codecType: 0, codecId: 12 }, timeBase: { num: 1, den: 1 }, privData: { currentDts: 0n, dwSampleSize: 0 } };
		expect(await fakeAvi([], [track]).seek(0, 3)).toBe(-1n);
	});

	it("gives split audio out one frame at a time, with nothing left behind at the end of the file", async () => {
		const whole = frames(ac3Frame, 5);
		const bytes = join(whole);
		const file = [];
		for (let at = 0; at < bytes.length; at += 960) file.push({ stream: 0, data: bytes.slice(at, at + 960) });
		const track = { index: 0, codecpar: { codecType: 1, codecId: AC3 }, timeBase: { num: 1, den: 24_000 }, privData: { currentDts: 0n, dwSampleSize: 1 } };
		const avi = fakeAvi(file, [track]);
		const seen = [];
		for (let p = await avi.read(); p; p = await avi.read()) seen.push(p);
		expect(seen.map((p) => p.data)).toEqual(whole);
		expect(seen.map((p) => p.time)).toEqual([0, 768, 1536, 2304, 3072]);
	});
});

describe("injected as source", () => {
	it("needs nothing from outside", async () => {
		const source = `export default [${audioFrameSplitter}, ${readAviPacket}, ${seekAvi}]`;
		const { default: injected } = await import(`data:text/javascript,${encodeURIComponent(source)}`);
		const frame = ac3Frame(0);
		expect(injected[0](AC3).push(frame, 0, 1)).toEqual([{ data: frame, start: 0 }]);
		expect(injected.map((f) => f.name)).toEqual(["audioFrameSplitter", "readAviPacket", "seekAvi"]);
	});
});
