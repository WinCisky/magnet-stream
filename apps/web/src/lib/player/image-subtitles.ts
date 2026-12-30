/** Subtitles stored as pictures (Blu-ray's PGS, DVD's VobSub, DVB), decoded by FFmpeg (codecs/subtitle.c) and drawn over the video. */

const PGS = 94214;
const DVD = 94208;
const DVB = 94209;

export function isImageSubtitle(codecId: number): boolean {
	return codecId === PGS || codecId === DVD || codecId === DVB;
}

export interface Picture {
	x: number;
	y: number;
	width: number;
	height: number;
	rgba: Uint8ClampedArray<ArrayBuffer>;
}

/** What is on screen from `start` to `end` (ms; null: until the next one). No pictures: the screen is cleared. */
export interface Subtitle {
	start: number;
	end: number | null;
	/** The size of the screen the pictures are placed on; 0 when the file doesn't say. */
	width: number;
	height: number;
	pictures: Picture[];
}

export interface SubtitleDecoder {
	decode(data: Uint8Array, ptsMs: number, durationMs: number): Subtitle | null;
	flush(): void;
	close(): void;
}

interface Exports {
	memory: WebAssembly.Memory;
	_initialize?(): void;
	subtitle_info(): number;
	subtitle_input(size: number): number;
	subtitle_open(codec: number, size: number, width: number, height: number): number;
	subtitle_decode(size: number, pts: number, duration: number): number;
	subtitle_picture(index: number): number;
	subtitle_flush(): void;
	subtitle_close(): void;
}

/** What the C library asks of a system (its log, the environment) fails: WASI's ENOSYS. */
const NO_SYSTEM = 52;
const MAX_PACKET = 4 * 1024 * 1024;
const MAX_PICTURES = 64;
/** After a seek, how long the packets of before may take to come. */
const CATCH_UP_MS = 500;

export function openSubtitleDecoder(module: WebAssembly.Module, codecId: number, extradata: Uint8Array): SubtitleDecoder {
	const imports: Record<string, Record<string, () => number>> = {};
	for (const { module: from, name } of WebAssembly.Module.imports(module)) (imports[from] ??= {})[name] = () => NO_SYSTEM;
	const wasm = new WebAssembly.Instance(module, imports).exports as unknown as Exports;
	wasm._initialize?.();
	const give = (data: Uint8Array) => {
		const at = wasm.subtitle_input(data.length);
		if (!at) throw new Error("out of memory");
		new Uint8Array(wasm.memory.buffer).set(data, at);
	};
	const info = () => new Float64Array(wasm.memory.buffer, wasm.subtitle_info(), 8);
	const setup = codecId === DVD ? dvdSetup(extradata) : extradata;
	give(setup);
	const ret = wasm.subtitle_open(codecId, setup.length, 0, 0);
	if (ret !== 0) throw new Error(`these subtitles can't be decoded (${ret})`);
	const whole = codecId === DVD ? joinDvdPackets() : (data: Uint8Array) => data;
	return {
		decode(packet, ptsMs, durationMs) {
			const data = whole(packet, ptsMs);
			if (!data || data.length === 0 || data.length > MAX_PACKET) return null;
			give(data);
			if (wasm.subtitle_decode(data.length, ptsMs, durationMs) !== 1) return null;
			const [start, end, count, width, height] = info();
			const pictures: Picture[] = [];
			for (let i = 0; i < Math.min(count, MAX_PICTURES); i++) {
				const at = wasm.subtitle_picture(i);
				if (!at) continue;
				const [x, y, w, h] = info();
				pictures.push({ x, y, width: w, height: h, rgba: new Uint8ClampedArray(wasm.memory.buffer, at, w * h * 4).slice() as Uint8ClampedArray<ArrayBuffer> });
			}
			return { start, end: end < 0 ? null : end, width, height, pictures };
		},
		flush: () => wasm.subtitle_flush(),
		close: () => wasm.subtitle_close(),
	};
}

/** A DVD subtitle larger than a sector comes in several packets of one time: its first two bytes are its length. */
function joinDvdPackets(): (data: Uint8Array, ptsMs: number) => Uint8Array | null {
	let parts: Uint8Array | null = null;
	let time = 0;
	return (data, ptsMs) => {
		const before: Uint8Array | null = parts && time === ptsMs ? parts : null;
		const all = new Uint8Array((before?.length ?? 0) + data.length);
		if (before) all.set(before);
		all.set(data, before?.length ?? 0);
		time = ptsMs;
		// 0: a longer kind (HD DVD), which the decoder joins by itself.
		const length = all.length < 2 ? Number.POSITIVE_INFINITY : (all[0] << 8) | all[1];
		parts = all.length < length ? all : null;
		return parts ? null : all;
	};
}

/** MP4 keeps a DVD track's 16 colours as YCrCb; the decoder reads the text of an .idx file. */
export function dvdSetup(extradata: Uint8Array): Uint8Array {
	if (extradata.length !== 64) return extradata;
	const colours: string[] = [];
	for (let i = 0; i < 64; i += 4) {
		const [y, cr, cb] = [extradata[i + 1], extradata[i + 2] - 128, extradata[i + 3] - 128];
		const rgb = [y + 1.402 * cr, y - 0.714136 * cr - 0.344136 * cb, y + 1.772 * cb];
		colours.push(rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join(""));
	}
	return new TextEncoder().encode(`palette: ${colours.join(", ")}\n`);
}

export interface Screen {
	/** Width over height of the screen the subtitles were made for, and its size in their pixels. */
	aspect: number;
	width: number;
	height: number;
}

