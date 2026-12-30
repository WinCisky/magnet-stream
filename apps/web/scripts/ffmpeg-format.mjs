/**
 * Injected into libmedia by vite-libmedia.mjs, so self-contained: codecs/demux.c as a demuxer of libmedia's, for the
 * containers it has none for (ASF, RealMedia, MXF, Ogg).
 */

/**
 * The functions of codecs/demux.c, asynchronous: FFmpeg reads when it needs to, so the whole call is suspended
 * (wasm-opt's asyncify) while `read(position, length)` gets the bytes. One call at a time.
 */
export async function openDemuxer(module, read) {
	const [NORMAL, UNWINDING, REWINDING] = [0, 1, 2];
	/** What a read brings beyond what it was asked for, so that most reads don't have to suspend. */
	const AHEAD = 256 * 1024;
	let wasm;
	let state = NORMAL;
	let stack = 0;
	let pending = null;
	let failure = null;
	let ahead = { from: 0, bytes: new Uint8Array(0) };
	const memory = () => new Uint8Array(wasm.memory.buffer);
	const copy = (position, into, size) => {
		const skip = position - ahead.from;
		if (skip < 0 || skip >= ahead.bytes.length) return 0;
		const part = ahead.bytes.subarray(skip, skip + size);
		memory().set(part, into);
		return part.length;
	};
	const readAt = (offset, into, size) => {
		const position = Number(offset);
		if (state === REWINDING) {
			wasm.asyncify_stop_rewind();
			state = NORMAL;
			return failure ? -1 : copy(position, into, size);
		}
		const had = copy(position, into, size);
		if (had > 0) return had;
		pending = read(position, Math.max(size, AHEAD)).then(
			(bytes) => (ahead = { from: position, bytes }),
			(error) => (failure = error ?? new Error("read failed")),
		);
		wasm.asyncify_start_unwind(stack);
		state = UNWINDING;
		return 0;
	};
	const imports = {};
	for (const { module: from, name } of WebAssembly.Module.imports(module)) {
		imports[from] ??= {};
		imports[from][name] = () => 0;
	}
	imports.page = { read_at: readAt };
	if (imports.wasi_snapshot_preview1) {
		imports.wasi_snapshot_preview1.proc_exit = () => {
			throw new Error("the demuxer stopped");
		};
	}
	wasm = (await WebAssembly.instantiate(module, imports)).exports;
	wasm._initialize?.();
	stack = wasm.demux_suspended();
	const info = wasm.demux_info();
	return {
		/** Calls an export that may read. */
		async call(name, ...args) {
			failure = null;
			let result = wasm[name](...args);
			while (state === UNWINDING) {
				wasm.asyncify_stop_unwind();
				state = NORMAL;
				await pending;
				wasm.asyncify_start_rewind(stack);
				state = REWINDING;
				result = wasm[name](...args);
			}
			if (failure) throw failure;
			return result;
		},
		now: (name, ...args) => wasm[name](...args),
		info: () => new BigInt64Array(wasm.memory.buffer, info, 32),
		bytes: (at, size) => memory().subarray(Number(at), Number(at) + Number(size)),
		text(at) {
			const from = memory().subarray(Number(at), Number(at) + 256);
			const end = from.indexOf(0);
			return Number(at) === 0 ? "" : new TextDecoder().decode(from.slice(0, end < 0 ? from.length : end));
		},
	};
}

/** Whether a file that starts with these bytes is for FFmpeg: ASF, MXF, Ogg or RealMedia. */
export function isFfmpegFormat(bytes) {
	const magic = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
	return [0x3026b275, 0x060e2b34, 0x4f676753, 0x2e524d46, 0x2e524543, 0x2e52314d, 0x2e524d50].includes(magic);
}

/**
 * A demuxer class of libmedia's (`Base` is its IFormat) over codecs/demux.c. `memory` reads and writes libmedia's
 * heap; `codes` are its constants, and `resource` the made-up codec id our page answers with the module.
 */
