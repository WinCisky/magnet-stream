/**
 * Injected into libmedia's demuxers by vite-libmedia.mjs: each function must be self-contained.
 * Codec ids are FFmpeg's (libmedia's AVCodecID).
 */

/** The MKV track's own data as its decoder expects it, where Matroska stores less than that. */
export function completeTrack(track, codecpar, info) {
	const data = track.codecPrivate?.data;
	const set = (bytes) => (track.codecPrivate = { ...track.codecPrivate, data: bytes, size: BigInt(bytes.length) });
	const fourcc = (view, at, text) => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
	if (track.codecId === "A_ALAC" && data?.length === 24) {
		const box = new Uint8Array(36);
		const view = new DataView(box.buffer);
		view.setUint32(0, 36);
		fourcc(view, 4, "alac");
		box.set(data, 12);
		set(box);
	} else if (track.codecId === "A_TTA1" && !data?.length) {
		const header = new Uint8Array(22);
		const view = new DataView(header.buffer);
		const seconds = (Number(info?.duration ?? 0) * Number(info?.timestampScale ?? 1_000_000)) / 1e9;
		fourcc(view, 0, "TTA1");
		view.setUint16(4, 1, true);
		view.setUint16(6, codecpar.chLayout.nbChannels, true);
		view.setUint16(8, codecpar.bitsPerCodedSample || 16, true);
		view.setUint32(10, codecpar.sampleRate, true);
		view.setUint32(14, Math.min(0xffffffff, Math.round(seconds * codecpar.sampleRate)), true);
		set(header);
	} else if (track.codecId === "V_PRORES" && data?.length === 4) {
		codecpar.codecTag = (data[0] | (data[1] << 8) | (data[2] << 16) | (data[3] << 24)) >>> 0;
	}
}

/** Reads Windows' own sound header (WAVEFORMATEX, MKV's `A_MS/ACM`); returns where the decoder's data starts. */
export function readWaveFormat(codecpar, data, codecs) {
	if (!data || data.length < 16) return 0;
	const u16 = (at) => data[at] | (data[at + 1] << 8);
	const u32 = (at) => (u16(at) | (u16(at + 2) << 16)) >>> 0;
	const extensible = u16(0) === 0xfffe && data.length >= 40;
	const tag = extensible ? u16(24) : u16(0);
	const bits = u16(14);
	codecpar.codecTag = tag;
	codecpar.chLayout.nbChannels = u16(2) || codecpar.chLayout.nbChannels;
	codecpar.sampleRate = u32(4) || codecpar.sampleRate;
	codecpar.bitrate = BigInt(u32(8)) * BigInt(8);
	codecpar.blockAlign = u16(12);
	codecpar.bitsPerCodedSample = bits;
	if (tag === 1) codecpar.codecId = { 8: 65541, 16: 65536, 24: 65548, 32: 65544 }[bits] ?? 0;
	else if (tag === 3) codecpar.codecId = { 32: 65557, 64: 65559 }[bits] ?? 0;
	else codecpar.codecId = codecs[tag] ?? 0;
	return extensible ? 40 : 18;
}

/** An MKV packet as its decoder expects it: Matroska drops the header of WavPack blocks and of ProRes frames. */
export function completePacket(codecId, bytes, codecPrivate) {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (codecId === 147) {
		if (bytes.length < 8 || view.getUint32(4) === 0x69637066) return bytes;
		const frame = new Uint8Array(bytes.length + 8);
		const out = new DataView(frame.buffer);
		out.setUint32(0, frame.length);
		out.setUint32(4, 0x69637066);
		frame.set(bytes, 8);
		return frame;
	}
	const version = codecPrivate?.length >= 2 ? codecPrivate[0] | (codecPrivate[1] << 8) : 0x410;
	if (bytes.length < 12 || view.getUint32(0) === 0x7776706b) return bytes;
	const samples = view.getUint32(0, true);
	const blocks = [];
	let at = 4;
	while (at + 8 <= bytes.length) {
		const flags = view.getUint32(at, true);
		const crc = view.getUint32(at + 4, true);
		at += 8;
		let size = bytes.length - at;
		if ((flags & 0x1800) !== 0x1800) {
			if (size < 4) break;
			size = view.getUint32(at, true);
			at += 4;
		}
		if (size > bytes.length - at) break;
		blocks.push({ flags, crc, data: bytes.subarray(at, at + size) });
		at += size;
	}
	const packet = new Uint8Array(blocks.reduce((sum, b) => sum + 32 + b.data.length, 0));
	const out = new DataView(packet.buffer);
	let to = 0;
	for (const { flags, crc, data } of blocks) {
		out.setUint32(to, 0x7776706b);
		out.setUint32(to + 4, data.length + 24, true);
		out.setUint16(to + 8, version, true);
		out.setUint32(to + 20, samples, true);
		out.setUint32(to + 24, flags, true);
		out.setUint32(to + 28, crc, true);
		packet.set(data, to + 32);
		to += 32 + data.length;
	}
	return packet;
}

