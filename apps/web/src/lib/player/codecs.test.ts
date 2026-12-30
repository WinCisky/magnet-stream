import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { libmediaDir } from "../../../scripts/libmedia-dir.mjs";
import manifest from "../../../scripts/codecs.json";
import { codecName, shippedWasmUrl, wasmFile } from "./codecs";

function libmediaDecoders(): {
	cases: Map<number, string>;
	ranges: { from: number; to: number; name: string }[];
	other: string[];
} {
	const code = readFileSync(new URL("dist/esm/avplayer.js", libmediaDir()), "utf8");
	const start = code.indexOf('case"decoder":');
	const end = code.indexOf('case"encoder":', start);
	expect(start, "libmedia's resource lookup changed: update codecs.ts").toBeGreaterThan(0);
	expect(end).toBeGreaterThan(start);
	const branch = code.slice(start, end);
	const file = /return`\$\{\w+\}\/decode\/(\w+)\$\{\w+\}\.wasm`/;
	const ranges: { from: number; to: number; name: string }[] = [];
	for (const m of branch.matchAll(/if\(\w+>(=?)(\d+)&&\w+<=(\d+)\)return`\$\{\w+\}\/decode\/(\w+)\$\{\w+\}\.wasm`/g)) {
		ranges.push({ from: Number(m[2]) + (m[1] === "=" ? 0 : 1), to: Number(m[3]), name: m[4] });
	}
	const cases = new Map<number, string>();
	let pending: number[] = [];
	for (const m of branch.matchAll(/case (\d+):|return`[^`]*`/g)) {
		if (m[1] !== undefined) {
			pending.push(Number(m[1]));
			continue;
		}
		const name = file.exec(m[0])?.[1];
		if (name) for (const id of pending) cases.set(id, name);
		pending = [];
	}
	const tail = code.slice(end, code.indexOf("}}}", end));
	const other = [...tail.matchAll(/case"(\w+)":return`\$\{\w+\}\/([\w/]+)\$\{\w+\}\.wasm`/g)].map((m) => `${m[1]}=${m[2]}`);
	return { cases, ranges, other };
}

describe("libmedia wasm files", () => {
	const lib = libmediaDecoders();

	it("reads a plausible lookup from the bundle", () => {
		expect(lib.cases.size).toBeGreaterThan(30);
		expect(lib.ranges.map((r) => r.name).sort()).toEqual(["adpcm", "pcm"]);
	});

	it("names the same decoder file as libmedia for every codec it knows, RealVideo aside", () => {
		// libmedia 1.3.1 sends RealVideo to a decoder that doesn't have it; `rv` is the one that does.
		const real = [5, 6, 68, 69];
		for (const [id, name] of lib.cases) {
			expect(wasmFile("decoder", id), `codec ${id}`).toBe(`decode/${real.includes(id) ? "rv" : name}-simd.wasm`);
		}
		expect(real.filter((id) => lib.cases.get(id) !== "msmpeg4"), "libmedia fixed RealVideo: drop the exception").toEqual([]);
	});

	it("covers libmedia's PCM and ADPCM ranges, with the 16-bit PCM it leaves out", () => {
		expect(lib.ranges.find((r) => r.name === "pcm")?.from, "libmedia fixed its PCM range: drop the exception").toBe(65537);
		for (const range of lib.ranges) {
			const r = range.name === "pcm" ? { ...range, from: 65536 } : range;
			expect(wasmFile("decoder", r.from)).toBe(`decode/${r.name}-simd.wasm`);
			expect(wasmFile("decoder", r.to)).toBe(`decode/${r.name}-simd.wasm`);
			expect(wasmFile("decoder", r.from - 1)).not.toBe(`decode/${r.name}-simd.wasm`);
			expect(wasmFile("decoder", r.to + 1)).not.toBe(`decode/${r.name}-simd.wasm`);
		}
		for (const id of [94214, 94216, 86060]) expect(wasmFile("decoder", id)).toBeNull();
	});

	it("names the resampler and stretch-pitcher like libmedia", () => {
		expect(lib.other).toContain("resampler=resample/resample");
		expect(lib.other).toContain("stretchpitcher=stretchpitch/stretchpitch");
		expect(wasmFile("resampler")).toBe("resample/resample-simd.wasm");
		expect(wasmFile("stretchpitcher")).toBe("stretchpitch/stretchpitch-simd.wasm");
	});

	it("names PCM and RealVideo for the viewer", () => {
		expect(codecName(65536)).toBe("pcm");
		expect([5, 6, 68, 69].map(codecName)).toEqual(["rv10", "rv20", "rv30", "rv40"]);
	});

	it("ships every file the player can ask for (scripts/codecs.json)", () => {
		const shipped = new Set(Object.keys(manifest.files));
		const wanted = new Set([
			...[...lib.cases.values(), ...lib.ranges.map((r) => r.name), "rv"].map((n) => `decode/${n}-simd.wasm`),
			"resample/resample-simd.wasm",
			"stretchpitch/stretchpitch-simd.wasm",
		]);
		expect([...wanted].filter((f) => !shipped.has(f))).toEqual([]);
	});

	it("gives libmedia a URL only for shipped SIMD files", () => {
		const base = "https://site.example/libmedia/";
		expect(shippedWasmUrl("decoder", 173, base, true)).toBe("https://site.example/libmedia/decode/hevc-simd.wasm");
		expect(shippedWasmUrl("resampler", undefined, base, true)).toBe("https://site.example/libmedia/resample/resample-simd.wasm");
		expect(shippedWasmUrl("decoder", 94214, base, true)).toBeNull();
		expect(shippedWasmUrl("decoder", undefined, base, true)).toBeNull();
		expect(shippedWasmUrl("decoder", 173, base, false)).toBeNull();
	});
});
