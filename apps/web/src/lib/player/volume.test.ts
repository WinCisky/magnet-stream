import { describe, expect, it } from "vitest";
import { DEFAULT_VOLUME, VOLUME_KEY, loadVolume, normalizeVolume, parseVolume, saveVolume } from "./volume";

function memoryStorage(initial?: string) {
	const items = new Map<string, string>();
	if (initial !== undefined) items.set(VOLUME_KEY, initial);
	return {
		items,
		getItem: (key: string) => items.get(key) ?? null,
		setItem: (key: string, value: string) => void items.set(key, value),
	};
}

describe("normalizeVolume", () => {
	it("clamps to [0, 1] on the 0.05 grid", () => {
		expect(normalizeVolume(-1)).toBe(0);
		expect(normalizeVolume(2)).toBe(1);
		expect(normalizeVolume(0.42)).toBe(0.4);
		expect(normalizeVolume(0.43)).toBe(0.45);
		expect(normalizeVolume(Number.NaN)).toBe(DEFAULT_VOLUME);
	});
});

describe("parseVolume", () => {
	it("reads a plain decimal in (0, 1]", () => {
		expect(parseVolume("0.35")).toBe(0.35);
		expect(parseVolume("1")).toBe(1);
		expect(parseVolume(" 0.5 ")).toBe(0.5);
	});

	it("is the default for 0 and for garbage", () => {
		for (const bad of [null, undefined, "", "0", "0.0", "abc", "-0.5", "2", "1e-1", "0x1", ".5", "0,5", "NaN", "1".repeat(400)]) {
			expect(parseVolume(bad), String(bad)).toBe(DEFAULT_VOLUME);
		}
	});
});

describe("loadVolume / saveVolume", () => {
	it("keeps the last audible volume", () => {
		const storage = memoryStorage();
		expect(loadVolume(storage)).toBe(1);
		saveVolume(0.35, storage);
		expect(storage.items.get(VOLUME_KEY)).toBe("0.35");
		expect(loadVolume(storage)).toBe(0.35);
		saveVolume(0, storage);
		expect(loadVolume(storage)).toBe(0.35);
		saveVolume(4, storage);
		expect(loadVolume(storage)).toBe(1);
	});

	it("survives storage that throws, or none", () => {
		const throwing = {
			getItem: () => {
				throw new Error("blocked");
			},
			setItem: () => {
				throw new Error("quota");
			},
		};
		expect(loadVolume(throwing)).toBe(1);
		expect(() => saveVolume(0.5, throwing)).not.toThrow();
		expect(loadVolume(null)).toBe(1);
		expect(() => saveVolume(0.5, null)).not.toThrow();
	});
});