/** QuickTime's `enda` (byte order of PCM) and `alac` (the decoder's data) boxes. */
export async function readMovSoundBox(io, stream, type, size) {
	if (size <= 0) return;
	if (size > 256) return io.skip(size);
	const bytes = (await io.readBuffer(size)).slice();
	if (type === 0x656e6461) {
		stream.privData.littleEndian = size >= 2 && ((bytes[0] << 8) | bytes[1]) === 1;
	} else if (size >= 28) {
		const box = new Uint8Array(size + 8);
		const view = new DataView(box.buffer);
		view.setUint32(0, box.length);
		view.setUint32(4, type);
		box.set(bytes, 8);
		stream.privData.alac = box;
	}
}

/** The PCM format of a QuickTime sound track, from its sample entry's name and fields. */
export function movPcmFormat(codecpar, track) {
	const integer = (bits, little) => ({ 8: 65540, 16: little ? 65536 : 65537, 24: little ? 65548 : 65549, 32: little ? 65544 : 65545 })[bits] ?? 0;
	const float = (bits, little) => ({ 32: little ? 65557 : 65556, 64: little ? 65559 : 65558 })[bits] ?? 0;
	const bits = codecpar.bitsPerCodedSample;
	const type = String.fromCharCode(track.format >>> 24, (track.format >>> 16) & 255, (track.format >>> 8) & 255, track.format & 255);
	const little = track.littleEndian === true;
	let id = 0;
	let size = bits;
	if (type === "twos" || type === "sowt") id = integer(bits, type === "sowt");
	else if (type === "raw " || type === "NONE") id = bits === 16 ? 65537 : 65541;
	else if (type === "in24" || type === "in32") id = integer((size = type === "in24" ? 24 : 32), little);
	else if (type === "fl32" || type === "fl64") id = float((size = type === "fl32" ? 32 : 64), little);
	else if (type === "ulaw" || type === "alaw") id = type === "ulaw" ? 65542 : 65543;
	else if (type === "lpcm") {
		const flags = track.lpcmFlags ?? 0;
		if (flags & 1) id = float(bits, !(flags & 2));
		else id = bits === 8 && !(flags & 4) ? 65541 : integer(bits, !(flags & 2));
	}
	if (!id) return;
	if (id === 65540 || id === 65541 || id === 65542 || id === 65543) size = 8;
	codecpar.codecId = id;
	codecpar.bitsPerCodedSample = size;
	track.isPcm = true;
	track.pcmBytes = (size / 8) * codecpar.chLayout.nbChannels;
}

/** Adds a chunk of PCM to a MOV track's index, in packets short enough to seek by; returns the time after it. */
export function indexPcmChunk(index, { pos, dts, samples, bytes, delta }) {
	while (samples > 0) {
		const n = Math.min(samples, 1024);
		index.push({ dts, pts: dts, pos, size: n * bytes, duration: n * delta, flags: 1 });
		pos += BigInt(n * bytes);
		dts += BigInt(n * delta);
		samples -= n;
	}
	return dts;
}

/** Whether a TS program carries Blu-ray's stream types: they mean other things elsewhere. */
export function isBluRay(programInfo) {
	for (let at = 0; at + 6 <= programInfo.length; at += 2 + programInfo[at + 1]) {
		if (programInfo[at] === 5 && ["HDMV", "HDPR"].includes(String.fromCharCode(...programInfo.subarray(at + 2, at + 6)))) return true;
	}
	return false;
}

/** The TS stream type libmedia knows a track by: Blu-ray and DVB name theirs in other ways. 4224 is ours, for Blu-ray PCM, and 4225 for DVB subtitles. */
export function tsStreamType(type, descriptors, bluRay) {
	const [AC3, EAC3, DTS, HEVC, BLURAY_PCM, DVB_SUBTITLE] = [129, 135, 130, 36, 4224, 4225];
	if (bluRay) return { 128: BLURAY_PCM, 132: EAC3, 133: DTS, 134: DTS, 161: EAC3, 162: DTS }[type] ?? type;
	if (type === 138) return DTS;
	if (type !== 6) return type;
	for (const { tag, buffer } of descriptors) {
		if (tag === 0x6a) return AC3;
		if (tag === 0x7a) return EAC3;
		if (tag === 0x7b) return DTS;
		if (tag === 0x59) return DVB_SUBTITLE;
		if (tag !== 5 || !(buffer?.length >= 4)) continue;
		const known = { "AC-3": AC3, EAC3, DTS1: DTS, DTS2: DTS, DTS3: DTS, HEVC }[String.fromCharCode(...buffer.subarray(0, 4))];
		if (known) return known;
	}
	return type;
}

