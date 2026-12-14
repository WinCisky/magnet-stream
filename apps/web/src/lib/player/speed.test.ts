import { describe, expect, it } from "vitest";
import {
	MAX_RATE,
	MIN_RATE,
	RATE_KEY,
	RATE_PRESETS,
	effectiveBitrate,
	formatRate,
	isPreset,
	loadRate,
	normalizeRate,
	parseRate,
	rateForKey,
	saveRate,
	stepRate,
} from "./speed";

function memoryStorage(initial?: string) {
	const items = new Map<string, string>();
	if (initial !== undefined) items.set(RATE_KEY, initial);
	return {
		items,
		getItem: (key: string) => items.get(key) ?? null,
		setItem: (key: string, value: string) => void items.set(key, value),
	};
}

describe("normalizeRate", () => {
	it("clamps to [1, 3]", () => {
		expect(normalizeRate(0.5)).toBe(MIN_RATE);
		expect(normalizeRate(-2)).toBe(1);
		expect(normalizeRate(3.5)).toBe(MAX_RATE);
		expect(normalizeRate(100)).toBe(3);
	});

	it("rounds to 0.05, as exact decimals", () => {
		expect(normalizeRate(1.34)).toBe(1.35);
		expect(normalizeRate(1.3500000000000001)).toBe(1.35);
		expect(normalizeRate(1.024)).toBe(1);
		expect(normalizeRate(1.026)).toBe(1.05);
		expect(normalizeRate(2.976)).toBe(3);
		for (let i = 20; i <= 60; i++) expect(normalizeRate(i * 0.05)).toBe(Number((i / 20).toFixed(2)));
	});

	it("is 1 for anything not a finite number", () => {
		expect(normalizeRate(Number.NaN)).toBe(1);
		expect(normalizeRate(Number.POSITIVE_INFINITY)).toBe(1);
		expect(normalizeRate("2" as unknown as number)).toBe(1);
	});
});

describe("stepRate", () => {
	it("steps by 0.05 without drifting", () => {
		let rate = 1;
		for (let i = 0; i < 7; i++) rate = stepRate(rate, 0.05);
		expect(rate).toBe(1.35);
		for (let i = 0; i < 7; i++) rate = stepRate(rate, -0.05);
		expect(rate).toBe(1);
	});

	it("stays within the ends", () => {
		expect(stepRate(1, -0.05)).toBe(1);
		expect(stepRate(3, 0.05)).toBe(3);
		expect(stepRate(2.9, 0.25)).toBe(3);
	});
});

describe("rateForKey", () => {
	it("steps by 0.25 on > and <, like YouTube", () => {
		expect(rateForKey(">", 1)).toBe(1.25);
		expect(rateForKey(">", 1.35)).toBe(1.6);
		expect(rateForKey("<", 1.5)).toBe(1.25);
		expect(rateForKey("<", 1.1)).toBe(1);
		expect(rateForKey(">", 2.9)).toBe(3);
	});

	it("goes from 1 to 3 in eight presses and back", () => {
		let rate = 1;
		for (let i = 0; i < 8; i++) rate = rateForKey(">", rate)!;
		expect(rate).toBe(3);
		expect(rateForKey(">", rate)).toBe(3);
		for (let i = 0; i < 8; i++) rate = rateForKey("<", rate)!;
		expect(rate).toBe(1);
	});

	it("ignores other keys", () => {
		expect(rateForKey(".", 1)).toBeNull();
		expect(rateForKey(",", 1)).toBeNull();
		expect(rateForKey("ArrowRight", 1)).toBeNull();
	});
});

describe("formatRate", () => {
	it("shows two decimals at most, trailing zeros trimmed", () => {
		expect(formatRate(1)).toBe("1");
		expect(formatRate(1.25)).toBe("1.25");
		expect(formatRate(1.35)).toBe("1.35");
		expect(formatRate(1.3)).toBe("1.3");
		expect(formatRate(2)).toBe("2");
		expect(formatRate(1.3500000000000001)).toBe("1.35");
	});
});

describe("isPreset", () => {
	it("matches exactly", () => {
		for (const preset of RATE_PRESETS) expect(isPreset(preset)).toBe(true);
		expect(isPreset(1.35)).toBe(false);
		expect(isPreset(1.55)).toBe(false);
		expect(isPreset(stepRate(1.45, 0.05))).toBe(true);
	});
});

describe("parseRate (sessionStorage is untrusted)", () => {
	it("reads what saveRate wrote", () => {
		expect(parseRate("1.35")).toBe(1.35);
		expect(parseRate("2")).toBe(2);
		expect(parseRate("3")).toBe(3);
	});

	it("clamps and rounds numbers out of the grid", () => {
		expect(parseRate("0.5")).toBe(1);
		expect(parseRate("9")).toBe(3);
		expect(parseRate("1.337")).toBe(1.35);
	});

	it("is 1 for garbage", () => {
		for (const bad of [null, undefined, "", " ", "abc", "1.5x", "NaN", "Infinity", "-2", "1e3", "0x2", "1,5", "2.", ".5", "1.5.1", "1".repeat(400)]) {
			expect(parseRate(bad), String(bad)).toBe(1);
		}
	});
});

describe("loadRate / saveRate", () => {
	it("keeps the rate in the session's storage", () => {
		const storage = memoryStorage();
		expect(loadRate(storage)).toBe(1);
		saveRate(1.35, storage);
		expect(storage.items.get(RATE_KEY)).toBe("1.35");
		expect(loadRate(storage)).toBe(1.35);
		saveRate(7, storage);
		expect(loadRate(storage)).toBe(3);
	});

	it("reads a tampered value as 1, or clamped", () => {
		expect(loadRate(memoryStorage("<script>"))).toBe(1);
		expect(loadRate(memoryStorage("100"))).toBe(3);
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
		expect(loadRate(throwing)).toBe(1);
		expect(() => saveRate(2, throwing)).not.toThrow();
		expect(loadRate(null)).toBe(1);
		expect(() => saveRate(2, null)).not.toThrow();
	});
});

describe("effectiveBitrate", () => {
	it("is the bitrate times the rate", () => {
		expect(effectiveBitrate(400_000, 1)).toBe(400_000);
		expect(effectiveBitrate(400_000, 1.5)).toBe(600_000);
		expect(effectiveBitrate(400_000, 3)).toBe(1_200_000);
		expect(effectiveBitrate(400_000, 9)).toBe(1_200_000);
	});
});
