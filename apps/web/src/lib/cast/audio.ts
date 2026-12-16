// The audio track the viewer picked, as it travels to the receiver (the
// player's track menu: libmedia's streams, player/tracks.ts). The receiver
// plays the file's own bytes in a plain <video>, so the track libmedia plays
// here is unknown to it: the sender names it by its place among the file's
// audio tracks (`index`, container order), its language tag and its codec,
// and the receiver enables the matching one of `video.audioTracks` where the
// browser has that API (receiver/audio.ts; docs/decisions/cast.md › Audio
// tracks). No names, no titles: only these three fields cross.
//
// Shared by the protocol, the machine and the receiver: one validator.

export interface AudioChoice {
	/** 0-based place among the file's audio tracks, in container order. */
	index: number;
	/** The track's language tag as the file has it ("ita", "en", "pt-BR"), lowercased; null when the file names none. */
	lang: string | null;
	/** The codec's short name ("aac", "ac3"), null when unknown. */
	codec: string | null;
}

/** More audio tracks than any real file has. */
export const MAX_AUDIO_INDEX = 127;
const LANG = /^[a-z]{2,3}(-[a-z0-9]{1,8}){0,3}$/;
const CODEC = /^[a-z0-9][a-z0-9_.-]{0,23}$/;
const MAX_LANG = 35;

/** A language tag as the file has it, lowercased, or null (undetermined, malformed). */
export function audioLanguage(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const lang = raw.trim().toLowerCase();
	if (lang.length > MAX_LANG || !LANG.test(lang) || /^(und|zxx|mul|mis)$/.test(lang)) return null;
	return lang;
}

/** The choice with every field checked (exactly these keys), or null. */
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

/** The same track asked for (null: the file's default). */
export function sameAudio(a: AudioChoice | null, b: AudioChoice | null): boolean {
	if (a === null || b === null) return a === b;
	return a.index === b.index && a.lang === b.lang && a.codec === b.codec;
}

/** The player's track (player/tracks.ts `AudioTrack`) as a choice; null when it can't be named. */
export function audioChoiceOf(track: { index?: unknown; language?: unknown; codec?: unknown } | null | undefined): AudioChoice | null {
	if (!track) return null;
	const codec = typeof track.codec === "string" ? track.codec.trim().toLowerCase() : "";
	return audioChoice({ index: track.index, lang: audioLanguage(track.language), codec: CODEC.test(codec) ? codec : null });
}