/** Whether an H.264 SEI unit marks a picture decoding can start from: that message (6) is often after others. */
export function hasRecoveryPoint(unit) {
	let at = 1;
	while (at + 2 < unit.length) {
		let type = 0;
		let size = 0;
		while (unit[at] === 255) type += unit[at++];
		type += unit[at++];
		while (unit[at] === 255) size += unit[at++];
		size += unit[at++];
		if (type === 6) return true;
		if (!(size >= 0)) return false;
		at += size;
	}
	return false;
}

/** What a TS says of a track beside its type: its language, and for DVB subtitles the pages that are its own. */
export function tsTrack(descriptors) {
	const track = { language: null, pages: null };
	for (const { tag, buffer } of descriptors ?? []) {
		if ((tag !== 0x0a && tag !== 0x59) || !(buffer?.length >= 4)) continue;
		const language = String.fromCharCode(...buffer.subarray(0, 3)).toLowerCase();
		if (/^[a-z]{3}$/.test(language)) track.language ??= language;
		if (tag === 0x59 && buffer.length >= 8) track.pages ??= Uint8Array.of(...buffer.subarray(4, 8), buffer[3]);
	}
	return track;
}

/** The tracks of subtitles stored as pictures: they say nothing for minutes, so they can't wait for their first packet to exist. */
export function tsSubtitlePids(pmt) {
	return [...pmt.pid2StreamType].filter(([, type]) => type === 144 || type === 4225).map(([pid]) => pid);
}

/** Blu-ray keeps an AC3 copy of the sound inside the TrueHD track: whether this PES packet is of that copy. */
export function isAc3Core(pes) {
	if (!pes || pes.length < 9 || (pes[7] & 1) === 0) return false;
	const flags = pes[7];
	const end = 9 + pes[8];
	let at = 9 + (flags & 0x80 ? 5 : 0) + (flags & 0x40 ? 5 : 0) + (flags & 0x20 ? 6 : 0) + (flags & 0x10 ? 3 : 0);
	at += (flags & 0x08 ? 1 : 0) + (flags & 0x04 ? 1 : 0) + (flags & 0x02 ? 2 : 0);
	if (at >= end) return false;
	const extension = pes[at++];
	if (extension & 0x80) at += 16;
	if (extension & 0x40) at += 1 + (pes[at] ?? 0);
	if (extension & 0x20) at += 2;
	if (extension & 0x10) at += 2;
	return (extension & 1) !== 0 && at + 1 < end && pes[at + 1] === 0x76;
}

/** Channels and sample rate of TrueHD, DVD PCM and Blu-ray PCM, from the packet's own header. */
export function readSoundHeader(codecpar, data) {
	const set = (rate, channels, bits) => {
		if (!rate || !channels) return;
		codecpar.sampleRate = rate;
		codecpar.chLayout.nbChannels = channels;
		if (bits) codecpar.bitsPerCodedSample = bits;
	};
	if (codecpar.codecId === 65555 && data.length >= 3) {
		set([48000, 96000, 44100, 32000][(data[1] >> 4) & 3], 1 + (data[1] & 7), 16 + 4 * (data[1] >> 6));
	} else if (codecpar.codecId === 65560 && data.length >= 4) {
		set({ 1: 48000, 4: 96000, 5: 192000 }[data[2] & 15], [0, 1, 0, 2, 3, 3, 4, 4, 5, 6, 7, 8][data[2] >> 4], [0, 16, 20, 24][data[3] >> 6]);
	} else if (codecpar.codecId === 86060 && data.length >= 12 && data[4] === 0xf8 && data[5] === 0x72 && data[6] === 0x6f && data[7] === 0xba) {
		const rate = data[8] >> 4;
		const speakers = [2, 1, 1, 2, 2, 2, 2, 1, 1, 2, 2, 1, 1];
		const count = (mask) => speakers.reduce((sum, n, bit) => sum + (mask & (1 << bit) ? n : 0), 0);
		const eight = count(((data[10] & 31) << 8) | data[11]);
		const six = count(((data[9] & 15) << 1) | (data[10] >> 7));
		set(rate === 15 ? 0 : (rate & 8 ? 44100 : 48000) << (rate & 7), eight || six || 2);
	}
}