export function ffmpegFormat(Base, open, memory, codes) {
	const [VIDEO, AUDIO, SUBTITLE] = [0, 1, 3];
	const NONE = -(2n ** 63n);
	const BYTE = 2;
	const KEY = 1;
	const ATTACHED_PICTURE = 1024;
	/** libmedia's flag for streams with times of decoding only: it hands them to the pictures as they come out. */
	const NO_PTS = 2;
	/** What demux.c says of a stream's times. */
	const DECODE_TIMES = { yes: 1, maybe: 2 };
	/** libmedia's flags for H.264, HEVC and VVC with start codes between the units, for streams and for packets. */
	const START_CODES = { stream: 1, packet: 64 };
	const [H264, HEVC] = [27, 173];
	/** How many packets may be read to see which streams the file really has. */
	const PEEK = 200;
	const TAIL = 512 * 1024;
	/** How many seconds before the moment asked for a key frame is looked for. */
	const FURTHEST = 60;

	return class extends Base {
		constructor() {
			super();
			this.type = codes.type;
			this.demuxer = null;
			/** libmedia's stream for each of FFmpeg's; null for those left out. */
			this.streams = [];
			this.dropped = [];
			this.queue = [];
			this.size = 0n;
			/** The file's first moment, in seconds: libmedia's clock starts from 0. */
			this.start = 0;
			/** After a seek: the stream it was for, and the time of the key frame it reads from. */
			this.landing = null;
		}

		init() {}

		async readHeader(context) {
			const io = context.ioReader;
			try {
				const { module } = await context.getDecoderResource(AUDIO, codes.resource);
				const demuxer = (this.demuxer = await open(module, async (position, length) => {
					await io.seek(BigInt(position));
					if (!io.remainingLength()) {
						try {
							await io.flush();
						} catch (error) {
							if (io.error !== codes.END) throw error;
							io.error = 0;
							return new Uint8Array(0);
						}
					}
					return io.readBuffer(Math.min(length, io.remainingLength()));
				}));
				this.size = await io.fileSize();
				if ((await demuxer.call("demux_open", this.size)) < 0) return io.error || codes.UNSUPPORTED;
				const found = await this.choose();
				if (found.some((s) => s.kept && s.duration === NONE)) await this.measure(found);
				for (const stream of found) this.streams.push(stream.kept ? this.add(context, stream) : null);
				return this.streams.some(Boolean) ? 0 : codes.INVALID;
			} catch {
				return io.error || codes.INVALID;
			}
		}

		describe() {
			return Array.from({ length: this.demuxer.now("demux_count") }, (_, index) => this.describeStream(index));
		}

		describeStream(index) {
			this.demuxer.now("demux_stream", index);
			const v = this.demuxer.info().slice();
			const n = (at) => Number(v[at]);
			return {
				index,
				type: n(0),
				codecId: n(1),
				codecTag: n(2),
				extradata: this.demuxer.bytes(v[3], v[4]).slice(),
				format: n(5),
				bitrate: v[6],
				bitsPerCodedSample: n(7),
				bitsPerRawSample: n(8),
				profile: n(9),
				level: n(10),
				width: n(11),
				height: n(12),
				shape: [n(13), n(14)],
				framerate: [n(15), n(16)],
				channels: n(17),
				channelMask: v[18],
				sampleRate: n(19),
				blockAlign: n(20),
				frameSize: n(21),
				timeBase: [n(22), n(23)],
				duration: v[25],
				frames: v[26],
				disposition: n(27),
				language: this.demuxer.text(v[28]),
				title: this.demuxer.text(v[29]),
				decodeTimes: n(30) === DECODE_TIMES.yes,
				maybeDecodeTimes: n(30) === DECODE_TIMES.maybe,
				kept: [VIDEO, AUDIO, SUBTITLE].includes(n(0)) && !(n(27) & ATTACHED_PICTURE),
			};
		}

		/**
		 * Reads the first packets, for the file's first moment and the streams it holds: ones made for several
		 * connection speeds list a picture for each. The best of those that are there stays.
		 */
		async choose() {
			const seen = new Set();
			const missing = () => this.describe().some((s) => s.kept && s.type !== SUBTITLE && !seen.has(s.index));
			for (let i = 0; i < PEEK && missing(); i++) {
				const packet = await this.next();
				if (!packet) break;
				this.queue.push(packet);
				seen.add(packet.index);
			}
			const found = this.describe();
			const starts = this.queue.flatMap((p) => {
				const at = p.pts === NONE ? p.dts : p.pts;
				const [num, den] = found[p.index].timeBase;
				return at === NONE || !found[p.index].kept ? [] : [(Number(at) * num) / den];
			});
			this.start = starts.length ? Math.min(...starts) : 0;
			const pictures = found.filter((s) => s.kept && s.type === VIDEO);
			const there = pictures.filter((s) => seen.has(s.index));
			const [best] = (there.length ? there : pictures).sort(
				(a, b) => b.width * b.height - a.width * a.height || Number(b.bitrate - a.bitrate),
			);
			for (const s of pictures) s.kept = s === best;
			this.dropped = found.filter((s) => !s.kept).map((s) => s.index);
			for (const index of this.dropped) this.demuxer.now("demux_discard", index);
			this.queue = this.queue.filter((p) => found[p.index].kept);
			for (const s of found) {
				this.startCodes(s);
				if (s.maybeDecodeTimes) s.decodeTimes = this.repeatsDecodeTimes(s.index);
			}
			return found;
		}

		/** Before B-frames, a first picture is shown later than it's decoded: with one time for both, nothing says when. */
		repeatsDecodeTimes(index) {
			const first = this.queue.find((p) => p.index === index);
			return Boolean(first) && (first.pts === NONE || first.pts === first.dts);
		}

		/** MXF, and ASF at times, keep H.264 as a raw stream does: its parameters are in the first picture. */
		startCodes(found) {
			if (!found.kept || (found.codecId !== H264 && found.codecId !== HEVC)) return;
			const isStart = (d, i) => d[i] === 0 && d[i + 1] === 0 && (d[i + 2] === 1 || (d[i + 2] === 0 && d[i + 3] === 1));
			const packet = this.queue.find((p) => p.index === found.index);
			found.startCodes = isStart(found.extradata.length ? found.extradata : (packet?.data ?? []), 0);
			if (!found.startCodes || found.extradata.length || !packet) return;
			const { data } = packet;
			const parameters = [];
			for (let at = 0; at < data.length && isStart(data, at); ) {
				const unit = at + (data[at + 2] === 1 ? 3 : 4);
				let end = unit;
				while (end < data.length && !isStart(data, end)) end++;
				const type = found.codecId === H264 ? data[unit] & 31 : (data[unit] >> 1) & 63;
				if (found.codecId === H264 ? type === 7 || type === 8 : type >= 32 && type <= 34) parameters.push(...data.subarray(at, end));
				if (found.codecId === H264 ? type >= 1 && type <= 5 : type < 32) break;
				at = end;
			}
			found.extradata = Uint8Array.from(parameters);
		}

		/** The duration of a file that doesn't say it: its last packets'. */
		async measure(found) {
			let last = 0;
			if ((await this.demuxer.call("demux_seek_byte", this.size - BigInt(TAIL))) >= 0) {
				for (let packet = await this.next(); packet; packet = await this.next()) {
					const at = packet.pts === NONE ? packet.dts : packet.pts;
					const [num, den] = found[packet.index].timeBase;
					if (at !== NONE) last = Math.max(last, (Number(at) * num) / den - this.start);
				}
			}
			await this.rewind();
			if (last <= 0) return;
			for (const s of found) if (s.duration === NONE) s.duration = BigInt(Math.round((last * s.timeBase[1]) / s.timeBase[0]));
		}

		/** Back to the first packet: a fresh start, as FFmpeg's demuxers keep more than they reset. */
		async rewind() {
			this.queue = [];
			if ((await this.demuxer.call("demux_open", this.size)) < 0) throw new Error("the file didn't open again");
			for (const index of this.dropped) if (index < this.demuxer.now("demux_count")) this.demuxer.now("demux_discard", index);
		}

		add(context, found) {
			const stream = context.createStream();
			const par = stream.codecpar;
			par.codecType = found.type;
			par.codecId = found.codecId;
			par.codecTag = found.codecTag;
			if (found.extradata.length) {
				par.extradata = memory.copyOf(found.extradata);
				par.extradataSize = found.extradata.length;
			}
			par.bitrate = found.bitrate;
			par.bitsPerCodedSample = found.bitsPerCodedSample;
			par.bitsPerRawSample = found.bitsPerRawSample;
			if (found.format >= 0) par.format = found.format;
			if (found.profile >= 0) par.profile = found.profile;
			if (found.level >= 0) par.level = found.level;
			if (found.type === VIDEO) {
				par.width = found.width;
				par.height = found.height;
				if (found.decodeTimes) par.flags |= NO_PTS;
				if (found.startCodes) par.flags |= START_CODES.stream;
				if (found.shape[0] > 0 && found.shape[1] > 0) [par.sampleAspectRatio.num, par.sampleAspectRatio.den] = found.shape;
				if (found.framerate[0] > 0 && found.framerate[1] > 0) [par.framerate.num, par.framerate.den] = found.framerate;
			}
			if (found.type === AUDIO) {
				par.sampleRate = found.sampleRate;
				par.chLayout.nbChannels = found.channels;
				if (found.channelMask) {
					par.chLayout.order = 1;
					par.chLayout.u.mask = found.channelMask;
				}
				par.blockAlign = found.blockAlign;
				par.frameSize = found.frameSize;
			}
			[stream.timeBase.num, stream.timeBase.den] = found.timeBase;
			if (found.duration !== NONE) stream.duration = found.duration;
			stream.nbFrames = found.frames;
			stream.disposition = found.disposition;
			if (found.language) stream.metadata.language = found.language;
			if (found.title) stream.metadata.title = found.title;
			this.onStreamAdd?.(stream);
			return stream;
		}

		async next() {
			const ret = await this.demuxer.call("demux_read");
			if (ret !== 0) return null;
			const [index, pts, dts, duration, flags, pos, size, data] = this.demuxer.info();
			return { index: Number(index), pts, dts, duration, flags: Number(flags), pos, data: this.demuxer.bytes(data, size).slice() };
		}

		/** Pictures shown before the key frame they follow need the ones before the seek: a decoder fails on them. */
		isOrphan({ index, flags, pts }) {
			const landing = this.landing;
			if (landing?.index !== index || pts === NONE) return false;
			if (landing.key === null) {
				if (flags & KEY) landing.key = pts;
				return false;
			}
			if (!(flags & KEY) && pts < landing.key) return true;
			this.landing = null;
			return false;
		}

		async readAVPacket(context, avpacket) {
			try {
				for (;;) {
					const packet = this.queue.shift() ?? (await this.next());
					if (!packet) return codes.END;
					const stream = this.streams[packet.index];
					if (!stream || this.isOrphan(packet)) continue;
					const { num, den } = stream.timeBase;
					const start = BigInt(Math.round((this.start * den) / num));
					const time = (at) => (at === NONE ? codes.NONE : at - start);
					memory.write(avpacket, packet.data, {
						...packet,
						stream: stream.index,
						flags: packet.flags | (stream.codecpar.flags & START_CODES.stream ? START_CODES.packet : 0),
						pts: time(packet.pts === NONE ? packet.dts : packet.pts),
						dts: time(packet.dts === NONE ? packet.pts : packet.dts),
						num,
						den,
					});
					return 0;
				}
			} catch {
				return context.ioReader.error || codes.INVALID;
			}
		}

		/** Reads on from a seek, into the queue, up to a key frame that isn't after `target`. */
		async findKey(index, target) {
			for (let i = 0; i < PEEK; i++) {
				const packet = await this.next();
				if (!packet) return false;
				this.queue.push(packet);
				if (packet.index !== index) continue;
				if ((packet.pts === NONE ? packet.dts : packet.pts) > target) return false;
				if (packet.flags & KEY) return true;
			}
			return false;
		}

		async seek(context, stream, timestamp, flags) {
			const index = this.streams.indexOf(stream);
			if (flags & BYTE || index < 0) return BigInt(codes.UNSUPPORTED);
			try {
				const { num, den } = stream.timeBase;
				const start = BigInt(Math.round((this.start * den) / num));
				const target = timestamp + start;
				this.landing = { index, key: null };
				/** An index may be missing, or lead to a picture that is no key frame or comes later: then from further back. */
				for (let back = 0; ; back = back * 2 || 5) {
					const from = target - BigInt(Math.round((back * den) / num));
					if (from <= start) {
						await this.rewind();
						break;
					}
					this.queue = [];
					if ((await this.demuxer.call("demux_seek", index, from)) >= 0 && ((await this.findKey(index, target)) || back > FURTHEST)) break;
				}
				return 0n;
			} catch {
				return BigInt(context.ioReader.error || codes.INVALID);
			}
		}

		async destroy() {
			this.demuxer = null;
			this.queue = [];
		}

		getAnalyzeStreamsCount() {
			return this.streams.filter(Boolean).length;
		}
	};
}
