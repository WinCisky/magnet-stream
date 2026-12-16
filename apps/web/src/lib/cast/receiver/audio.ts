// The receiver's side of the audio track (cast/audio.ts): which of its
// <video>'s `audioTracks` matches the sender's choice, and enabling only that
// one. `HTMLMediaElement.audioTracks` is behind a flag in Chromium
// (AudioVideoTracks); where the receiver's browser lacks it the file's
// default track plays, and the receiver says so in its hello
// (`audioTracks: false`) so the sender's menu tells the truth.

import type { AudioChoice } from "../audio.ts";

export interface AudioTrackLike {
	enabled: boolean;
	readonly language: string;
	/** The track's name from the file, if the browser gives it (may name the codec). */
	readonly label?: string;
}

export interface AudioTrackListLike {
	readonly length: number;
	readonly [index: number]: AudioTrackLike | undefined;
}

/** The receiver's browser can pick an audio track (feature check on the prototype, not on a <video>). */
export function canPickAudio(proto: object | null | undefined): boolean {
	return !!proto && "audioTracks" in proto;
}

/**
 * ISO 639-2 (bibliographic and terminology codes, as Matroska and MP4 name
 * tracks) to ISO 639-1 (as browsers often report them), for the common
 * languages. A code not in the table is compared as it is: "fil" stays
 * "fil" and never matches "fi".
 */
const ISO_639_1: Readonly<Record<string, string>> = {
	eng: "en", ita: "it", fre: "fr", fra: "fr", ger: "de", deu: "de", spa: "es", por: "pt", dut: "nl", nld: "nl",
	rus: "ru", pol: "pl", cze: "cs", ces: "cs", slo: "sk", slk: "sk", hun: "hu", rum: "ro", ron: "ro", gre: "el", ell: "el",
	tur: "tr", ara: "ar", heb: "he", per: "fa", fas: "fa", hin: "hi", ben: "bn", urd: "ur", tam: "ta", tel: "te",
	jpn: "ja", chi: "zh", zho: "zh", kor: "ko", tha: "th", vie: "vi", ind: "id", may: "ms", msa: "ms",
	swe: "sv", nor: "no", nob: "nb", nno: "nn", dan: "da", fin: "fi", ice: "is", isl: "is", ukr: "uk", bul: "bg",
	hrv: "hr", srp: "sr", slv: "sl", cat: "ca", baq: "eu", eus: "eu", glg: "gl", lit: "lt", lav: "lv", est: "et",
};

/** "ita" / "it" / "it-IT" → "it": the primary subtag, as ISO 639-1 where the table knows it; null when undetermined. */
export function languageKey(lang: string | null | undefined): string | null {
	const p = lang?.trim().toLowerCase().split("-")[0] ?? "";
	if (!/^[a-z]{2,3}$/.test(p) || /^(und|zxx|mul|mis)$/.test(p)) return null;
	return ISO_639_1[p] ?? p;
}

function sameLanguage(a: string | null | undefined, b: string | null | undefined): boolean {
	const x = languageKey(a);
	return x !== null && x === languageKey(b);
}

/**
 * The track to enable for `choice`, or -1 (leave the element as it is: no
 * choice, no tracks yet). By place first, as files list their tracks in
 * container order, unless the languages there disagree; then by language,
 * several tracks of that language decided by the codec named in the
 * track's label (HTML's AudioTrack has no codec field), then by the place
 * nearest the one asked; then by place anyway.
 */
export function pickAudioTrack(tracks: readonly { language: string; label?: string }[], choice: AudioChoice | null): number {
	if (!choice || tracks.length === 0) return -1;
	const at = tracks[choice.index];
	const known = languageKey(at?.language) !== null && choice.lang !== null;
	if (at && (!known || sameLanguage(at.language, choice.lang))) return choice.index;
	if (choice.lang) {
		const matches = tracks.map((t, i) => (sameLanguage(t.language, choice.lang) ? i : -1)).filter((i) => i >= 0);
		if (matches.length > 0) {
			const codec = choice.codec;
			const byCodec = codec ? matches.filter((i) => (tracks[i].label ?? "").toLowerCase().includes(codec)) : [];
			const pool = byCodec.length > 0 ? byCodec : matches;
			return pool.reduce((best, i) => (Math.abs(i - choice.index) < Math.abs(best - choice.index) ? i : best));
		}
	}
	return at ? choice.index : -1;
}

/** Enable only the track picked for `choice`. Returns the enabled track (-1: nothing changed). */
export function applyAudioChoice(list: AudioTrackListLike | null | undefined, choice: AudioChoice | null): number {
	if (!list || typeof list.length !== "number") return -1;
	const tracks: AudioTrackLike[] = [];
	for (let i = 0; i < Math.min(list.length, 128); i++) {
		const t = list[i];
		if (!t) return -1;
		tracks.push(t);
	}
	const pick = pickAudioTrack(tracks, choice);
	if (pick < 0) return -1;
	// Enable the new one first: a moment with no track enabled may stall the audio renderer.
	tracks[pick].enabled = true;
	tracks.forEach((t, i) => {
		if (i !== pick && t.enabled) t.enabled = false;
	});
	return pick;
}

/** Which track plays (the first enabled), and how many there are; null without the API. */
export function audioInfo(list: AudioTrackListLike | null | undefined): { count: number; playing: number } | null {
	if (!list || typeof list.length !== "number") return null;
	let playing = -1;
	for (let i = 0; i < list.length; i++) {
		if (list[i]?.enabled) {
			playing = i;
			break;
		}
	}
	return { count: list.length, playing };
}