/** The headers a VC-1 decoder needs first, from a frame that has them; null for the others. */
export function vc1Headers(data) {
	const code = (at) => (data[at] === 0 && data[at + 1] === 0 && data[at + 2] === 1 ? data[at + 3] : -1);
	let start = -1;
	for (let at = 0; at + 9 <= data.length; at++) {
		const type = code(at);
		if (type === 0x0f && start < 0) start = at;
		if (type !== 0x0d || start < 0) continue;
		const [a, b, c] = data.subarray(start + 6, start + 9);
		return { bytes: data.slice(start, at), width: ((a << 4) | (b >> 4)) * 2 + 2, height: (((b & 15) << 8) | c) * 2 + 2 };
	}
	return null;
}

/**
 * Cuts a TS packet of TrueHD into its access units, each with its own time (40 samples at 48 kHz): the decoder skips
 * units until one it can start from, and only the first of a packet would have a time. `state` keeps a cut unit's start.
 */
export function splitTrueHd(state, pes) {
	const kept = state.rest?.length ?? 0;
	const data = new Uint8Array(kept + pes.payload.length);
	if (kept > 0) data.set(state.rest);
	data.set(pes.payload, kept);
	let at = 0;
	if (!state.synced) {
		while (at + 9 <= data.length && !(data[at + 4] === 0xf8 && data[at + 5] === 0x72 && data[at + 6] === 0x6f && data[at + 7] === 0xba)) at++;
		if (at + 9 > data.length) {
			state.rest = null;
			return [];
		}
		state.synced = true;
		state.ticks = data[at + 8] & 0x80 ? 4000 / 49 : 75;
	}
	const units = [];
	let first = -1;
	while (at + 4 <= data.length) {
		const size = (((data[at] & 15) << 8) | data[at + 1]) * 2;
		if (size < 4) {
			state.synced = false;
			break;
		}
		if (at + size > data.length) break;
		if (first < 0 && at >= kept) first = units.length;
		units.push(data.slice(at, at + size));
		at += size;
	}
	state.rest = state.synced ? data.slice(at) : null;
	if (first < 0) first = units.length;
	const start = pes.pts >= 0 ? pes.pts : (state.next ?? BigInt(0));
	const timeOf = (i) => start + BigInt(Math.round((i - first) * state.ticks));
	state.next = timeOf(units.length);
	return units.map((payload, i) => ({ ...pes, payload, pts: timeOf(i), dts: timeOf(i) }));
}

/** Whether an MPEG audio header at `at` has values that exist: the sync bits alone also turn up inside frames. */
export function isMpegAudioHeader(data, at) {
	const [, b, c] = data.subarray(at, at + 3);
	return ((b >> 3) & 3) !== 1 && ((b >> 1) & 3) !== 0 && c >> 4 !== 0 && c >> 4 !== 15 && ((c >> 2) & 3) !== 3;
}

/**
 * The times of the MPEG pictures between two packets that have one (a DVD gives a time every few pictures). Pictures
 * are stored in decoding order, B-pictures after the one they come before: each says its place in its group. The two
 * fields of an interlaced picture are one.
 */
export function pictureTimes(list, first, next) {
	const pictures = [];
	for (const data of list) {
		const picture = { data, order: -1, type: 0, starts: false, field: false };
		for (let at = 0; at + 6 < data.length; at++) {
			if (data[at] !== 0 || data[at + 1] !== 0 || data[at + 2] !== 1) continue;
			const code = data[at + 3];
			if (picture.order >= 0) {
				if (code === 0xb5) picture.field = data[at + 4] >> 4 === 8 && (data[at + 6] & 3) !== 3;
				break;
			}
			if (code === 0xb8) picture.starts = true;
			if (code !== 0) continue;
			picture.order = (data[at + 4] << 2) | (data[at + 5] >> 6);
			picture.type = (data[at + 5] >> 3) & 7;
		}
		const last = pictures.at(-1);
		if (last?.field && picture.field && !picture.starts && last.order === picture.order) {
			const both = new Uint8Array(last.data.length + data.length);
			both.set(last.data);
			both.set(data, last.data.length);
			last.data = both;
			last.field = false;
		} else pictures.push(picture);
	}
	const even = (next.dts - first.dts) / BigInt(pictures.length);
	const step = even > 0 && even < 18000 ? even : BigInt(3600);
	const reordered = first.pts > first.dts || pictures.some((p) => p.type === 3);
	let zero = first.pts;
	let from = pictures[0].order;
	return pictures.map(({ data, order, starts }, i) => {
		const dts = first.dts + step * BigInt(i);
		if (starts && i > 0) {
			zero = reordered ? dts + step : dts;
			from = 0;
		}
		return { data, dts, pts: zero + step * BigInt(((order - from + 512) & 1023) - 512) };
	});
}
