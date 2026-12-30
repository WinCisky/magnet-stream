import { codecLabel, codecName, hasDecoder } from "./codecs";
import type { Undecodable } from "./errors";
import { isImageSubtitle } from "./image-subtitles";

export const MEDIA_VIDEO = 0;
export const MEDIA_AUDIO = 1;
export const MEDIA_SUBTITLE = 3;
const DEFAULT = 1;
const HEARING_IMPAIRED = 128;
const TEXT_SUBTITLES = new Set([94210, 94212, 94213, 94225, 94226, 94230, 94232]);

export interface StreamInfo {
	id: number;
	type: number;
	codecId: number;
	height: number;
	channels: number;
	disposition: number;
	language: string | null;
	title: string | null;
}

export interface AudioTrack {
	id: number;
	label: string;
	detail: string;
	codec: string;
	index: number;
	language: string | null;
	supported: boolean;
}

export interface SubtitleTrack {
	key: string;
	label: string;
	detail: string;
	language: string | null;
	default: boolean;
	forced: boolean;
	supported: boolean;
	external: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function streamInfo(stream: any): StreamInfo {
	const par = stream.codecparProxy ?? stream.codecpar ?? {};
	const meta = stream.metadata ?? {};
	return {
		id: Number(stream.id),
		type: Number(par.codecType),
		codecId: Number(par.codecId),
		height: Number(par.height) || 0,
		channels: Number(par.chLayout?.nbChannels) || 0,
		disposition: Number(stream.disposition) || 0,
		language: typeof meta.language === "string" ? meta.language : null,
		title: typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : null,
	};
}

/** When the first audio or video frame plays, in ms on the file's own clock. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function startOf(streams: any[]): number {
	const starts = streams
		.filter((s) => [MEDIA_AUDIO, MEDIA_VIDEO].includes(streamInfo(s).type))
		.map((s) => (Number(s.startTime ?? 0) * 1000 * Number(s.timeBase?.num)) / Number(s.timeBase?.den))
		.filter((ms) => Number.isFinite(ms) && ms >= 0);
	return starts.length > 0 ? Math.round(Math.min(...starts)) : 0;
}

/** Width over height of the video as shown: its pixels aren't always square. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function shownAspect(streams: any[], videoId: number): number {
	const video = streams.find((s) => Number(s.id) === videoId) ?? streams.find((s) => streamInfo(s).type === MEDIA_VIDEO);
	const par = video?.codecparProxy ?? video?.codecpar ?? {};
	const pixel = Number(par.sampleAspectRatio?.num) / Number(par.sampleAspectRatio?.den);
	const aspect = (Number(par.width) / Number(par.height)) * (pixel > 0 && Number.isFinite(pixel) ? pixel : 1);
	return aspect > 0 && Number.isFinite(aspect) ? aspect : 16 / 9;
}

const names = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });

export function languageName(code: string | null | undefined): string | null {
	const c = code?.trim();
	if (!c || /^(und|zxx|mul|mis)$/i.test(c)) return null;
	try {
		return names.of(c) ?? null;
	} catch {
		return null;
	}
}

export function audioTracks(streams: StreamInfo[]): AudioTrack[] {
	return streams
		.filter((s) => s.type === MEDIA_AUDIO)
		.map((s, i) => {
			const supported = hasDecoder(s.codecId);
			const format = [codecLabel(s.codecId), channels(s.channels)].filter(Boolean).join(" ");
			return {
				id: s.id,
				label: name(s, i),
				detail: supported ? format : [format, "can't be played"].filter(Boolean).join(", "),
				codec: codecName(s.codecId),
				index: i,
				language: s.language,
				supported,
			};
		});
}

/** Of the video and audio that play (null: the file has none), the ones with no decoder. */
export function undecodable(video: StreamInfo | null, audio: StreamInfo | null): Undecodable[] {
	const missing: Undecodable[] = [];
	if (video && !hasDecoder(video.codecId)) missing.push({ kind: "video", codec: codecLabel(video.codecId) });
	if (audio && !hasDecoder(audio.codecId)) missing.push({ kind: "audio", codec: codecLabel(audio.codecId) });
	return missing;
}

export function subtitleTracks(streams: StreamInfo[]): SubtitleTrack[] {
	return streams
		.filter((s) => s.type === MEDIA_SUBTITLE)
		.map((s, i) => {
			const forced = /\bforced\b/i.test(s.title ?? "");
			const hearingImpaired = (s.disposition & HEARING_IMPAIRED) !== 0 || /\b(sdh|cc|hearing)/i.test(s.title ?? "");
			const supported = TEXT_SUBTITLES.has(s.codecId) || isImageSubtitle(s.codecId);
			let label = name(s, i);
			if (forced && !/forced/i.test(label)) label += " (forced)";
			if (hearingImpaired && !/sdh|cc|hearing/i.test(label)) label += " · SDH";
			return {
				key: `s${s.id}`,
				label,
				detail: supported ? subtitleFormat(s.codecId) : "can't be shown",
				language: s.language,
				default: (s.disposition & DEFAULT) !== 0,
				forced,
				supported,
				external: false,
			};
		});
}

export function initialSubtitle(tracks: SubtitleTrack[]): string | null {
	const shown = tracks.filter((t) => t.supported && !t.external);
	return (shown.find((t) => t.default) ?? shown.find((t) => t.forced))?.key ?? null;
}

function name(s: StreamInfo, index: number): string {
	const language = languageName(s.language);
	const title = s.title;
	if (!title) return language ?? `Track ${index + 1}`;
	if (!language || title.toLowerCase().includes(language.toLowerCase())) return title;
	if (title.toLowerCase() === s.language?.toLowerCase()) return language;
	return `${language} · ${title}`;
}

function subtitleFormat(codecId: number): string {
	return { 94226: "WebVTT", 94213: "MP4 text", 94210: "text", 94214: "PGS", 94208: "VobSub", 94209: "DVB" }[codecId] ?? codecName(codecId).toUpperCase();
}

function channels(n: number): string {
	if (n <= 0) return "";
	return { 1: "mono", 2: "stereo", 6: "5.1", 8: "7.1" }[n] ?? `${n} ch`;
}
