import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	LIST_SCHEMA,
	PLUGIN_SCHEMA,
	RESULTS_SCHEMA,
	cleanQuery,
	cleanText,
	parseDocument,
	parseResolved,
	parseResults,
} from "../src/index.ts";

const ADDRESS = "https://plugin.example.org/token/manifest.json";
const HASH = "0123456789abcdef0123456789abcdef01234567";
const V2 = "ab".repeat(32);

const manifest = (fields: Record<string, unknown> = {}) => ({
	schema: PLUGIN_SCHEMA,
	id: "org.example.films",
	name: "Films",
	version: "1.0.0",
	search: "/search",
	...fields,
});
const list = (fields: Record<string, unknown> = {}) => ({
	schema: LIST_SCHEMA,
	name: "Example plugins",
	plugins: [{ name: "Films", manifest: ADDRESS }],
	...fields,
});
const page = (results: unknown[], fields: Record<string, unknown> = {}) => ({ schema: RESULTS_SCHEMA, results, ...fields });
const result = (fields: Record<string, unknown> = {}) => ({ title: "A film", magnet: `magnet:?xt=urn:btih:${HASH}`, ...fields });

function plugin(fields: Record<string, unknown>, address = ADDRESS) {
	const r = parseDocument(manifest(fields), address);
	return r.ok && r.value.kind === "plugin" ? r.value.plugin : r.ok ? "list" : r.failure;
}
function entries(plugins: unknown, address = "https://lists.example.org/a/list.json") {
	const r = parseDocument(list({ plugins }), address);
	return r.ok && r.value.kind === "list" ? r.value.list : r.ok ? "plugin" : r.failure;
}
const only = (fields: Record<string, unknown>, canResolve = true) => parseResults(page([result(fields)]), canResolve)?.results[0];
const INVALID = { code: "invalid", document: "plugin" };

describe("the examples of docs/search-plugins.md", () => {
	const text = readFileSync(new URL("../../../docs/search-plugins.md", import.meta.url), "utf8");
	const examples = [...text.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1]) as { schema: string });
	const example = (schema: string) => examples.find((e) => e.schema === schema);

	it("are all accepted whole", () => {
		expect(examples).toHaveLength(3);
		expect(parseDocument(example(PLUGIN_SCHEMA), ADDRESS)).toEqual({
			ok: true,
			value: {
				kind: "plugin",
				plugin: {
					address: ADDRESS,
					id: "org.example.internet-archive",
					name: "Internet Archive",
					version: "1.0.0",
					description: "Public-domain and freely shared films from archive.org.",
					search: "https://plugin.example.org/search",
				},
			},
		});
		expect(parseDocument(example(LIST_SCHEMA), "https://raw.githubusercontent.com/a/b/main/list.json")).toEqual({
			ok: true,
			value: {
				kind: "list",
				list: {
					name: "Example plugins",
					entries: [
						{ name: "Internet Archive", description: "Public-domain and freely shared films.", address: "https://ia-search.example.org/manifest.json" },
					],
					unreadable: 0,
				},
			},
		});
		const parsed = parseResults(example(RESULTS_SCHEMA), true);
		expect(parsed).toMatchObject({ next: "2", dropped: 0 });
		expect(parsed?.results).toEqual([
			{
				title: "Night of the Living Dead (1968) 1080p",
				magnet: expect.stringContaining(`magnet:?xt=urn:btih:${HASH}&dn=Night`),
				size: 1503238553,
				seeders: 120,
				leechers: 4,
				published: "2008-05-30",
			},
			{ title: "Night of the Living Dead (1968) 720p", ref: "/torrent/12345" },
		]);
		expect(parsed?.results[0].magnet).toContain(`&tr=${encodeURIComponent("udp://tracker.example.org:1337/announce")}`);
	});
});

