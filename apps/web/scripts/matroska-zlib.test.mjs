import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { deflateRawSync, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { libmediaDir } from "./libmedia-dir.mjs";
import { inflateBlock } from "./matroska-zlib.mjs";
import { patchChunk } from "./vite-libmedia.mjs";

const text = (s) => new TextEncoder().encode(s);

describe("inflateBlock", () => {
	it("inflates zlib, as mkvmerge writes subtitle frames", async () => {
		const line = text("Ciao, <i>mondo</i>\nsecond line");
		expect(await inflateBlock(deflateSync(line))).toEqual(line);
	});

	it("inflates raw deflate too", async () => {
		const line = text("raw");
		expect(await inflateBlock(deflateRawSync(line))).toEqual(line);
	});

	it("gives back data that isn't compressed as is", async () => {
		const junk = Uint8Array.of(1, 2, 3, 4, 5);
		expect(await inflateBlock(junk)).toEqual(junk);
	});

	it("doesn't inflate past 16 MiB (a hostile block)", async () => {
		const bomb = deflateSync(new Uint8Array(17 * 1024 * 1024));
		const out = await inflateBlock(bomb);
		expect(out.length).toBe(bomb.length);
	});

	it("still works once injected as source (no outside references)", async () => {
		const source = `export default (${inflateBlock.toString()})`;
		const { default: injected } = await import(`data:text/javascript,${encodeURIComponent(source)}`);
		expect(await injected(deflateSync(text("x")))).toEqual(text("x"));
	});
});

describe("libmedia patches", () => {
	const dir = fileURLToPath(new URL("dist/esm/", libmediaDir()));
	const chunks = readdirSync(dir).filter((n) => /^\d+\.avplayer\.js$/.test(n));

	it("inflate zlib blocks in every copy of the Matroska demuxer", () => {
		const demuxers = chunks.map((n) => readFileSync(dir + n, "utf8")).filter((c) => c.includes("not support compression stream"));
		expect(demuxers.length).toBeGreaterThan(0);
		for (const code of demuxers) {
			const patched = patchChunk(code);
			expect(patched).toContain("0===e.compression.algo?(o=await(async function inflateBlock(");
		}
	});
});
