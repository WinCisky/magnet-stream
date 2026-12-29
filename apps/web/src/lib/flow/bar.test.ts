import { describe, expect, it } from "vitest";
import { REFUSED, isMagnet, readBar } from "./bar";

const MAGNET = `magnet:?xt=urn:btih:${"a".repeat(40)}&dn=A+film`;

describe("with no plugin on", () => {
	it("a magnet link is opened as it was typed, and anything else is refused", () => {
		expect(readBar(`  ${MAGNET}\n`, false)).toEqual({ magnet: MAGNET });
		// The lookup says what is wrong with it.
		expect(readBar("MAGNET:?xt=nothing", false)).toEqual({ magnet: "MAGNET:?xt=nothing" });
		for (const text of ["night of the living dead", `see ${MAGNET}`, "a".repeat(300)]) expect(readBar(text, false), text).toEqual({ refused: "not_a_magnet" });
		for (const nothing of ["", "  \n "]) expect(readBar(nothing, false)).toBeUndefined();
	});
});

describe("with a plugin on", () => {
	it("words are searched for, cleaned", () => {
		expect(readBar("  night of\nthe  living dead ", true)).toEqual({ query: "night of the living dead" });
		expect(readBar("a".repeat(200), true)).toEqual({ query: "a".repeat(200) });
		expect(readBar("a".repeat(201), true)).toEqual({ refused: "too_long" });
		for (const nothing of ["", " ", "\u202e\u200e"]) expect(readBar(nothing, true), JSON.stringify(nothing)).toBeUndefined();
	});

	it("a magnet link is opened, and text with one in it is never a search", () => {
		expect(readBar(` ${MAGNET} `, true)).toEqual({ magnet: MAGNET });
		for (const text of [`see ${MAGNET}`, "magnet:?xt=nothing", "MAGNET:?", `film ${MAGNET.toUpperCase()}`, `\u202e${MAGNET}`]) expect(readBar(text, true), text).toEqual({ refused: "not_a_magnet" });
	});
});

it("knows a magnet from its first characters, for the hint under the box", () => {
	expect(["magnet:?xt=", " Magnet:?", "magnet", "a magnet:?", ""].map(isMagnet)).toEqual([true, true, false, false, false]);
});

it("says why (docs/design.md § 5.1)", () => {
	expect(REFUSED).toEqual({ not_a_magnet: "Enter a valid magnet link.", too_long: "Search with at most 200 characters." });
});
