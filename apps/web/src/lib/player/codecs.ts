import manifest from "../../../scripts/codecs.json";

export function wasmBaseUrl(): string {
	return new URL(`${import.meta.env.BASE_URL.replace(/\/?$/, "/")}libmedia`, location.href).href;
}

const DECODER_FILES: Record<number, string> = {
	2: "mpeg2video",
	27: "h264",
	30: "theora",
	86018: "aac",
	86019: "ac3",
	86056: "eac3",
	86020: "dca",
	86017: "mp3",
	173: "hevc",
	196: "vvc",
	12: "mpeg4",
	225: "av1",
	86051: "speex",
	86076: "opus",
	86028: "flac",
	86021: "vorbis",
	139: "vp8",
	167: "vp9",
	86022: "dvaudio",
	24: "dvvideo",
	3: "h261",
	4: "h263",
	20: "h263",
	19: "h263",
	14: "msmpeg4",
	15: "msmpeg4",
	16: "msmpeg4",
	5: "rv",
	6: "rv",
	68: "rv",
	69: "rv",
	86036: "ra",
	86057: "ra",
	86073: "ra",
	86023: "wma",
	86024: "wma",
	86052: "wma",
	86054: "wma",
	86053: "wma",
	17: "wmv",
	18: "wmv",
	70: "wmv",
	71: "wmv",
	7: "mjpeg",
	61: "png",
	171: "webp",
	97: "gif",
	96: "tiff",
	78: "bmp",
	// Not libmedia's: built by codecs/build.sh.
	21: "flv",
	33: "ffv1",
	43: "cinepak",
	91: "vp6",
	92: "vp6",
	106: "vp6",
	147: "prores",
	86032: "alac",
	86038: "tta",
	86041: "wavpack",
	86045: "mlp",
	86060: "mlp",
	86047: "atrac3",
};

/** Not a codec: what libmedia's demuxer asks for our FFmpeg demuxer by (`DEMUXER` in scripts/vite-libmedia.mjs). */
export const DEMUXER = 0x64656d78;

export type WasmKind = "decoder" | "resampler" | "stretchpitcher";

export function wasmFile(kind: WasmKind, codecId?: number): string | null {
	if (kind === "resampler") return "resample/resample-simd.wasm";
	if (kind === "stretchpitcher") return "stretchpitch/stretchpitch-simd.wasm";
	if (codecId === undefined) return null;
	if (codecId === DEMUXER) return "demux/demux.wasm";
	let name: string | undefined;
	if (codecId >= 65536 && codecId <= 65572) name = "pcm";
	else if (codecId >= 69632 && codecId <= 69683) name = "adpcm";
	else name = Object.hasOwn(DECODER_FILES, codecId) ? DECODER_FILES[codecId] : undefined;
	return name ? `decode/${name}-simd.wasm` : null;
}

const SHIPPED: ReadonlySet<string> = new Set([...Object.keys(manifest.files), ...Object.keys(manifest.own)]);

const IMAGE_SUBTITLE_DECODER = "subtitle/subtitle.wasm";

export function imageSubtitleDecoderUrl(base: string = wasmBaseUrl()): string {
	return `${base.replace(/\/$/, "")}/${IMAGE_SUBTITLE_DECODER}`;
}

/** Whether the site ships a decoder for this codec: what the browser decodes by itself is in the list too. */
export function hasDecoder(codecId: number): boolean {
	const file = wasmFile("decoder", codecId);
	return file !== null && SHIPPED.has(file);
}

const SIMD_PROBE = "AGFzbQEAAAABBQFgAAF7AhIBA2VudgZtZW1vcnkCAwGAgAIDAgEACgoBCABBAP0ABAAL";

let simd: boolean | undefined;
function hasSimd(): boolean {
	if (simd === undefined) {
		try {
			simd = WebAssembly.validate(Uint8Array.from(atob(SIMD_PROBE), (c) => c.charCodeAt(0)));
		} catch {
			simd = false;
		}
	}
	return simd;
}

export function shippedWasmUrl(
	kind: WasmKind,
	codecId?: number,
	base: string = wasmBaseUrl(),
	simdSupported: boolean = hasSimd(),
): string | null {
	const file = wasmFile(kind, codecId);
	if (!file || !simdSupported || !SHIPPED.has(file)) return null;
	return `${base.replace(/\/$/, "")}/${file}`;
}

