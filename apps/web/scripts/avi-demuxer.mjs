/**
 * Replacements for parts of libmedia's AVI demuxer, injected as source by vite-libmedia.mjs: every function here must
 * be self-contained (no imports, no outside references).
 */

/**
 * Cuts an AVI audio track into whole codec frames. AVI muxers (VirtualDub, AVI-Mux GUI) store constant-bitrate audio
 * in chunks of a fixed size that split frames, and a decoder needs whole ones. Null for codecs that don't need it.
 */
export function audioFrameSplitter(codecId) {
	const AC3 = 86019;
	const MPEG = [86016, 86017, 86058];
	const DTS = 86020;
	const HEADER_BYTES = 8;
	const GIVE_UP_BYTES = 64 * 1024;
	const AC3_KBPS = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 576, 640];
	const MPEG_RATES = [44100, 48000, 32000];
	const MPEG1_KBPS = [
		[32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
		[32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
		[32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
	];
	const MPEG2_KBPS = [
		[32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
		[8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
		[8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
	];

	const ac3 = (b, i) => {
		if (b[i] !== 0x0b || b[i + 1] !== 0x77) return null;
		const version = b[i + 5] >> 3;
		const rate = b[i + 4] >> 6;
		if (version > 16) return null;
		if (version > 10) return { size: (((b[i + 2] & 7) << 8) + b[i + 3] + 1) * 2, kind: `e${rate}` };
		const code = b[i + 4] & 63;
		const kbps = AC3_KBPS[code >> 1];
		if (rate === 3 || kbps === undefined) return null;
		const words = rate === 0 ? kbps * 2 : rate === 2 ? kbps * 3 : Math.floor((kbps * 320) / 147) + (code & 1);
		return { size: words * 2, kind: `${version}/${rate}` };
	};
	const mpeg = (b, i) => {
		if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null;
		const version = (b[i + 1] >> 3) & 3;
		const layer = 4 - ((b[i + 1] >> 1) & 3);
		const rateCode = (b[i + 2] >> 2) & 3;
		const bitrate = b[i + 2] >> 4;
		if (version === 1 || layer === 4 || rateCode === 3 || bitrate === 0 || bitrate === 15) return null;
		const rate = MPEG_RATES[rateCode] >> (version === 3 ? 0 : version === 2 ? 1 : 2);
		const bps = (version === 3 ? MPEG1_KBPS : MPEG2_KBPS)[layer - 1][bitrate - 1] * 1000;
		const padding = (b[i + 2] >> 1) & 1;
		const size =
			layer === 1
				? (Math.floor((12 * bps) / rate) + padding) * 4
				: Math.floor(((layer === 3 && version !== 3 ? 72 : 144) * bps) / rate) + padding;
		return { size, kind: `${version}/${layer}/${rateCode}` };
	};
	const dts = (b, i) => {
		if (b[i] !== 0x7f || b[i + 1] !== 0xfe || b[i + 2] !== 0x80 || b[i + 3] !== 0x01) return null;
		const size = ((b[i + 5] & 3) << 12) + (b[i + 6] << 4) + (b[i + 7] >> 4) + 1;
		return size < 96 ? null : { size, kind: "dts" };
	};
	const header = codecId === AC3 ? ac3 : MPEG.includes(codecId) ? mpeg : codecId === DTS ? dts : null;
	if (!header) return null;

	let bytes = new Uint8Array(0);
	/** Where each chunk still in `bytes` starts, with its time and length in the track's units. */
	let chunks = [];
	let kind = null;
	/** Chunks as stored, kept until the first frame is found: a track that has none goes to the decoder as it is. */
	let stored = [];
	let recognised = false;
	let asStored = false;

	const lock = (from) => {
		for (let i = from; i + HEADER_BYTES <= bytes.length; i++) {
			const frame = header(bytes, i);
			if (!frame) continue;
			const end = i + frame.size;
			if (end === bytes.length && chunks.at(-1).at === i) return { at: i, kind: frame.kind };
			if (end + HEADER_BYTES > bytes.length) return { at: i, kind: null };
			if (header(bytes, end)?.kind === frame.kind) return { at: i, kind: frame.kind };
		}
		return { at: Math.max(from, bytes.length - HEADER_BYTES + 1), kind: null };
	};

	return {
		/** Takes a chunk (its time and length in track units), gives the frames it completes. */
		push(data, start, length) {
			if (asStored) return [{ data, start }];
			const joined = new Uint8Array(bytes.length + data.length);
			joined.set(bytes);
			joined.set(data, bytes.length);
			chunks.push({ at: bytes.length, size: data.length, start, length });
			bytes = joined;
			if (!recognised) stored.push({ data, start });
			const frames = [];
			let at = 0;
			for (;;) {
				if (kind === null) {
					const found = lock(at);
					at = found.at;
					kind = found.kind;
					if (kind === null) break;
					recognised = true;
					stored = [];
				}
				if (at + HEADER_BYTES > bytes.length) break;
				const frame = header(bytes, at);
				if (frame?.kind !== kind) {
					kind = null;
					continue;
				}
				if (at + frame.size > bytes.length) break;
				const chunk = chunks.findLast((c) => c.at <= at);
				frames.push({
					data: bytes.slice(at, at + frame.size),
					start: chunk.start + Math.floor(((at - chunk.at) * chunk.length) / chunk.size),
				});
				at += frame.size;
			}
			bytes = bytes.slice(at);
			chunks = chunks.map((c) => ({ ...c, at: c.at - at })).filter((c) => c.at + c.size > 0);
			if (!recognised && stored.reduce((n, c) => n + c.data.length, 0) >= GIVE_UP_BYTES) {
				asStored = true;
				return this.end();
			}
			return frames;
		},
		/** What is left at the end of the file: chunks no frame was found in. */
		end() {
			const left = stored;
			this.reset();
			return left;
		},
		/** After a seek: the next chunk doesn't continue the last one. */
		reset() {
			bytes = new Uint8Array(0);
			chunks = [];
			stored = [];
			kind = null;
		},
	};
}

/**
 * Reads the next packet: audio in whole frames, and, after a seek, no chunk stored before the one its track starts from.
 * `memory` reaches libmedia's heap; the offsets are those of its AVPacket.
 */
export async function readAviPacket(demuxer, format, packet, splitterOf, memory) {
	const END = -1048576;
	const NO_TIME = -1n;
	const PTS = packet + 8;
	const DTS = packet + 16;
	const STREAM = packet + 32;
	const FLAGS = packet + 36;
	const POS = packet + 56;
	const KEY_FRAME = 1;
	const context = demuxer.context;
	context.frames ??= [];
	const samples = (track) => Math.max(1, track.dwSampleSize | 0);
	const queue = (stream, frames, pos) => {
		for (const { data, start } of frames) context.frames.push({ stream, data, time: Math.floor(start / samples(stream.privData)), pos });
	};
	const next = () => {
		const { stream, data, time, pos } = context.frames.shift();
		memory.setInt32(packet + 72, stream.timeBase.num);
		memory.setInt32(packet + 76, stream.timeBase.den);
		memory.setInt32(STREAM, stream.index);
		memory.setInt32(FLAGS, KEY_FRAME);
		memory.setInt64(PTS, BigInt(time));
		memory.setInt64(DTS, BigInt(time));
		memory.setInt64(POS, pos);
		memory.setData(packet, data);
		return 0;
	};
	for (;;) {
		if (context.frames.length > 0) return next();
		const code = await demuxer.readAVPacket_(format, packet);
		if (code < 0) {
			if (code === END) for (const stream of format.streams) queue(stream, stream.privData.splitter?.end() ?? [], NO_TIME);
			if (context.frames.length === 0) return code;
			continue;
		}
		const stream = format.streams[memory.int32(STREAM)];
		const track = stream.privData;
		const pos = memory.int64(POS);
		const data = memory.data(packet);
		const length = demuxer.getDuration(track, data.length);
		if (track.startsAt) {
			const { pos: first, dts } = track.startsAt;
			if (pos < first) {
				track.currentDts = dts;
				memory.setInt32(FLAGS, 0);
				continue;
			}
			track.startsAt = null;
			if (pos === first) {
				const timed = memory.int64(PTS) !== NO_TIME;
				memory.setInt64(DTS, dts / BigInt(samples(track)));
				if (timed) memory.setInt64(PTS, memory.int64(DTS));
				memory.setInt32(FLAGS, memory.int32(FLAGS) | KEY_FRAME);
				track.currentDts = dts + length;
			}
		}
		if (stream.codecpar.codecType !== 1) return code;
		if (track.splitter === undefined) track.splitter = splitterOf(stream.codecpar.codecId);
		if (!track.splitter) return code;
		const start = Number(track.currentDts - length);
		const frames = track.splitter.push(data.slice(), start, Number(length));
		if (frames.length === 1 && frames[0].start === start && frames[0].data.length === data.length) return code;
		queue(stream, frames, pos);
		memory.setInt32(FLAGS, 0);
	}
}

/**
 * Seeks every track to its last sample (video: keyframe) at or before `timestamp`. The index counts constant-size
 * samples in bytes, the tracks' clocks don't; and the tracks rarely start at the same place in the file, so each keeps
 * where it starts (`startsAt`) for readAviPacket.
 */
export async function seekAvi(demuxer, format, stream, timestamp, flags, rescale, notSupported) {
	const BYTE = 2;
	const ANY = 4;
	const io = format.ioReader;
	const context = demuxer.context;
	const from = io.getPos();
	const forget = () => {
		context.frames = [];
		for (const { privData } of format.streams) {
			privData.splitter?.reset();
			privData.startsAt = null;
		}
	};
	if (flags & BYTE) {
		await io.seek(timestamp);
		if (!(flags & ANY)) await demuxer.syncChunk(format);
		forget();
		return from;
	}
	const scale = (s) => BigInt(Math.max(1, s.privData.dwSampleSize | 0));
	const sampleAt = (s, time) => {
		const samples = s.privData.samples ?? [];
		const at = time * scale(s);
		let low = 0;
		let high = samples.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (samples[middle].dts <= at) low = middle + 1;
			else high = middle;
		}
		let index = low - 1;
		if (s.codecpar.codecType === 0) while (index >= 0 && !samples[index].key) index--;
		return index;
	};
	const index = sampleAt(stream, timestamp);
	if (index < 0) return BigInt(notSupported);
	const time = stream.privData.samples[index].dts / scale(stream);
	forget();
	let pos = null;
	for (const s of format.streams) {
		const samples = s.privData.samples ?? [];
		if (samples.length === 0) continue;
		const i = s === stream ? index : Math.max(0, sampleAt(s, rescale(time, stream.timeBase, s.timeBase)));
		const sample = samples[i];
		s.privData.currentDts = sample.dts;
		s.privData.currentSample = i;
		s.privData.sampleEnd = false;
		s.privData.startsAt = { pos: sample.pos, dts: sample.dts };
		if (pos === null || sample.pos < pos) pos = sample.pos;
	}
	await io.seek(pos);
	context.currentIndex = -1;
	return from;
}
