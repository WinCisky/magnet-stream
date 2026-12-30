import { describe, expect, it } from "vitest";
import {
	formatBytesFixed,
	formatEtaFixed,
	formatPercentFixed,
	formatRateFixed,
	isVideoFile,
	nameParts,
	partialPercent,
	UNKNOWN,
} from "./files";

describe("isVideoFile", () => {
	it("goes by the extension, in any case", () => {
		for (const name of ["a.mkv", "A.MP4", "VIDEO_TS/VTS_01_1.VOB", "BDMV/STREAM/00001.m2ts", "clip.MTS", "film.divx", "a.asf", "A.WMV", "b.rm", "b.rmvb", "c.ogm", "d.MXF"]) expect(isVideoFile(name), name).toBe(true);
		for (const name of ["a.srt", "VTS_01_0.IFO", "a.vob.txt", ""]) expect(isVideoFile(name), name).toBe(false);
	});
});

describe("nameParts", () => {
	it("cuts after separators and loses nothing", () => {
		const name = "Season 1/Show.S01E01.1080p_WEB-DL.mkv";
		expect(nameParts(name)).toEqual(["Season ", "1/", "Show.", "S01E01.", "1080p_", "WEB-", "DL.", "mkv"]);
		expect(nameParts(name).join("")).toBe(name);
		expect(nameParts("plain")).toEqual(["plain"]);
	});
});

describe("partialPercent", () => {
	it("never shows a partial file as 0 % or 100 %", () => {
		expect(partialPercent(1, 1000)).toBe("<1 %");
		expect(partialPercent(370, 1000)).toBe("37 %");
		expect(partialPercent(999, 1000)).toBe("99 %");
		expect(partialPercent(0, 0)).toBe("<1 %");
	});
});

describe("stable formatters", () => {
	it("sizes and rates always have one decimal and a unit from KB up", () => {
		const sizes = [0, 1, 512, 1024, 1500, 1000 * 1024, 1023 * 1024 + 900, 5 * 1024 ** 2, 123.4 * 1024 ** 2, 1.4 * 1024 ** 3, 999 * 1024 ** 3, 3.2 * 1024 ** 4];
		for (const b of sizes) {
			expect(formatBytesFixed(b)).toMatch(/^\d{1,3}\.\d\u00a0(KB|MB|GB|TB)$/);
			expect(formatRateFixed(b)).toMatch(/^\d{1,3}\.\d\u00a0(KB|MB|GB|TB)\/s$/);
		}
	});

	it("formats sizes with one decimal and a unit that steps up before four digits", () => {
		expect(formatBytesFixed(0)).toBe("0.0\u00a0KB");
		expect(formatBytesFixed(512)).toBe("0.5\u00a0KB");
		expect(formatBytesFixed(1536 * 1024)).toBe("1.5\u00a0MB");
		expect(formatBytesFixed(123.4 * 1024 ** 2)).toBe("123.4\u00a0MB");
		expect(formatBytesFixed(999.94 * 1024)).toBe("999.9\u00a0KB");
		expect(formatBytesFixed(999.96 * 1024)).toBe("1.0\u00a0MB");
		expect(formatBytesFixed(1.4 * 1024 ** 3)).toBe("1.4\u00a0GB");
		expect(formatRateFixed(2.1 * 1024 ** 2)).toBe("2.1\u00a0MB/s");
		expect(formatBytesFixed(-5)).toBe("0.0\u00a0KB");
	});

	it("percentages have one decimal and never read 100.0 before the end", () => {
		expect(formatPercentFixed(8.54)).toBe("8.5");
		expect(formatPercentFixed(42.36)).toBe("42.3");
		expect(formatPercentFixed(99.97)).toBe("99.9");
		expect(formatPercentFixed(100)).toBe("99.9");
		expect(formatPercentFixed(100, true)).toBe("100.0");
		expect(formatPercentFixed(-3)).toBe("0.0");
		expect(formatPercentFixed(Number.NaN)).toBe("0.0");
		expect(formatPercentFixed(99.99, true)).toBe("100.0");
		for (const p of [0, 9.9, 10, 55.5, 99.9, 99.99]) expect(formatPercentFixed(p)).toMatch(/^\d{1,2}\.\d$/);
	});

	it("remaining times read m:ss, h:mm:ss from an hour", () => {
		expect(formatEtaFixed(0)).toBe("0:00");
		expect(formatEtaFixed(59.6)).toBe("1:00");
		expect(formatEtaFixed(9 * 60 + 59)).toBe("9:59");
		expect(formatEtaFixed(12 * 60 + 3)).toBe("12:03");
		expect(formatEtaFixed(3600)).toBe("1:00:00");
		expect(formatEtaFixed(1e9)).toBe("99:59:59");
		expect(formatEtaFixed(Number.NaN)).toBe(UNKNOWN);
		expect(formatEtaFixed(Number.POSITIVE_INFINITY)).toBe(UNKNOWN);
	});

	it("sizes and rates that aren't finite numbers read as unknown", () => {
		for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			expect(formatBytesFixed(bad)).toBe(UNKNOWN);
			expect(formatRateFixed(bad)).toBe(UNKNOWN);
		}
	});
});
