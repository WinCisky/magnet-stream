import { describe, expect, it } from "vitest";
import { applyAudioChoice, audioInfo, canPickAudio, languageKey, pickAudioTrack } from "./audio";

const tracks = (...languages: string[]) => languages.map((language, i) => ({ language, enabled: i === 0 }));

describe("the receiver's audio track", () => {
	it("feature check on the prototype", () => {
		expect(canPickAudio({ audioTracks: undefined })).toBe(true);
		expect(canPickAudio({})).toBe(false);
		expect(canPickAudio(undefined)).toBe(false);
	});

	it("picks by place, unless the language there disagrees; then by language; then by place", () => {
		expect(pickAudioTrack(tracks("ita", "eng"), { index: 1, lang: "eng", codec: "aac" })).toBe(1);
		// The browser lists 2-letter tags for a file's 3-letter ones, or none.
		expect(pickAudioTrack(tracks("it", "en"), { index: 1, lang: "eng", codec: "aac" })).toBe(1);
		expect(pickAudioTrack(tracks("", ""), { index: 1, lang: "eng", codec: "aac" })).toBe(1);
		expect(pickAudioTrack(tracks("eng", "ita"), { index: 0, lang: "ita", codec: "ac3" })).toBe(1);
		expect(pickAudioTrack(tracks("ita"), { index: 3, lang: "ita", codec: null })).toBe(0);
		expect(pickAudioTrack(tracks("ita"), { index: 3, lang: "fre", codec: null })).toBe(-1);
		expect(pickAudioTrack(tracks("ita", "eng"), { index: 1, lang: null, codec: null })).toBe(1);
		expect(pickAudioTrack(tracks("ita", "eng"), null)).toBe(-1);
		expect(pickAudioTrack([], { index: 0, lang: null, codec: null })).toBe(-1);
	});

	it("enables only the one picked", () => {
		const list = tracks("ita", "eng", "fre");
		expect(applyAudioChoice(list, { index: 2, lang: "fre", codec: "aac" })).toBe(2);
		expect(list.map((t) => t.enabled)).toEqual([false, false, true]);
		expect(audioInfo(list)).toEqual({ count: 3, playing: 2 });
		expect(applyAudioChoice(list, null)).toBe(-1);
		expect(list.map((t) => t.enabled)).toEqual([false, false, true]);
		expect(applyAudioChoice(undefined, { index: 0, lang: null, codec: null })).toBe(-1);
		expect(audioInfo(undefined)).toBeNull();
	});

	it("ISO 639-2 (both forms) and 639-1 name the same language; an unknown code only itself", () => {
		const pairs: [string, string][] = [
			["ger", "de"], ["deu", "de"], ["fre", "fr"], ["fra", "fr"], ["spa", "es"], ["ita", "it"], ["por", "pt"], ["jpn", "ja"],
			["chi", "zh"], ["zho", "zh"], ["rus", "ru"], ["kor", "ko"], ["ara", "ar"], ["dut", "nl"], ["nld", "nl"], ["pol", "pl"],
			["tur", "tr"], ["eng", "en"], ["swe", "sv"], ["cze", "cs"], ["gre", "el"], ["heb", "he"], ["hin", "hi"], ["hun", "hu"],
			["fin", "fi"], ["dan", "da"], ["nor", "no"], ["ukr", "uk"], ["tha", "th"], ["vie", "vi"], ["rum", "ro"], ["per", "fa"],
		];
		for (const [three, two] of pairs) expect(languageKey(three), three).toBe(two);
		expect(languageKey("pt-BR")).toBe("pt");
		expect(languageKey("fil")).toBe("fil");
		expect(languageKey("und")).toBeNull();
		// Tags whose first two letters mislead.
		expect(pickAudioTrack(tracks("fi", "fil"), { index: 5, lang: "fil", codec: null })).toBe(1);
		expect(pickAudioTrack(tracks("fil", "fi"), { index: 0, lang: "fin", codec: null })).toBe(1);
		expect(pickAudioTrack(tracks("de", "en"), { index: 3, lang: "ger", codec: null })).toBe(0);
		expect(pickAudioTrack(tracks("ja", "zh"), { index: 0, lang: "chi", codec: null })).toBe(1);
	});

	it("several tracks of the language: the codec in the label, then the place nearest the one asked", () => {
		const list = [
			{ language: "en", label: "English AC3 5.1", enabled: true },
			{ language: "it", label: "Italiano", enabled: false },
			{ language: "en", label: "English AAC stereo", enabled: false },
			{ language: "en", label: "Commentary", enabled: false },
		];
		// The place asked holds another language: by language, the codec decides.
		expect(pickAudioTrack(list, { index: 1, lang: "eng", codec: "aac" })).toBe(2);
		expect(pickAudioTrack(list, { index: 1, lang: "eng", codec: "ac3" })).toBe(0);
		// No codec in any label: the nearest place.
		expect(pickAudioTrack(list, { index: 1, lang: "eng", codec: "opus" })).toBe(0);
		expect(pickAudioTrack(list.slice(0, 2).concat(list.slice(3)), { index: 1, lang: "eng", codec: null })).toBe(0);
	});
});
