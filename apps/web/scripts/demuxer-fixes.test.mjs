import { describe, expect, it } from "vitest";
import * as fixes from "./demuxer-fixes.mjs";

const {
	completePacket,
	completeTrack,
	hasRecoveryPoint,
	indexPcmChunk,
	isAc3Core,
	isBluRay,
	isMpegAudioHeader,
	movPcmFormat,
	pictureTimes,
	readMovSoundBox,
	readSoundHeader,
	readWaveFormat,
	splitTrueHd,
	tsStreamType,
	tsSubtitlePids,
	tsTrack,
	vc1Headers,
} = fixes;

const ascii = (text) => [...text].map((c) => c.charCodeAt(0));
const bytes = (...parts) => new Uint8Array(parts.flatMap((p) => (typeof p === "number" ? [p] : [...p])));
const le16 = (n) => [n & 255, (n >> 8) & 255];
const le32 = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const codecpar = (more = {}) => ({ codecId: 0, codecTag: 0, sampleRate: 48000, bitsPerCodedSample: 0, bitrate: 0n, blockAlign: 0, chLayout: { nbChannels: 2 }, ...more });

describe("injected functions", () => {
	it("need nothing from outside themselves", () => {
		const names = Object.keys(fixes);
		for (const [name, fn] of Object.entries(fixes)) {
			const source = String(fn);
			for (const other of names) if (other !== name) expect(source, `${name} uses ${other}`).not.toMatch(new RegExp(`\\b${other}\\(`));
		}
	});

	it("still work once injected as source", async () => {
		const { default: injected } = await import(`data:text/javascript,${encodeURIComponent(`export default (${pictureTimes})`)}`);
		expect(injected([picture(0, 1)], { pts: 0n, dts: 0n }, { pts: 3600n, dts: 3600n })).toHaveLength(1);
	});
});

describe("Matroska tracks", () => {
	it("gives ALAC the box its decoder reads", () => {
		const track = { codecId: "A_ALAC", codecPrivate: { data: new Uint8Array(24).fill(7) } };
		completeTrack(track, codecpar());
		const { data, size } = track.codecPrivate;
		expect([...data.subarray(0, 13)]).toEqual([0, 0, 0, 36, ...ascii("alac"), 0, 0, 0, 0, 7]);
		expect(size).toBe(36n);
	});

	it("writes the TTA header Matroska leaves out", () => {
		const track = { codecId: "A_TTA1" };
		completeTrack(track, codecpar({ sampleRate: 44100, bitsPerCodedSample: 24 }), { duration: 10_000, timestampScale: 1_000_000 });
		const view = new DataView(track.codecPrivate.data.buffer);
		expect(String.fromCharCode(...track.codecPrivate.data.subarray(0, 4))).toBe("TTA1");
		expect([4, 6, 8].map((at) => view.getUint16(at, true))).toEqual([1, 2, 24]);
		expect([10, 14].map((at) => view.getUint32(at, true))).toEqual([44100, 441_000]);
	});

	it("tells ProRes flavours apart, and leaves other tracks and odd sizes alone", () => {
		const par = codecpar();
		completeTrack({ codecId: "V_PRORES", codecPrivate: { data: bytes(ascii("apch")) } }, par);
		expect(par.codecTag).toBe(0x68637061);
		for (const track of [{ codecId: "A_ALAC", codecPrivate: { data: new Uint8Array(5) } }, { codecId: "A_AAC" }, { codecId: "V_PRORES" }]) {
			const before = track.codecPrivate;
			completeTrack(track, codecpar());
			expect(track.codecPrivate).toBe(before);
		}
	});
});