const NAMES: Record<number, string> = {
	1: "mpeg1video",
	2: "mpeg2video",
	3: "h261",
	4: "h263",
	5: "rv10",
	6: "rv20",
	7: "mjpeg",
	12: "mpeg4",
	14: "msmpeg4v1",
	15: "msmpeg4v2",
	16: "msmpeg4v3",
	17: "wmv1",
	18: "wmv2",
	21: "flv1",
	22: "svq1",
	23: "svq3",
	24: "dvvideo",
	25: "huffyuv",
	27: "h264",
	28: "indeo3",
	30: "theora",
	33: "ffv1",
	43: "cinepak",
	68: "rv30",
	69: "rv40",
	70: "vc1",
	71: "wmv3",
	86: "flashsv",
	91: "vp6",
	92: "vp6f",
	99: "dnxhd",
	106: "vp6a",
	111: "indeo4",
	112: "indeo5",
	131: "flashsv2",
	139: "vp8",
	146: "lagarith",
	147: "prores",
	152: "utvideo",
	167: "vp9",
	173: "hevc",
	196: "vvc",
	212: "cfhd",
	225: "av1",
	86016: "mp2",
	86017: "mp3",
	86018: "aac",
	86019: "ac3",
	86020: "dts",
	86021: "vorbis",
	86022: "dvaudio",
	86023: "wmav1",
	86024: "wmav2",
	86028: "flac",
	86032: "alac",
	86035: "qdm2",
	86036: "cook",
	86038: "tta",
	86041: "wavpack",
	86045: "mlp",
	86047: "atrac3",
	86052: "wmavoice",
	86053: "wmapro",
	86054: "wmalossless",
	86056: "eac3",
	86057: "sipr",
	86060: "truehd",
	86076: "opus",
	86079: "metasound",
	94208: "dvd_subtitle",
	94209: "dvb_subtitle",
	94210: "text",
	94212: "ssa",
	94213: "mov_text",
	94214: "hdmv_pgs_subtitle",
	94216: "srt",
	94225: "srt",
	94226: "webvtt",
	94230: "ass",
	94232: "ttml",
};

export function codecName(id: number): string {
	if (id >= 65536 && id <= 65572) return "pcm";
	if (id >= 69632 && id <= 69683) return "adpcm";
	return NAMES[id] ?? `codec ${id}`;
}

const LABELS: Record<string, string> = {
	cfhd: "CineForm",
	cinepak: "Cinepak",
	dnxhd: "DNxHD",
	flashsv: "Flash Screen",
	flashsv2: "Flash Screen",
	flv1: "Flash Video",
	huffyuv: "HuffYUV",
	indeo3: "Indeo",
	indeo4: "Indeo",
	indeo5: "Indeo",
	lagarith: "Lagarith",
	prores: "ProRes",
	svq1: "Sorenson Video",
	svq3: "Sorenson Video",
	truehd: "TrueHD",
	utvideo: "Ut Video",
	vp6a: "VP6",
	vp6f: "VP6",
	wavpack: "WavPack",
	metasound: "MetaSound",
	wmavoice: "WMA Voice",
};

/** The codec's name as people write it; null for one this page has no name for. */
export function codecLabel(id: number): string | null {
	const name = codecName(id);
	if (name.startsWith("codec ")) return null;
	return Object.hasOwn(LABELS, name) ? LABELS[name] : name.toUpperCase();
}

export function extensionOf(name: string): string {
	const dot = name.lastIndexOf(".");
	return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
}

export interface MediaCodecs {
	container: "mp4" | "webm";
	video: string[];
	audio: string[];
	subtitles: number;
}

const NATIVE_CODECS: Record<MediaCodecs["container"], Record<string, string>> = {
	mp4: {
		h264: "avc1.640028",
		hevc: "hvc1.1.6.L120.90",
		vp9: "vp09.00.10.08",
		av1: "av01.0.08M.08",
		aac: "mp4a.40.2",
		mp3: "mp4a.6B",
		opus: "opus",
		flac: "flac",
		ac3: "ac-3",
		eac3: "ec-3",
	},
	webm: {
		vp8: "vp8",
		vp9: "vp9",
		av1: "av01.0.08M.08",
		opus: "opus",
		vorbis: "vorbis",
	},
};

export type NativeVerdict = { native: true } | { native: false; reason: string };

export function nativePlayable(codecs: MediaCodecs, canPlay: (type: string) => string): NativeVerdict {
	if (codecs.video.length === 0 && codecs.audio.length === 0) return { native: false, reason: "no audio or video track" };
	if (codecs.video.length > 1) return { native: false, reason: "several video tracks" };
	if (codecs.audio.length > 1) return { native: false, reason: "several audio tracks" };
	if (codecs.subtitles > 0) return { native: false, reason: "subtitle tracks" };
	const table = NATIVE_CODECS[codecs.container];
	for (const codec of [...codecs.video, ...codecs.audio]) {
		const name = Object.hasOwn(table, codec) ? table[codec] : undefined;
		if (!name) return { native: false, reason: `${codec} in ${codecs.container}` };
		let answer: string;
		try {
			answer = canPlay(`video/${codecs.container}; codecs="${name}"`);
		} catch {
			answer = "";
		}
		if (answer === "") return { native: false, reason: `the browser can't decode ${codec}` };
	}
	return { native: true };
}
