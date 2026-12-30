import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { ffmpegFormat, isFfmpegFormat, openDemuxer } from "./ffmpeg-format.mjs";

const clip = readFileSync(new URL("../../../tools/e2e/fixtures/clip.wmv", import.meta.url));
const END = -1048576;
const CODES = { type: 5, resource: 7, NONE: -1n, END, INVALID: -2, UNSUPPORTED: -1 };

let module;
beforeAll(async () => {
	module = await WebAssembly.compile(readFileSync(new URL("../codecs/demux/demux.wasm", import.meta.url)));
});

/** What the demuxer uses of libmedia's IOReader: `chunk` bytes at a time, later. */
class Reader {
	at = 0;
	have = 0;
	error = 0;
	reads = 0;
	constructor(data, chunk = 32 * 1024) {
		this.data = data;
		this.chunk = chunk;
	}
	async fileSize() {
		return BigInt(this.data.length);
	}
	async seek(position) {
		this.at = Number(position);
		this.have = 0;
	}
	remainingLength() {
		return this.have;
	}
	async flush() {
		this.reads++;
		await new Promise((r) => setImmediate(r));
		if (this.broken) this.error = this.broken;
		else if (this.at >= this.data.length) this.error = END;
		if (this.error) throw new Error("IOReader error");
		this.have = Math.min(this.chunk, this.data.length - this.at);
	}
	async readBuffer(length) {
		const bytes = this.data.slice(this.at, this.at + length);
		this.at += length;
		this.have -= length;
		return bytes;
	}
}

async function open(data, chunk, opener = openDemuxer) {
	const asked = [];
	const packets = [];
	const Format = ffmpegFormat(class {}, opener, { copyOf: (b) => b, write: (_, data, packet) => packets.push({ ...packet, data }) }, CODES);
	const format = new Format();
	const io = new Reader(data, chunk);
	const streams = [];
	const context = {
		ioReader: io,
		getDecoderResource: async (type, id) => (asked.push([type, id]), { module }),
		createStream() {
			const codecpar = { flags: 0, chLayout: { u: {} }, sampleAspectRatio: {}, framerate: {} };
			streams.push({ index: streams.length, codecpar, timeBase: {}, metadata: {} });
			return streams.at(-1);
		},
	};
	const ret = await format.readHeader(context);
	const read = async () => ((await format.readAVPacket(context, 0)) === 0 ? packets.at(-1) : null);
	return { format, context, io, streams, asked, ret, read };
}

const VIDEO = 0;
const seconds = (packet) => (Number(packet.pts) * packet.num) / packet.den;

describe("isFfmpegFormat", () => {
	it("knows ASF, RealMedia, Ogg and MXF by their first bytes", () => {
		const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
		expect(isFfmpegFormat(clip)).toBe(true);
		for (const magic of [".RMF", ".REC", "OggS", "\x06\x0e\x2b\x34"]) expect(isFfmpegFormat(ascii(magic)), magic).toBe(true);
		for (const magic of ["RIFF", "\x1a\x45\xdf\xa3", "\0\0\0\x20", "FLV\x01", ""]) expect(isFfmpegFormat(ascii(magic)), magic).toBe(false);
	});
});