describe("a manifest", () => {
	it("has its URLs made absolute, their own query kept", () => {
		expect(plugin({ search: "search?lang=en", resolve: "https://plugin.example.org/resolve#x", extra: 1 })).toEqual({
			address: ADDRESS,
			id: "org.example.films",
			name: "Films",
			version: "1.0.0",
			search: "https://plugin.example.org/token/search?lang=en",
			resolve: "https://plugin.example.org/resolve",
		});
	});

	it("may only search on its own origin", () => {
		for (const url of [
			"https://other.example.org/search",
			"//other.example.org/search",
			"http://plugin.example.org/search",
			"https://plugin.example.org:8443/search",
			"blob:https://plugin.example.org/0",
			"data:application/json,{}",
		]) {
			expect(plugin({ search: url }), url).toEqual({ code: "other_origin" });
			expect(plugin({ resolve: url }), url).toEqual({ code: "other_origin" });
		}
		expect(plugin({ search: "http://localhost:9999/search" }, "http://localhost:8787/manifest.json")).toEqual({ code: "other_origin" });
		expect(plugin({}, "http://localhost:8787/manifest.json")).toMatchObject({ search: "http://localhost:8787/search" });
	});

	it("is refused when a field breaks its rule", () => {
		for (const fields of [
			{ id: "ab" },
			{ id: "a".repeat(65) },
			{ id: "Org.Example" },
			{ id: 12345 },
			{ name: "" },
			{ name: " \u202e\u0000 " },
			{ name: "\u200b" },
			{ name: "\u3164 \u2800" },
			{ name: "n".repeat(61) },
			{ name: null },
			{ version: "" },
			{ version: 1 },
			{ version: "\u2060" },
			{ version: "1".repeat(33) },
			{ description: "d".repeat(301) },
			{ description: null },
			{ search: undefined },
			{ search: 1 },
			{ search: "https://" },
			{ search: "https://user:pass@plugin.example.org/search" },
			{ resolve: null },
		]) expect(plugin(fields), JSON.stringify(fields)).toEqual(INVALID);
	});

	it("has no description when nothing of it can be seen", () => {
		expect(plugin({ description: "\u3164\n\u200b" })).not.toHaveProperty("description");
	});

	it("is accepted at the edge of each rule", () => {
		expect(
			plugin({ id: "a-1", name: "𝕏".repeat(60), version: "1".repeat(32), description: "d".repeat(300) }),
		).toMatchObject({ id: "a-1", name: "𝕏".repeat(60) });
		expect(plugin({ id: "a".repeat(64), description: "" })).not.toHaveProperty("description");
	});

	it("tells a newer version from something else", () => {
		for (const schema of ["magnet-stream.search-plugin/2", "magnet-stream.search-list/12"]) {
			expect(parseDocument({ schema }, ADDRESS)).toEqual({ ok: false, failure: { code: "newer_version" } });
		}
		for (const json of [
			null,
			[],
			"text",
			{},
			{ schema: 1 },
			{ schema: "" },
			{ schema: "magnet-stream.search-plugin/0" },
			{ schema: "magnet-stream.search-plugin/x" },
			{ schema: RESULTS_SCHEMA },
			{ id: "org.stremio.addon", resources: ["stream"] },
		]) expect(parseDocument(json, ADDRESS)).toEqual({ ok: false, failure: { code: "not_a_plugin" } });
	});

	it("is refused at an address that isn't allowed", () => {
		expect(plugin({}, "http://plugin.example.org/manifest.json")).toEqual({ code: "not_https" });
		expect(plugin({}, "https://192.168.1.1/manifest.json")).toEqual({ code: "private_host" });
		expect(plugin({}, "nonsense")).toEqual({ code: "not_an_address" });
	});
});

describe("a list", () => {
	it("keeps the entries it refuses, with the reason, and counts the unreadable ones", () => {
		expect(
			entries([
				{ name: "Relative", manifest: "../b/manifest.json" },
				{ name: "Described", description: "Films.", manifest: "https://plugin.example.org/manifest.json#x" },
				{ name: "Http", manifest: "http://plugin.example.org/manifest.json" },
				{ name: "Mine", description: "Yours.", manifest: "http://localhost:8787/manifest.json" },
				{ name: "Mine too", manifest: "https://127.0.0.1/manifest.json" },
				{ name: "Router", manifest: "https://192.168.1.1/manifest.json" },
				{ name: "Login", manifest: "https://user:pass@plugin.example.org/" },
				{ name: "Broken", manifest: "https://" },
				{ name: "None" },
				{ manifest: ADDRESS },
				{ name: "\u3164", manifest: ADDRESS },
				{ name: "Long", description: "d".repeat(301), manifest: ADDRESS },
				"text",
				null,
			]),
		).toEqual({
			name: "Example plugins",
			entries: [
				{ name: "Relative", address: "https://lists.example.org/b/manifest.json" },
				{ name: "Described", description: "Films.", address: "https://plugin.example.org/manifest.json" },
				{ name: "Http", refused: "not_https" },
				{ name: "Mine", description: "Yours.", refused: "own_computer" },
				{ name: "Mine too", refused: "own_computer" },
				{ name: "Router", refused: "private_host" },
				{ name: "Login", refused: "credentials" },
				{ name: "Broken", refused: "not_an_address" },
				{ name: "None", refused: "not_an_address" },
			],
			unreadable: 5,
		});
	});

	it("on this computer may not name this computer either", () => {
		expect(entries([{ name: "Next door", manifest: "manifest.json" }], "http://localhost:8787/list.json")).toMatchObject({
			entries: [{ name: "Next door", refused: "own_computer" }],
		});
	});

	it("is refused whole when its name or its plugins are wrong", () => {
		const entry = { name: "Films", manifest: ADDRESS };
		for (const plugins of [undefined, null, {}, [], Array(101).fill(entry)]) {
			expect(entries(plugins)).toEqual({ code: "invalid", document: "list" });
		}
		expect(parseDocument(list({ name: "" }), ADDRESS)).toEqual({ ok: false, failure: { code: "invalid", document: "list" } });
		expect(entries(Array(100).fill(entry))).toMatchObject({ unreadable: 0 });
	});
});