describe("Windows sound headers", () => {
	const header = (tag, bits, extra = []) => bytes(le16(tag), le16(6), le32(44100), le32(16_000), le16(2230), le16(bits), extra);

	it("reads the codec, channels and rate", () => {
		const par = codecpar();
		expect(readWaveFormat(par, header(0x161, 16, le16(10)), { 0x161: 86024 })).toBe(18);
		expect(par).toMatchObject({ codecId: 86024, codecTag: 0x161, sampleRate: 44100, bitrate: 128_000n, blockAlign: 2230, chLayout: { nbChannels: 6 } });
	});

	it("names PCM by its bits, also behind WAVE_FORMAT_EXTENSIBLE", () => {
		for (const [tag, bits, id] of [[1, 8, 65541], [1, 16, 65536], [1, 24, 65548], [3, 32, 65557], [1, 12, 0]]) {
			const par = codecpar();
			readWaveFormat(par, header(tag, bits), {});
			expect(par.codecId, `${tag}/${bits}`).toBe(id);
		}
		const par = codecpar();
		expect(readWaveFormat(par, header(0xfffe, 24, [...le16(22), 0, 0, 0, 0, 0, 0, ...le16(1), ...new Array(14).fill(0)]), {})).toBe(40);
		expect(par.codecId).toBe(65548);
	});

	it("ignores one that is missing or cut short", () => {
		const par = codecpar();
		expect(readWaveFormat(par, undefined, {})).toBe(0);
		expect(readWaveFormat(par, new Uint8Array(15), {})).toBe(0);
		expect(par).toEqual(codecpar());
	});
});

describe("Matroska packets", () => {
	it("gives ProRes frames their header once", () => {
		const frame = completePacket(147, new Uint8Array(20).fill(5));
		expect([...frame.subarray(0, 9)]).toEqual([0, 0, 0, 28, ...ascii("icpf"), 5]);
		expect(completePacket(147, frame)).toBe(frame);
	});

	it("gives each WavPack block its header", () => {
		const [single, first, last] = [0x1800, 0x0800, 0x1000];
		const one = completePacket(86041, bytes(le32(480), le32(single), le32(99), [1, 2, 3, 4]), bytes(0x10, 4));
		const view = new DataView(one.buffer);
		expect(String.fromCharCode(...one.subarray(0, 4))).toBe("wvpk");
		expect([4, 20, 24, 28].map((at) => view.getUint32(at, true))).toEqual([28, 480, single, 99]);
		expect([...one.subarray(32)]).toEqual([1, 2, 3, 4]);
		const two = completePacket(86041, bytes(le32(480), le32(first), le32(1), le32(2), [7, 8], le32(last), le32(2), le32(1), [9]));
		expect(two).toHaveLength(32 + 2 + 32 + 1);
		expect([...two.subarray(32, 34), two[66]]).toEqual([7, 8, 9]);
	});

	it("doesn't read past a broken WavPack block", () => {
		expect(completePacket(86041, bytes(le32(480), le32(0), le32(1), le32(0xffffff), [1]))).toHaveLength(0);
		const short = new Uint8Array(6);
		expect(completePacket(86041, short)).toBe(short);
	});
});

describe("QuickTime sound", () => {
	const reader = (data) => ({ skipped: 0, readBuffer: async (n) => data.subarray(0, n), skip: async function (n) { this.skipped = n; } });
	const pcm = (format, bits, more = {}) => {
		const par = codecpar({ bitsPerCodedSample: bits });
		const track = { format: ascii(format).reduce((n, c) => ((n << 8) | c) >>> 0, 0), ...more };
		movPcmFormat(par, track);
		return [par.codecId, track.pcmBytes];
	};

	it("reads the byte order and the ALAC data", async () => {
		const stream = { privData: {} };
		await readMovSoundBox(reader(bytes(0, 1)), stream, 0x656e6461, 2);
		await readMovSoundBox(reader(new Uint8Array(28).fill(3)), stream, 0x616c6163, 28);
		expect(stream.privData.littleEndian).toBe(true);
		expect([...stream.privData.alac.subarray(0, 9)]).toEqual([0, 0, 0, 36, ...ascii("alac"), 3]);
	});

	it("skips a box that is too large to be one", async () => {
		const io = reader(new Uint8Array(0));
		const stream = { privData: {} };
		await readMovSoundBox(io, stream, 0x616c6163, 1_000_000);
		expect(io.skipped).toBe(1_000_000);
		expect(stream.privData).toEqual({});
	});

	it("names PCM by its entry", () => {
		expect(pcm("sowt", 16)).toEqual([65536, 4]);
		expect(pcm("twos", 16)).toEqual([65537, 4]);
		expect(pcm("raw ", 8)).toEqual([65541, 2]);
		expect(pcm("in24", 16)).toEqual([65549, 6]);
		expect(pcm("in24", 16, { littleEndian: true })).toEqual([65548, 6]);
		expect(pcm("fl32", 16, { littleEndian: true })).toEqual([65557, 8]);
		expect(pcm("alaw", 16)).toEqual([65543, 2]);
		expect(pcm("lpcm", 32, { lpcmFlags: 1 })).toEqual([65557, 8]);
		expect(pcm("lpcm", 24, { lpcmFlags: 2 | 4 })).toEqual([65549, 6]);
	});

	it("leaves compressed sound and impossible sizes alone", () => {
		expect(pcm("mp4a", 16)).toEqual([0, undefined]);
		expect(pcm("sowt", 13)).toEqual([0, undefined]);
	});

	it("cuts a chunk of samples into packets", () => {
		const index = [];
		expect(indexPcmChunk(index, { pos: 100n, dts: 10n, samples: 2500, bytes: 4, delta: 1 })).toBe(2510n);
		expect(index.map(({ pos, dts, size }) => [pos, dts, size])).toEqual([[100n, 10n, 4096], [4196n, 1034n, 4096], [8292n, 2058n, 1808]]);
	});
});

