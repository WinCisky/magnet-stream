import { describe, expect, it } from "vitest";
import {
	PREFERENCES,
	onPreferenceChange,
	onShareChange,
	parsePreference,
	readPreference,
	readShare,
	writePreference,
	type Preference,
} from "./preferences";

function memory(initial: Record<string, string> = {}) {
	const data = new Map(Object.entries(initial));
	return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), data };
}

const broken = {
	getItem: () => {
		throw new Error("denied");
	},
	setItem: () => {
		throw new Error("denied");
	},
};

const NAMES: Preference[] = ["shareWithPeers", "savePieces", "incognito"];

describe("preferences", () => {
	it("are all off by default, with distinct keys", () => {
		for (const name of NAMES) {
			expect(PREFERENCES[name].default).toBe(false);
			expect(readPreference(name, memory())).toBe(false);
			expect(readPreference(name, undefined)).toBe(false);
		}
		expect(new Set(NAMES.map((n) => PREFERENCES[n].key)).size).toBe(NAMES.length);
		expect(PREFERENCES.shareWithPeers.key).toBe("mw-share-with-peers");
	});

	it("count only the two exact values; anything else is the default", () => {
		for (const name of NAMES) {
			expect(parsePreference(name, "on")).toBe(true);
			expect(parsePreference(name, "off")).toBe(false);
			for (const bad of [null, undefined, "ON", "On", "1", "true", " on", "on ", "", 1, true, {}, ["on"]]) {
				expect(parsePreference(name, bad)).toBe(false);
			}
			expect(readPreference(name, memory({ [PREFERENCES[name].key]: "garbled" }))).toBe(false);
		}
	});

	it("never throw when storage does", () => {
		for (const name of NAMES) {
			expect(readPreference(name, broken)).toBe(false);
			expect(() => writePreference(name, true, broken)).not.toThrow();
		}
	});

	it("are kept and announced, each to its own listeners", () => {
		const store = memory();
		const seen: Record<Preference, boolean[]> = { shareWithPeers: [], savePieces: [], incognito: [] };
		const offs = NAMES.map((name) => onPreferenceChange(name, (on) => seen[name].push(on)));
		writePreference("savePieces", true, store);
		expect(store.data.get(PREFERENCES.savePieces.key)).toBe("on");
		expect(readPreference("savePieces", store)).toBe(true);
		writePreference("incognito", true, store);
		writePreference("incognito", false, store);
		expect(store.data.get(PREFERENCES.incognito.key)).toBe("off");
		expect(seen).toEqual({ shareWithPeers: [], savePieces: [true], incognito: [true, false] });
		for (const off of offs) off();
		writePreference("savePieces", false, store);
		expect(seen.savePieces).toEqual([true]);
	});

	it("tell listeners even when storage refuses, and survive a throwing listener", () => {
		const seen: boolean[] = [];
		const offBad = onPreferenceChange("incognito", () => {
			throw new Error("listener");
		});
		const off = onPreferenceChange("incognito", (on) => seen.push(on));
		expect(() => writePreference("incognito", true, broken)).not.toThrow();
		expect(seen).toEqual([true]);
		off();
		offBad();
	});
});

describe("share with peers (former toggle's names)", () => {
	it("is off by default, and a value stored by the old toggle is honoured", () => {
		expect(parsePreference("shareWithPeers", null)).toBe(false);
		expect(readShare(memory())).toBe(false);
		expect(readShare(memory({ [PREFERENCES.shareWithPeers.key]: "on" }))).toBe(true);
		expect(readShare(memory({ [PREFERENCES.shareWithPeers.key]: "off" }))).toBe(false);
		expect(readShare(broken)).toBe(false);
		expect(() => writePreference("shareWithPeers", true, broken)).not.toThrow();
	});

	it("is kept and announced through the old names", () => {
		const store = memory();
		const seen: boolean[] = [];
		const off = onShareChange((on) => seen.push(on));
		writePreference("shareWithPeers", true, store);
		expect(store.data.get(PREFERENCES.shareWithPeers.key)).toBe("on");
		expect(readPreference("shareWithPeers", store)).toBe(true);
		writePreference("shareWithPeers", false, store);
		off();
		writePreference("shareWithPeers", true, store);
		expect(seen).toEqual([true, false]);
	});
});