describe("a page of results", () => {
	it("is refused when the document is wrong", () => {
		for (const json of [
			null,
			[],
			{},
			{ schema: "magnet-stream.search-results/2", results: [] },
			{ schema: RESULTS_SCHEMA },
			page(undefined as never),
			page({} as never),
			page(Array(201).fill(result())),
		]) expect(parseResults(json, true)).toBeUndefined();
		expect(parseResults(page([]), true)).toEqual({ results: [], dropped: 0 });
		expect(parseResults(page(Array(200).fill(result())), true)?.results).toHaveLength(200);
	});

	it("drops the results that break a rule and keeps the others", () => {
		const bad = [
			null,
			"text",
			[],
			{},
			result({ title: undefined }),
			result({ title: "" }),
			result({ title: "\u202e" }),
			result({ title: "\u200b\u200d \u3164" }),
			result({ title: "t".repeat(513) }),
			result({ magnet: undefined }),
			result({ ref: "1" }),
			result({ magnet: null }),
			result({ magnet: "https://example.org/a.torrent" }),
			result({ magnet: `magnet:?xt=urn:btih:${HASH.slice(1)}` }),
			result({ magnet: `magnet:?xt=urn:btih:${HASH}&dn=${"a".repeat(8192)}` }),
			result({ magnet: undefined, ref: "" }),
			result({ magnet: undefined, ref: 12345 }),
			result({ magnet: undefined, ref: "r".repeat(1025) }),
			result({ magnet: undefined, ref: "\ud800" }),
			result({ size: -1 }),
			result({ size: 1.5 }),
			result({ size: null }),
			result({ size: "1.4 GB" }),
			result({ size: Number.POSITIVE_INFINITY }),
			result({ seeders: -1 }),
			result({ seeders: Number.NaN }),
			result({ seeders: "N/A" }),
			result({ leechers: 2 ** 53 }),
			result({ published: "" }),
			result({ published: null }),
			result({ published: 1212105600 }),
			result({ published: "30/05/2008" }),
			result({ published: "2008-05" }),
			result({ published: "2008-02-30" }),
			result({ published: "2008-13-01" }),
			result({ published: "2008-05-30T18:00:00" }),
			result({ published: "2008-05-30T25:00:00Z" }),
		];
		for (const b of bad) expect(parseResults(page([b]), true), JSON.stringify(b)).toEqual({ results: [], dropped: 1 });
		const parsed = parseResults(page([...bad, result()]), true);
		expect(parsed).toMatchObject({ dropped: bad.length, results: [{ title: "A film" }] });
	});

	it("accepts each rule at its edge", () => {
		expect(only({ title: "é".repeat(512) })?.title).toHaveLength(512);
		expect(only({ magnet: undefined, ref: "r".repeat(1024) })?.ref).toHaveLength(1024);
		expect(Object.is(only({ size: -0 })?.size, 0)).toBe(true);
		expect(only({ size: 0, seeders: 0, leechers: 0 })).toMatchObject({ size: 0, seeders: 0, leechers: 0 });
		for (const published of ["2008-02-29", "2008-05-30T18:00:00Z", "2008-05-30T18:00Z", "2008-05-30T18:00:00.123456+02:00"]) {
			expect(only({ published })).toMatchObject({ published });
		}
		expect(only({ magnet: `magnet:?xt=urn:btih:${"A".repeat(32)}` })).toBeDefined();
	});

	it("drops a ref that no resolve can open", () => {
		expect(only({ magnet: undefined, ref: "1" }, true)).toEqual({ title: "A film", ref: "1" });
		expect(only({ magnet: undefined, ref: "1" }, false)).toBeUndefined();
	});

	it("reads a next that breaks its rule as the last page", () => {
		for (const next of [undefined, null, "", 2, "n".repeat(513), "\udc00"]) {
			expect(parseResults(page([], { next }), true)).toEqual({ results: [], dropped: 0 });
		}
		for (const next of ["2", " \n", "n".repeat(512)]) expect(parseResults(page([], { next }), true)?.next).toBe(next);
	});

	it("rebuilds magnets: peers are gone, trackers and web seeds stay, the title is the name", () => {
		const magnet = `magnet:?xt=urn:btih:${HASH.toUpperCase()}&xt=urn:btmh:1220${V2}&dn=Else&x.pe=10.0.0.1:80&x.pe=1.2.3.4:6881&tr=udp://t.example.org:1&ws=https://w.example.org/a&so=1`;
		expect(only({ magnet })?.magnet).toBe(
			`magnet:?xt=urn:btih:${HASH}&xt=urn:btmh:1220${V2}&dn=A%20film&ws=https%3A%2F%2Fw.example.org%2Fa&tr=udp%3A%2F%2Ft.example.org%3A1`,
		);
	});
});

