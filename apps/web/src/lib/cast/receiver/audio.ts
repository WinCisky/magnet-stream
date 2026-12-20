import type { AudioChoice } from "../audio.ts";

export interface AudioTrackLike {
	enabled: boolean;
	readonly language: string;
	readonly label?: string;
}

export interface AudioTrackListLike {
	readonly length: number;
	readonly [index: number]: AudioTrackLike | undefined;
}

export function canPickAudio(proto: object | null | undefined): boolean {
	return !!proto && "audioTracks" in proto;
}

const ISO_639_1: Readonly<Record<string, string>> = {
	eng: "en", ita: "it", fre: "fr", fra: "fr", ger: "de", deu: "de", spa: "es", por: "pt", dut: "nl", nld: "nl",
	rus: "ru", pol: "pl", cze: "cs", ces: "cs", slo: "sk", slk: "sk", hun: "hu", rum: "ro", ron: "ro", gre: "el", ell: "el",
	tur: "tr", ara: "ar", heb: "he", per: "fa", fas: "fa", hin: "hi", ben: "bn", urd: "ur", tam: "ta", tel: "te",
	jpn: "ja", chi: "zh", zho: "zh", kor: "ko", tha: "th", vie: "vi", ind: "id", may: "ms", msa: "ms",
	swe: "sv", nor: "no", nob: "nb", nno: "nn", dan: "da", fin: "fi", ice: "is", isl: "is", ukr: "uk", bul: "bg",
	hrv: "hr", srp: "sr", slv: "sl", cat: "ca", baq: "eu", eus: "eu", glg: "gl", lit: "lt", lav: "lv", est: "et",
};

export function languageKey(lang: string | null | undefined): string | null {
	const p = lang?.trim().toLowerCase().split("-")[0] ?? "";
	if (!/^[a-z]{2,3}$/.test(p) || /^(und|zxx|mul|mis)$/.test(p)) return null;
	return ISO_639_1[p] ?? p;
}

function sameLanguage(a: string | null | undefined, b: string | null | undefined): boolean {
	const x = languageKey(a);
	return x !== null && x === languageKey(b);
}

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
	tracks[pick].enabled = true;
	tracks.forEach((t, i) => {
		if (i !== pick && t.enabled) t.enabled = false;
	});
	return pick;
}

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
