import { describe, expect, it } from "vitest";
import { audioChoice, audioChoiceOf, audioLanguage, sameAudio } from "./audio";

describe("the audio track as it travels to the receiver", () => {
	it("names the player's track by place, language and codec; nothing else", () => {
		expect(audioChoiceOf({ index: 1, language: "ITA", codec: "ac3" })).toEqual({ index: 1, lang: "ita", codec: "ac3" });
		expect(audioChoiceOf({ index: 0, language: "und", codec: "aac" })).toEqual({ index: 0, lang: null, codec: "aac" });
		expect(audioChoiceOf({ index: 0, language: null, codec: "weird codec!" })).toEqual({ index: 0, lang: null, codec: null });
		expect(audioChoiceOf({ index: 2, language: "pt-BR", codec: "eac3" })).toEqual({ index: 2, lang: "pt-br", codec: "eac3" });
		// Without a place it can't be named.
		expect(audioChoiceOf({ language: "ita", codec: "ac3" })).toBeNull();
		expect(audioChoiceOf(undefined)).toBeNull();
	});

	it("checks every field (exact keys, tags, bounds)", () => {
		expect(audioChoice({ index: 127, lang: "en", codec: null })).toEqual({ index: 127, lang: "en", codec: null });
		for (const bad of [null, [], "ita", { index: 128, lang: null, codec: null }, { index: 0, lang: "e", codec: null }, { index: 0, lang: "x".repeat(40), codec: null }, { index: 0, lang: null }, { index: 0, lang: null, codec: null, name: "x" }]) {
			expect(audioChoice(bad), JSON.stringify(bad)).toBeNull();
		}
		expect(audioLanguage("  ENG ")).toBe("eng");
		expect(audioLanguage("mul")).toBeNull();
	});

	it("compares picks", () => {
		expect(sameAudio(null, null)).toBe(true);
		expect(sameAudio(null, { index: 0, lang: null, codec: null })).toBe(false);
		expect(sameAudio({ index: 0, lang: "ita", codec: "aac" }, { index: 0, lang: "ita", codec: "aac" })).toBe(true);
		expect(sameAudio({ index: 0, lang: "ita", codec: "aac" }, { index: 1, lang: "ita", codec: "aac" })).toBe(false);
	});
});
