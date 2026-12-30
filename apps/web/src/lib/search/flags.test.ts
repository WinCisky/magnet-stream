import { expect, it } from "vitest";
import { flagUrl } from "./flags";
import { LANGUAGE_NAMES, readTitle } from "./release-title";

it("every language has the flag it asks for", () => {
	for (const [code, name] of LANGUAGE_NAMES) {
		const [language] = readTitle(`Film 2020 1080p ${name.startsWith("Spanish (") ? "Latino" : name.startsWith("Portuguese (") ? "PT-BR" : name}`).languages;
		expect(language?.code, name).toBe(code);
		expect(flagUrl(language.flag), name).toMatch(/^data:image\/svg\+xml,%3Csvg/);
	}
	expect(flagUrl("XX")).toBeUndefined();
});