describe("a resolve answer", () => {
	it("gives a rebuilt magnet or nothing", () => {
		expect(parseResolved({ magnet: `magnet:?xt=urn:btih:${HASH}&dn=A%0Afilm&x.pe=1.2.3.4:6881` })).toBe(`magnet:?xt=urn:btih:${HASH}&dn=A%20film`);
		for (const json of [null, [], {}, { magnet: 1 }, { magnet: "" }, { magnet: "magnet:?dn=x" }, `magnet:?xt=urn:btih:${HASH}`]) {
			expect(parseResolved(json)).toBeUndefined();
		}
	});
});

describe("text", () => {
	it("is one line without the characters that lie about it", () => {
		expect(cleanText("  a\u0000b\u202ecod.exe\u2066\u200f\r\n\tc \u0000 d\ud800 ")).toBe("abcod.exe c d");
		expect(cleanText("<b>𝕏 & é</b>")).toBe("<b>𝕏 & é</b>");
	});

	it("is nothing when nothing of it can be seen", () => {
		const invisible = [0x00ad, 0x034f, 0x115f, 0x1160, 0x17b4, 0x180e, 0x200b, 0x200c, 0x200d, 0x2060, 0x2064, 0x2800, 0x3164, 0xfe0f, 0xfeff, 0xffa0, 0xfff9, 0xfffc, 0x1d173, 0xe0020, 0xe0100];
		for (const code of invisible) expect(cleanText(` ${String.fromCodePoint(code)}\t${String.fromCodePoint(code)} `), code.toString(16)).toBe("");
		expect(cleanQuery("\u200b\u3164")).toEqual({ ok: false, failure: "empty" });
	});

	it("keeps the marks and the invisible characters that words and emoji need", () => {
		for (const text of [
			"👩🏽‍❤️‍👨🏻 & 👨‍👩‍👧‍👦",
			"🏴󠁧󠁢󠁥󠁮󠁧󠁿 1️⃣",
			"می‌خواهم",
			"क्‍ष ക്‍",
			"Tie\u0302\u0301ng Vie\u0323\u0302t",
			"בְּרֵאשִׁ֖ית",
			"ที่นี่",
			"a\u200bb",
		]) expect(cleanText(text), text).toBe(text);
	});

	it("doesn't let marks pile up over the lines around, whatever is put between them", () => {
		expect(cleanText(`Z${"\u030d".repeat(500)}x`)).toBe(`Z${"\u030d".repeat(6)}x`);
		expect(cleanText(`Z${"\u030d\u200d\u0489\u034f\u202e".repeat(100)}`)).toHaveLength(7);
	});

	it("makes a query, or says why not", () => {
		expect(cleanQuery("  night of\tthe  living dead ")).toEqual({ ok: true, value: "night of the living dead" });
		expect(cleanQuery("𝕏".repeat(200)).ok).toBe(true);
		expect(cleanQuery("a".repeat(201))).toEqual({ ok: false, failure: "too_long" });
		expect(cleanQuery(" \u0000 ")).toEqual({ ok: false, failure: "empty" });
		expect(cleanQuery(`see MAGNET:?xt=${"a".repeat(300)}`)).toEqual({ ok: false, failure: "magnet" });
		expect(cleanQuery("mag\u200enet:?xt=1")).toEqual({ ok: false, failure: "magnet" });
	});
});
