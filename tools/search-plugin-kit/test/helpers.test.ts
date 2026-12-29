import { describe, expect, it } from "vitest";
import { parseMagnet } from "@magnet-stream/engine/magnet";
import { magnetFor, parseSize } from "../src/index.ts";

describe("magnetFor", () => {
	const hex = "0123456789abcdef0123456789abcdef01234567";

	it("takes 40 hex digits or 32 base32 characters", () => {
		expect(magnetFor(` ${hex.toUpperCase()} `, "A film")).toBe(`magnet:?xt=urn:btih:${hex}&dn=A%20film`);
		expect(magnetFor("AERUKZ4JVPG66AJDIVTYTK6N54ASGRLH", "A")).toBe(`magnet:?xt=urn:btih:${hex}&dn=A`);
	});

	it("adds the trackers and web seeds that are addresses, encoded", () => {
		const magnet = magnetFor(hex, "A & B\n", ["udp://tracker.example.org:1337/announce", "not a tracker"], ["https://seed.example.org/a?b=1&c=2"])!;
		expect(parseMagnet(magnet)).toMatchObject({ name: "A & B", trackers: ["udp://tracker.example.org:1337/announce"], webSeeds: ["https://seed.example.org/a?b=1&c=2"] });
	});

	it.each(["", "0123", `${hex}0`, `urn:btih:${hex}`, "g".repeat(40), undefined, 42])("is undefined for %o, never a magnet of something else", (bad) => {
		expect(magnetFor(bad as string, "A")).toBeUndefined();
	});
});

describe("parseSize", () => {
	const KB = 1024;
	const MB = KB * KB;
	const GB = MB * KB;

	it.each<[string, number]>([
		["123", 123],
		["123 B", 123],
		["1 byte", 1],
		["2 bytes", 2],
		["1 KB", KB],
		["1 KiB", KB],
		["1kb", KB],
		["1.4 GB", Math.round(1.4 * GB)],
		["1.4GB", Math.round(1.4 * GB)],
		["1.4 G", Math.round(1.4 * GB)],
		[" 700 MiB ", 700 * MB],
		["2 TB", 2 * GB * KB],
		["1,4 GB", Math.round(1.4 * GB)],
		["0,700 GB", Math.round(0.7 * GB)],
		["1,45 MB", Math.round(1.45 * MB)],
		["1,234 MB", 1234 * MB],
		["1,234,567 KB", 1_234_567 * KB],
		["1,234.5 MB", Math.round(1234.5 * MB)],
		["1.234,5 MB", Math.round(1234.5 * MB)],
		["1.234.567 KB", 1_234_567 * KB],
		["1 234 MB", 1234 * MB],
		["1\u00a0234,5\u00a0MB", Math.round(1234.5 * MB)],
		["1'234 MB", 1234 * MB],
		["1.234 GB", Math.round(1.234 * GB)],
	])("reads %o", (text, bytes) => {
		expect(parseSize(text)).toBe(bytes);
	});

	it.each([
		"",
		"GB",
		"-1",
		"-1 GB",
		"1.4",
		"1,234",
		"N/A",
		"unknown",
		"1.4 XB",
		"Size: 1.4 GB",
		"1.4 GB (1503238553 bytes)",
		"1..4 GB",
		".5 GB",
		"1. GB",
		"1,23,456 KB",
		"1.234.5 MB",
		"1,234.567,8 MB",
		"12 34 MB",
		"1 234'567 MB",
		"9999999999 TB",
		undefined,
		1500,
		null,
	])("is undefined for %o rather than a guess", (text) => {
		expect(parseSize(text as string)).toBeUndefined();
	});
});
