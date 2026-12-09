import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { libmediaDir } from "../../../scripts/libmedia-dir.mjs";
import manifest from "../../../scripts/codecs.json";
import { shippedWasmUrl, wasmFile } from "./codecs";

/**
 * libmedia's own decoder lookup, read from the installed bundle: the
 * `case"decoder":` branch of the function that names its wasm files.
 */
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

	it("names the same decoder file as libmedia for every codec it knows", () => {
		for (const [id, name] of lib.cases) expect(wasmFile("decoder", id), `codec ${id}`).toBe(`decode/${name}-simd.wasm`);
		for (const r of lib.ranges) {
			expect(wasmFile("decoder", r.from)).toBe(`decode/${r.name}-simd.wasm`);
			expect(wasmFile("decoder", r.to)).toBe(`decode/${r.name}-simd.wasm`);
			expect(wasmFile("decoder", r.from - 1)).not.toBe(`decode/${r.name}-simd.wasm`);
			expect(wasmFile("decoder", r.to + 1)).not.toBe(`decode/${r.name}-simd.wasm`);
		}
		// Codecs libmedia has no wasm for (subtitles, TrueHD): none.
		for (const id of [94214, 94216, 86060]) expect(wasmFile("decoder", id)).toBeNull();
	});

	it("names the resampler and stretch-pitcher like libmedia", () => {
		expect(lib.other).toContain("resampler=resample/resample");
		expect(lib.other).toContain("stretchpitcher=stretchpitch/stretchpitch");
		expect(wasmFile("resampler")).toBe("resample/resample-simd.wasm");
		expect(wasmFile("stretchpitcher")).toBe("stretchpitch/stretchpitch-simd.wasm");
	});

	it("ships every file the player can ask for (scripts/codecs.json)", () => {
		const shipped = new Set(Object.keys(manifest.files));
		const wanted = new Set([
			...[...lib.cases.values(), ...lib.ranges.map((r) => r.name)].map((n) => `decode/${n}-simd.wasm`),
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
		// No SIMD: the -atomic and plain builds are not shipped.
		expect(shippedWasmUrl("decoder", 173, base, false)).toBeNull();
	});
});