describe("MPEG-TS tracks", () => {
	const registered = (name) => [{ tag: 5, buffer: bytes(ascii(name)) }];

	it("knows a Blu-ray by its registration", () => {
		expect(isBluRay(bytes(5, 4, ascii("HDMV")))).toBe(true);
		expect(isBluRay(bytes(9, 1, 0, 5, 4, ascii("HDMV")))).toBe(true);
		expect(isBluRay(bytes(5, 4, ascii("CUEI")))).toBe(false);
		expect(isBluRay(new Uint8Array([5, 200]))).toBe(false);
	});

	it("reads types Blu-ray gives another meaning only on a Blu-ray", () => {
		expect([128, 134, 161, 131].map((t) => tsStreamType(t, [], true))).toEqual([4224, 130, 135, 131]);
		expect([128, 134, 27].map((t) => tsStreamType(t, [], false))).toEqual([128, 134, 27]);
	});

	it("reads DVB's descriptors and registrations of private data", () => {
		expect([0x6a, 0x7a, 0x7b].map((tag) => tsStreamType(6, [{ tag }], false))).toEqual([129, 135, 130]);
		expect(["AC-3", "DTS2", "HEVC", "Opus"].map((n) => tsStreamType(6, registered(n), false))).toEqual([129, 130, 36, 6]);
		expect(tsStreamType(6, [{ tag: 5, buffer: new Uint8Array(2) }, { tag: 5 }], false)).toBe(6);
	});

	it("names DVB's and Blu-ray's subtitles, which exist before their first packet", () => {
		expect(tsStreamType(6, [{ tag: 0x59 }], false)).toBe(4225);
		expect(tsStreamType(144, [], true)).toBe(144);
		expect(tsSubtitlePids({ pid2StreamType: new Map([[256, 27], [4608, 144], [257, 129], [300, 4225]]) })).toEqual([4608, 300]);
	});

	it("reads a track's language, and a DVB subtitle's own pages", () => {
		const text = (s, ...rest) => Uint8Array.of(...ascii(s), ...rest);
		expect(tsTrack([{ tag: 0x0a, buffer: text("ENG", 0) }])).toEqual({ language: "eng", pages: null });
		expect(tsTrack([{ tag: 0x59, buffer: text("fra", 0x10, 0, 2, 0, 3) }])).toEqual({ language: "fra", pages: Uint8Array.of(0, 2, 0, 3, 0x10) });
		for (const none of [undefined, [], [{ tag: 0x0a }], [{ tag: 0x0a, buffer: text("\0\0\0", 0) }], [{ tag: 0x59, buffer: text("f") }]]) {
			expect(tsTrack(none)).toEqual({ language: null, pages: null });
		}
	});

	it("tells the AC3 copy inside a TrueHD track", () => {
		const pes = (id) => bytes(0, 0, 1, 0xfd, 0, 0, 0x80, 0x81, 8, [0, 0, 0, 0, 0], [0x0f, 0x81, id], [1, 2]);
		expect(isAc3Core(pes(0x76))).toBe(true);
		expect(isAc3Core(pes(0x72))).toBe(false);
		expect(isAc3Core(new Uint8Array(4))).toBe(false);
		expect(isAc3Core(undefined)).toBe(false);
	});
});

