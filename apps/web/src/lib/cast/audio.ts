export interface AudioChoice {
	index: number;
	lang: string | null;
	codec: string | null;
}

export const MAX_AUDIO_INDEX = 127;
const LANG = /^[a-z]{2,3}(-[a-z0-9]{1,8}){0,3}$/;
const CODEC = /^[a-z0-9][a-z0-9_.-]{0,23}$/;
const MAX_LANG = 35;

export function audioLanguage(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const lang = raw.trim().toLowerCase();
	if (lang.length > MAX_LANG || !LANG.test(lang) || /^(und|zxx|mul|mis)$/.test(lang)) return null;
	return lang;
}

export function audioChoice(v: unknown): AudioChoice | null {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
	const m = v as Record<string, unknown>;
	const own = Object.keys(m);
	if (own.length !== 3 || !["index", "lang", "codec"].every((k) => Object.hasOwn(m, k))) return null;
	if (typeof m.index !== "number" || !Number.isInteger(m.index) || m.index < 0 || m.index > MAX_AUDIO_INDEX) return null;
	if (m.lang !== null && (typeof m.lang !== "string" || audioLanguage(m.lang) !== m.lang)) return null;
	if (m.codec !== null && (typeof m.codec !== "string" || !CODEC.test(m.codec))) return null;
	return { index: m.index, lang: m.lang as string | null, codec: m.codec as string | null };
}

export function sameAudio(a: AudioChoice | null, b: AudioChoice | null): boolean {
	if (a === null || b === null) return a === b;
	return a.index === b.index && a.lang === b.lang && a.codec === b.codec;
}

export function audioChoiceOf(track: { index?: unknown; language?: unknown; codec?: unknown } | null | undefined): AudioChoice | null {
	if (!track) return null;
	const codec = typeof track.codec === "string" ? track.codec.trim().toLowerCase() : "";
	return audioChoice({ index: track.index, lang: audioLanguage(track.language), codec: CODEC.test(codec) ? codec : null });
}