describe("the FFmpeg demuxer", () => {
	it("needs nothing from outside itself", async () => {
		const source = `export default [${isFfmpegFormat}, ${openDemuxer}, ${ffmpegFormat}]`;
		const { default: injected } = await import(`data:text/javascript,${encodeURIComponent(source)}`);
		expect(injected[0](clip)).toBe(true);
		const demuxer = await injected[1](module, async (at, length) => clip.subarray(at, at + length));
		expect(await demuxer.call("demux_open", BigInt(clip.length))).toBe(0);
	});

	it("describes the streams of a WMV", async () => {
		const { ret, streams, asked, format } = await open(clip);
		expect(ret).toBe(0);
		expect(asked).toEqual([[1, CODES.resource]]);
		expect(format.getAnalyzeStreamsCount()).toBe(2);
		const [picture, sound] = [0, 1].map((type) => streams.find((s) => s.codecpar.codecType === type));
		expect(picture.codecpar).toMatchObject({ codecId: 18, width: 320, height: 180, extradataSize: 4 });
		expect(sound.codecpar).toMatchObject({ codecId: 86024, sampleRate: 44100, chLayout: { nbChannels: 2 }, bitrate: 48000n });
		expect(sound.codecpar.blockAlign).toBeGreaterThan(0);
		for (const s of streams) expect(Number(s.duration) * (s.timeBase.num / s.timeBase.den)).toBeCloseTo(16, 0);
	});

	it("marks ASF's times as times of decoding", async () => {
		const { streams } = await open(clip);
		expect(streams.map((s) => s.codecpar.flags)).toEqual(streams.map((s) => (s.codecpar.codecType === VIDEO ? 2 : 0)));
	});

	it("knows an MXF without times of display by its first picture", async () => {
		const pictures = async (kind, ...times) => {
			const stream = [0, 27, 0, 0, 0, -1, 0, 0, 0, -1, -1, 320, 240, 1, 1, 25, 1, 0, 0, 0, 0, 0, 1, 25, 0, 100, 0, 0, 0, 0, kind].map(BigInt);
			let info = [];
			let next = 0;
			const demuxer = {
				async call(name) {
					if (name !== "demux_read") return 0;
					if (next === times.length) return -1;
					info = [0n, ...times[next], 1n, next === 0 ? 1n : 0n, 0n, 1n, 0n];
					next++;
					return 0;
				},
				now(name) {
					if (name === "demux_stream") info = stream;
					return 1;
				},
				info: () => info,
				bytes: (_, size) => new Uint8Array(Number(size)),
				text: () => "",
			};
			const { streams, read } = await open(new Uint8Array(8), 8, async () => demuxer);
			const given = [];
			for (let p = await read(); p; p = await read()) given.push([p.pts, p.dts].map(Number));
			return [streams[0].codecpar.flags, given];
		};
		const [same, right] = [[[0n, 0n], [1n, 1n], [2n, -(2n ** 63n)]], [[0n, -1n], [3n, 0n], [1n, 1n]]];
		expect(await pictures(2, ...same)).toEqual([2, [[0, 0], [1, 1], [2, 2]]]);
		expect(await pictures(2, ...right)).toEqual([0, [[0, -1], [3, 0], [1, 1]]]);
		expect(await pictures(0, ...same)).toEqual([0, [[0, 0], [1, 1], [2, 2]]]);
	});

	it("reads every packet, whatever the size of the reads", async () => {
		const all = [];
		for (const chunk of [1000, 32 * 1024, clip.length]) {
			const { read } = await open(clip, chunk);
			const packets = [];
			for (let p = await read(); p; p = await read()) packets.push([p.stream, p.pts, p.data.length]);
			all.push(packets);
		}
		expect(all[0].filter(([stream]) => stream === all[0].find(([, , size]) => size > 2000)[0])).toHaveLength(400);
		expect(all[1]).toEqual(all[0]);
		expect(all[2]).toEqual(all[0]);
	});

	it("seeks to the key frame before the moment, back to the start, and on after the end", async () => {
		const { format, context, streams, read } = await open(clip);
		const picture = streams.find((s) => s.codecpar.codecType === VIDEO);
		const landing = async (s) => {
			expect(await format.seek(context, picture, BigInt(s * picture.timeBase.den), 0)).toBe(0n);
			for (let p = await read(); p; p = await read()) if (p.stream === picture.index) return p;
		};
		for (const [to, key] of [[9, 8], [15.5, 14], [3, 2]]) {
			const packet = await landing(to);
			expect(packet.flags & 1).toBe(1);
			expect(seconds(packet)).toBeGreaterThan(key - 0.2);
			expect(seconds(packet)).toBeLessThanOrEqual(to);
		}
		while (await read());
		expect(seconds(await landing(0))).toBeLessThan(0.2);
	});

	it("doesn't seek by bytes", async () => {
		const { format, context, streams } = await open(clip);
		expect(await format.seek(context, streams[0], 1000n, 2)).toBe(-1n);
	});

	it("turns down what it can't open, and survives a file cut or damaged", async () => {
		expect((await open(new Uint8Array(5000).fill(7))).ret).toBe(-1);
		expect((await open(clip.subarray(0, 40))).ret).toBeLessThan(0);
		const cut = await open(clip.subarray(0, 60_000));
		expect(cut.ret).toBe(0);
		let packets = 0;
		while (await cut.read()) packets++;
		expect(packets).toBeGreaterThan(20);
		const damaged = Uint8Array.from(clip);
		for (let i = 6000; i < damaged.length; i += 997) damaged[i] ^= 0x55;
		const { read } = await open(damaged);
		while (await read());
	});

	it("turns down a protected file", async () => {
		const type = Buffer.from([0xfb, 0xb3, 0x11, 0x22, 0x23, 0xbd, 0xd2, 0x11, 0xb4, 0xb7, 0x00, 0xa0, 0xc9, 0x55, 0xfc, 0x6e]);
		const text = (s) => [...Buffer.from(new Uint32Array([s.length]).buffer), ...Buffer.from(s)];
		const body = Buffer.from([...text("key"), ...text("DRM\0"), ...text("id\0"), ...text("url\0")]);
		const size = Buffer.alloc(8);
		size.writeBigUInt64LE(BigInt(24 + body.length));
		const object = Buffer.concat([type, size, body]);
		const head = Buffer.from(clip.subarray(0, 30));
		head.writeBigUInt64LE(head.readBigUInt64LE(16) + BigInt(object.length), 16);
		head.writeUInt32LE(head.readUInt32LE(24) + 1, 24);
		expect((await open(Buffer.concat([head, object, clip.subarray(30)]))).ret).toBe(-1);
	});

	it("passes on why a read failed", async () => {
		const { io, read, format, context } = await open(clip);
		io.broken = -1048572;
		while (await read());
		expect(await format.readAVPacket(context, 0)).toBe(-1048572);
	});
});