describe("hasRecoveryPoint", () => {
	it("finds the message wherever it is in the unit", () => {
		expect(hasRecoveryPoint(bytes(6, 6, 1, 0x84, 0x80))).toBe(true);
		expect(hasRecoveryPoint(bytes(6, [0, 1, 0xc0], [1, 1, 0x32], [6, 1, 0xc4], 0x80))).toBe(true);
		expect(hasRecoveryPoint(bytes(6, [5, 255, 1], new Uint8Array(256), [6, 1, 0xc4], 0x80))).toBe(true);
	});

	it("isn't taken in by other messages, or cut ones", () => {
		expect(hasRecoveryPoint(bytes(6, [5, 3, 6, 1, 6], 0x80))).toBe(false);
		for (const unit of [[], [6], [6, 0], [6, 0, 200, 1], [6, 255, 255, 255]]) expect(hasRecoveryPoint(bytes(unit))).toBe(false);
	});
});

describe("sound headers", () => {
	const read = (codecId, data) => {
		const par = codecpar({ codecId, sampleRate: 0, chLayout: { nbChannels: 0 } });
		readSoundHeader(par, data);
		return [par.sampleRate, par.chLayout.nbChannels, par.bitsPerCodedSample];
	};

	it("reads DVD PCM, Blu-ray PCM and TrueHD", () => {
		expect(read(65555, bytes(0, 0x81, 0x80))).toEqual([48000, 2, 24]);
		expect(read(65560, bytes(3, 0xc0, 0x91, 0xc0))).toEqual([48000, 6, 24]);
		expect(read(86060, bytes(0, 0, 0, 0, 0xf8, 0x72, 0x6f, 0xba, 0x00, 0x00, 0x00, 0x0f))).toEqual([48000, 6, 0]);
	});

	it("keeps what it had for a header that is cut or reserved", () => {
		expect(read(65555, new Uint8Array(2))).toEqual([0, 0, 0]);
		expect(read(65560, bytes(0, 0, 0x2f, 0))).toEqual([0, 0, 0]);
		expect(read(86060, new Uint8Array(12))).toEqual([0, 0, 0]);
	});
});

describe("VC-1 headers", () => {
	it("takes the sequence and entry point headers, and the picture's size", () => {
		const sequence = bytes(0, 0, 1, 0x0f, 0xca, 0x5e, 0x3b, 0xf2, 0x1b);
		const entry = bytes(0, 0, 1, 0x0e, 1, 2);
		const { bytes: found, width, height } = vc1Headers(bytes(9, sequence, entry, [0, 0, 1, 0x0d, 5, 5, 5, 5, 5, 5]));
		expect([...found]).toEqual([...sequence, ...entry]);
		expect([width, height]).toEqual([1920, 1080]);
	});

	it("is null for a frame without them", () => {
		expect(vc1Headers(bytes(0, 0, 1, 0x0d, new Uint8Array(20)))).toBeNull();
		expect(vc1Headers(new Uint8Array(3))).toBeNull();
	});
});

describe("TrueHD in MPEG-TS", () => {
	const unit = (n, major) => {
		const data = new Uint8Array(20).fill(n);
		data.set([0, 10, 0, 0]);
		if (major) data.set([0xf8, 0x72, 0x6f, 0xba, 0], 4);
		return data;
	};
	const send = (state, pts, ...parts) => splitTrueHd(state, { pts, dts: pts, payload: bytes(...parts) });

	it("starts at a unit that can be decoded, and times each one", () => {
		const state = {};
		expect(send(state, 0n, unit(1), unit(2))).toEqual([]);
		const units = send(state, 900n, unit(3), unit(4, true), unit(5));
		expect(units.map((u) => [u.payload[19], u.pts])).toEqual([[4, 900n], [5, 975n]]);
	});

	it("joins a unit cut by the end of a packet: the packet's time is its first whole unit's", () => {
		const state = {};
		const cut = unit(2);
		expect(send(state, 900n, unit(1, true), cut.subarray(0, 7)).map((u) => u.pts)).toEqual([900n]);
		const units = send(state, 1050n, cut.subarray(7), unit(3));
		expect(units.map((u) => [u.payload.length, u.pts])).toEqual([[20, 975n], [20, 1050n]]);
		expect(send(state, -1n, unit(4)).map((u) => u.pts)).toEqual([1125n]);
	});

	it("looks for a start again after broken data", () => {
		const state = {};
		send(state, 0n, unit(1, true));
		expect(send(state, 75n, new Uint8Array(30))).toEqual([]);
		expect(state.synced).toBe(false);
		expect(send(state, 150n, unit(2, true))).toHaveLength(1);
	});
});