/** The screen a subtitle belongs to. DVD's and DVB's pixels aren't square: their screen is 4:3 or 16:9, whichever holds the video. */
export function screenOf(subtitle: Pick<Subtitle, "width" | "height">, videoAspect: number): Screen {
	const width = subtitle.width || 720;
	const height = subtitle.height || (subtitle.width ? Math.round((subtitle.width * 9) / 16) : 576);
	const standard = width <= 768 && (height === 480 || height === 576);
	return { width, height, aspect: standard ? (videoAspect > 1.4 ? 16 / 9 : 4 / 3) : width / height };
}

/**
 * Where a picture goes, in CSS, on a box as large as the player (a size container). The film is often cropped from the
 * screen its subtitles were made for: the screen is as wide, or as tall, as the video, and centred on it. A picture that
 * would leave the player (what was under the black bars) is moved inside.
 */
export function placement(picture: Pick<Picture, "x" | "y" | "width" | "height">, screen: Screen, videoAspect: number): Record<"left" | "top" | "width" | "height", string> {
	const n = (value: number) => String(Number(value.toFixed(5)));
	const across = `min(100cqw, 100cqh * ${n(videoAspect)}) * ${n(Math.max(1, screen.aspect / videoAspect))}`;
	const down = `${across} * ${n(1 / screen.aspect)}`;
	const side = (room: string, full: string, at: number, size: number, of: number) =>
		`clamp(0px, ${room} / 2 + ${full} * ${n(at / of - 0.5)}, max(0px, ${room} - ${full} * ${n(size / of)}))`;
	return {
		left: side("100cqw", across, picture.x, picture.width, screen.width),
		top: side("100cqh", down, picture.y, picture.height, screen.height),
		width: `calc(${across} * ${n(picture.width / screen.width)})`,
		height: `calc(${down} * ${n(picture.height / screen.height)})`,
	};
}

export interface ImageSubtitlesOptions {
	container: HTMLElement;
	codecId: number;
	extradata: Uint8Array;
	/** Width over height of the video as shown. */
	videoAspect: () => number;
	/** Whether subtitles are on: the decoder is fetched only then. */
	wanted: () => boolean;
	load: () => Promise<WebAssembly.Module>;
	onError: (e: unknown) => void;
}

/** One track: libmedia's subtitle renderer gives it packets and the time (the "image subtitles" patches in scripts/vite-libmedia.mjs). */
export class ImageSubtitles {
	private readonly layer: HTMLElement;
	private decoder: SubtitleDecoder | null = null;
	private packets: { data: Uint8Array; pts: number; duration: number }[] = [];
	private ready: Subtitle[] = [];
	private shown: Subtitle | null = null;
	private lastPts = 0;
	private loading = false;
	private catchUpUntil: number | null = 0;
	private closed = false;

	constructor(private readonly opts: ImageSubtitlesOptions) {
		this.layer = document.createElement("div");
		// libmedia's class for its text subtitles: the control bar lifts both.
		this.layer.className = "ASS-box";
		this.layer.dataset.testid = "image-subtitles";
		Object.assign(this.layer.style, { position: "absolute", inset: "0", overflow: "hidden", pointerEvents: "none", containerType: "size" });
		opts.container.append(this.layer);
	}

	get pending(): number {
		return this.packets.length;
	}

	push(data: Uint8Array, pts: number, duration: number): void {
		// A subtitle in several packets has its time on the first.
		if (pts >= 0) this.lastPts = pts;
		this.packets.push({ data, pts: this.lastPts, duration: Math.max(0, duration) });
	}

	draw(now: number, hidden = false): void {
		if (!this.decoder) {
			if (!hidden && this.opts.wanted()) void this.open();
			else while (this.packets.length > 0 && this.packets[0].pts <= now) this.packets.shift();
			return;
		}
		while (this.packets.length > 0 && this.packets[0].pts <= now) {
			const { data, pts, duration } = this.packets.shift()!;
			const subtitle = this.decoder.decode(data, pts, duration);
			if (subtitle) this.ready.push(subtitle);
		}
		while (this.ready.length > 1 && this.ready[1].start <= now) this.ready.shift();
		const next = this.ready[0];
		// After a seek the packets come from further back: nothing shows until they are past the present.
		this.catchUpUntil = this.packets.length > 0 ? 0 : (this.catchUpUntil ?? performance.now() + CATCH_UP_MS);
		const late = performance.now() < this.catchUpUntil;
		const due = !hidden && !late && next && next.start <= now && (next.end === null || now < next.end) ? next : null;
		if (due !== this.shown) this.show(due);
	}

	reset(): void {
		this.packets = [];
		this.ready = [];
		this.lastPts = 0;
		this.catchUpUntil = null;
		this.decoder?.flush();
		this.show(null);
	}

	close(): void {
		this.closed = true;
		this.packets = [];
		this.decoder?.close();
		this.decoder = null;
		this.layer.remove();
	}

	private async open(): Promise<void> {
		if (this.loading) return;
		this.loading = true;
		try {
			const module = await this.opts.load();
			if (!this.closed) this.decoder = openSubtitleDecoder(module, this.opts.codecId, this.opts.extradata);
		} catch (e) {
			if (!this.closed) this.opts.onError(e);
		}
	}

	private show(subtitle: Subtitle | null): void {
		this.shown = subtitle;
		if (!subtitle) return this.layer.replaceChildren();
		const aspect = this.opts.videoAspect();
		const screen = screenOf(subtitle, aspect);
		this.layer.replaceChildren(
			...subtitle.pictures.map((picture) => {
				const canvas = document.createElement("canvas");
				canvas.width = picture.width;
				canvas.height = picture.height;
				canvas.getContext("2d")?.putImageData(new ImageData(picture.rgba, picture.width, picture.height), 0, 0);
				Object.assign(canvas.style, { position: "absolute", ...placement(picture, screen, aspect) });
				return canvas;
			}),
		);
	}
}
