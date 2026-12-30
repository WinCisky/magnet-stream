import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { codecOfFourcc } from "./codec-tags.mjs";
import { libmediaDir } from "./libmedia-dir.mjs";
import { PATCHES, patchChunk } from "./vite-libmedia.mjs";

const tag = (s) => s.charCodeAt(0) | (s.charCodeAt(1) << 8) | (s.charCodeAt(2) << 16) | (s.charCodeAt(3) << 24);

describe("codecOfFourcc", () => {
	const table = { [tag("XVID")]: 12, [tag("DIV3")]: 16, [tag("h264")]: 27, [tag("dvsd")]: 24 };

	it("finds a FourCC written in another case", () => {
		for (const [fourcc, id] of Object.entries({ XVID: 12, xvid: 12, XviD: 12, div3: 16, h264: 27, H264: 27, DVSD: 24 })) {
			expect(codecOfFourcc(table, tag(fourcc)), fourcc).toBe(id);
		}
	});

	it("is 0 for one it doesn't know", () => {
		expect(codecOfFourcc(table, tag("cvid"))).toBe(0);
		expect(codecOfFourcc(table, 0)).toBe(0);
	});

	it("still works once injected as source (no outside references)", async () => {
		const { default: injected } = await import(`data:text/javascript,${encodeURIComponent(`export default (${codecOfFourcc})`)}`);
		expect(injected(table, tag("div3"))).toBe(16);
	});
});

describe("libmedia patches", () => {
	const dir = fileURLToPath(new URL("dist/esm/", libmediaDir()));
	const chunks = readdirSync(dir)
		.filter((n) => /^(\d+\.)?avplayer\.js$/.test(n))
		.map((n) => readFileSync(dir + n, "utf8"));
	const patched = chunks.map(patchChunk);
	const all = patched.join("\n");

	it("all find what they change in the installed libmedia", () => {
		for (const { what, marker } of PATCHES) expect(chunks.some((c) => c.includes(marker)), what).toBe(true);
	});

	it("fail the build when libmedia changes under them", () => {
		for (const { what, marker } of PATCHES) expect(() => patchChunk(`/* ${marker} */`), what).toThrow("update the patch");
	});

	it("leave code that parses", async () => {
		const { Script } = await import("node:vm");
		for (const code of patched) expect(() => new Script(code.replace(/^\s*(?:import|export)\b.*$/gm, "").replaceAll("import.meta", "({})").replace(/export\s*\{[^}]*\};?\s*$/, ""))).not.toThrow();
	});

	it("reach libmedia's heap by the names its AVI demuxer gives it", () => {
		const avi = chunks.find((c) => c.includes("packages/avformat/src/formats/IAviFormat.ts"));
		for (const use of ["const n=(0,h.sY)(o);", "(0,l.JW)(n,o)", "(0,f.NX)(a,n,o)", "(0,l.lW)(e,A.B5,", "c.M[17](a+16,i.f[17](a+16)", "(0,m.k)(c.currentDts,", "BigInt(p.NU)"]) {
			expect(avi, use).toContain(use);
		}
	});

	it("name the codecs the shipped decoders play", () => {
		expect(all).not.toMatch(/80:86016,85:86017/);
		expect(all).not.toContain('"A_MPEG/L2":86016');
		expect(all).not.toContain("V_MPEG1:1,");
		expect(all).not.toMatch(/"A_PCM\/[A-Z/]+"===\w+\.codecName/);
		expect(all).toMatch(/\(0,\w+\.A\)\("dtsc"\)\]:86020,\[\(0,\w+\.A\)\("dtsh"\)\]:86020/);
		expect(all).toMatch(/169:86020/);
		expect(all).toMatch(/\("WMV3"\)\]:71/);
	});

	it("read the format of a WAVEFORMATEXTENSIBLE from its GUID", () => {
		const found = [...all.matchAll(/\[(\w+)\.IC,\1\.mO,\1\.dd\]\.includes\((\w+)\.slice\(8\)\)\?\(\w+\.codecpar\.codecTag=(parseInt\([^;]*?,16\))/g)];
		expect(found.length).toBe(3);
		for (const [, , guid, tagRead] of found) expect(tagRead).toBe(`parseInt(${guid}.slice(2,4)+${guid}.slice(0,2),16)`);
		const ac3 = "0020000000001000800000AA00389B71";
		expect(parseInt(ac3.slice(2, 4) + ac3.slice(0, 2), 16)).toBe(0x2000);
		expect(all).toContain(`="${ac3.slice(8)}"`);
	});
});