describe("MPEG audio headers", () => {
	it("accepts the ones that exist only", () => {
		expect(isMpegAudioHeader(bytes(0, 0xff, 0xfd, 0xa4, 0), 1)).toBe(true);
		expect(isMpegAudioHeader(bytes(0xff, 0xfb, 0x90, 0), 0)).toBe(true);
		for (const bad of [[0xff, 0xeb, 0x90], [0xff, 0xf9, 0x90], [0xff, 0xfb, 0x00], [0xff, 0xfb, 0xf0], [0xff, 0xfb, 0x9c]]) {
			expect(isMpegAudioHeader(bytes(bad, 0), 0), bad.map((b) => b.toString(16)).join(" ")).toBe(false);
		}
	});
});

const [I, P, B] = [1, 2, 3];
/** An MPEG-2 picture: its place in the group, its type, whether a group starts with it, and which part of it this is. */
function picture(order, type, { starts = false, structure = 3 } = {}) {
	const group = starts ? [0, 0, 1, 0xb8, 0, 8, 0, 0] : [];
	const extension = [0, 0, 1, 0xb5, 0x8f, 0xff, 0xfc | structure, 0x80, 0];
	return bytes(group, [0, 0, 1, 0, order >> 2, ((order & 3) << 6) | (type << 3), 0, 0], extension, [0, 0, 1, 1, 9, 9, 9]);
}

describe("times of MPEG pictures", () => {
	const F = 3600n;
	const shown = (list, first, next) => pictureTimes(list, first, next).map((p) => Number(p.pts / F));

	it("shows B-pictures before the picture they are stored after", () => {
		const list = [picture(2, I), picture(0, B), picture(1, B), picture(5, P), picture(3, B), picture(4, B)];
		expect(shown(list, { pts: 3n * F, dts: 0n }, { pts: 9n * F, dts: 6n * F })).toEqual([3, 1, 2, 6, 4, 5]);
		expect(pictureTimes(list, { pts: 3n * F, dts: 0n }, { pts: 9n * F, dts: 6n * F }).map((p) => Number(p.dts / F))).toEqual([0, 1, 2, 3, 4, 5]);
	});

	it("starts counting again with a group", () => {
		const list = [picture(10, P), picture(8, B), picture(9, B), picture(2, I, { starts: true }), picture(0, B), picture(1, B)];
		expect(shown(list, { pts: 13n * F, dts: 10n * F }, { pts: 19n * F, dts: 16n * F })).toEqual([13, 11, 12, 16, 14, 15]);
	});

	it("shows pictures as they come when none is a B-picture", () => {
		const list = [picture(3, P), picture(4, P), picture(0, I, { starts: true }), picture(1, P)];
		expect(shown(list, { pts: 7n * F, dts: 7n * F }, { pts: 11n * F, dts: 11n * F })).toEqual([7, 8, 9, 10]);
	});

	it("keeps the two fields of a picture together", () => {
		const list = [picture(0, I, { structure: 1 }), picture(0, P, { structure: 2 }), picture(1, P)];
		const out = pictureTimes(list, { pts: 0n, dts: 0n }, { pts: 2n * F, dts: 2n * F });
		expect(out.map((p) => [p.data.length, p.pts])).toEqual([[list[0].length + list[1].length, 0n], [list[2].length, F]]);
	});

	it("falls back to 25 pictures a second where times jump", () => {
		const list = [picture(0, I), picture(1, P)];
		for (const next of [0n, 90_000_000n]) expect(shown(list, { pts: F, dts: F }, { pts: next, dts: next })).toEqual([1, 2]);
	});
});
