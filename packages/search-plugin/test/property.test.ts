import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseMagnet } from "@magnet-stream/engine/magnet";
import {
	LIST_SCHEMA,
	PLUGIN_SCHEMA,
	RESULTS_SCHEMA,
	checkAddress,
	cleanQuery,
	cleanText,
	mergeCopies,
	parseAddress,
	parseDocument,
	parseResolved,
	parseResults,
	toCopy,
	type Plugin,
	type SearchResult,
} from "../src/index.ts";

const ADDRESS = "https://plugin.example.org/manifest.json";
const tricky = fc.string({ unit: fc.constantFrom("a", " ", "\u0301", "\u200b", "\u200d", "\u2800", "\u3164", "\u202e", "\ud800"), maxLength: 30 });
const text = fc.oneof({ weight: 4, arbitrary: fc.string({ unit: "binary", maxLength: 80 }) }, { weight: 1, arbitrary: tricky });
const anything = fc.anything({ withNullPrototype: true, withBigInt: false });
const hash = fc.constantFrom("a", "b", "c", "d").map((c) => c.repeat(40));
const v2 = fc.constantFrom("1", "2").map((c) => c.repeat(64));
const magnet = fc
	.record({
		xt: fc.oneof(
			hash.map((h) => [`urn:btih:${h}`]),
			v2.map((h) => [`urn:btmh:1220${h}`]),
			fc.tuple(hash, v2).map(([a, b]) => [`urn:btih:${a}`, `urn:btmh:1220${b}`]),
		),
		dn: fc.option(text),
		tr: fc.array(fc.nat(20).map((n) => `udp://t${n}.example.org:1337/${"x".repeat(n * 20)}`), { maxLength: 30 }),
		ws: fc.array(fc.nat(9).map((n) => `https://w${n}.example.org/${"y".repeat(n * 50)}`), { maxLength: 3 }),
	})
	.map(({ xt, dn, tr, ws }) => {
		const parts = xt.map((x) => `xt=${x}`);
		if (dn !== null) parts.push(`dn=${encodeURIComponent(cleanText(dn))}`);
		for (const t of tr) parts.push(`tr=${encodeURIComponent(t)}`);
		for (const w of ws) parts.push(`ws=${encodeURIComponent(w)}`);
		return `magnet:?${parts.join("&")}&x.pe=1.2.3.4:6881`;
	});
const maybe = <T>(good: fc.Arbitrary<T>) => fc.oneof({ weight: 8, arbitrary: good as fc.Arbitrary<unknown> }, { weight: 1, arbitrary: anything });
const facts = {
	title: maybe(text),
	size: maybe(fc.nat()),
	seeders: maybe(fc.nat(50)),
	leechers: maybe(fc.nat(50)),
	published: maybe(fc.constantFrom("2008-05-30", "2008-05-30T18:00:00Z")),
};
const result = fc.oneof(
	fc.record({ ...facts, magnet: maybe(magnet) }, { requiredKeys: ["title"] }),
	fc.record({ ...facts, ref: maybe(text) }, { requiredKeys: ["title"] }),
);
const page = fc.record({ schema: fc.constant(RESULTS_SCHEMA), results: maybe(fc.array(maybe(result), { maxLength: 20 })), next: maybe(text) }, { requiredKeys: ["schema"] });
const url = fc.oneof(fc.webUrl({ withFragments: true, withQueryParameters: true }), fc.constantFrom("/search", "s?x=1#y", "http://localhost:1/", "//10.0.0.1/", "blob:https://plugin.example.org/1"), text);
const document = fc.oneof(
	fc.record(
		{ schema: fc.constant(PLUGIN_SCHEMA), id: maybe(fc.stringMatching(/^[a-z0-9.-]{1,70}$/)), name: maybe(text), version: maybe(text), description: maybe(text), search: maybe(url), resolve: maybe(url) },
		{ requiredKeys: ["schema", "id", "name", "version", "search"] },
	),
	fc.record({
		schema: fc.constant(LIST_SCHEMA),
		name: maybe(text),
		plugins: maybe(fc.array(maybe(fc.record({ name: maybe(text), description: maybe(text), manifest: maybe(url) }, { requiredKeys: ["name"] })), { maxLength: 8 })),
	}),
);
/** What a body can hold: `fc.anything()` also makes values that JSON has no way to write. */
const asJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value) ?? "null");
const count = (value: number | undefined) => value === undefined || (Number.isSafeInteger(value) && value >= 0);
const UNSAFE = /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u;

describe("properties", () => {
	it("nothing throws, whatever it is given", () => {
		fc.assert(
			fc.property(fc.oneof(anything, fc.jsonValue(), document, page), (value) => {
				for (const v of [value, asJson(value)]) {
					parseDocument(v, ADDRESS);
					parseResults(v, true);
					parseResolved(v);
				}
			}),
			{ numRuns: 3000 },
		);
		fc.assert(
			fc.property(fc.oneof(text, url), (value) => {
				parseAddress(value);
				parseDocument({ schema: PLUGIN_SCHEMA }, value);
				cleanQuery(value);
			}),
			{ numRuns: 3000 },
		);
	});

	it("results keep every limit, and parsing them again changes nothing", () => {
		let kept = 0;
		fc.assert(
			fc.property(page, (value) => {
				const parsed = parseResults(asJson(value), true);
				if (!parsed) return;
				for (const r of parsed.results) {
					kept++;
					expect(Object.getPrototypeOf(r)).toBe(Object.prototype);
					expect(r.title).not.toMatch(UNSAFE);
					expect([...r.title].length).toBeGreaterThan(0);
					expect(count(r.size) && count(r.seeders) && count(r.leechers)).toBe(true);
					expect((r.magnet === undefined) !== (r.ref === undefined)).toBe(true);
					if (r.magnet !== undefined) {
						expect(r.magnet.length).toBeLessThanOrEqual(8192);
						expect(parseMagnet(r.magnet)).toMatchObject({ name: r.title, peers: [] });
					}
				}
				expect(parseResults(asJson({ schema: RESULTS_SCHEMA, ...parsed }), true)).toEqual({ ...parsed, dropped: 0 });
			}),
			{ numRuns: 2000 },
		);
		expect(kept).toBeGreaterThan(1000);
	});

	it("documents keep every rule, and parsing them again changes nothing", () => {
		const seen = { plugin: 0, list: 0 };
		fc.assert(
			fc.property(document, (value) => {
				const parsed = parseDocument(asJson(value), ADDRESS);
				if (!parsed.ok) return;
				seen[parsed.value.kind]++;
				if (parsed.value.kind === "plugin") {
					const { plugin } = parsed.value;
					expect(plugin.name).not.toMatch(UNSAFE);
					for (const u of [plugin.search, plugin.resolve ?? plugin.search]) expect(new URL(u).origin).toBe("https://plugin.example.org");
					expect(parseDocument({ schema: PLUGIN_SCHEMA, ...plugin }, plugin.address)).toEqual(parsed);
				} else {
					for (const e of parsed.value.list.entries) {
						if (e.address !== undefined) expect(checkAddress(e.address, { ownComputer: false })).toEqual({ ok: true, value: e.address });
					}
				}
			}),
			{ numRuns: 3000 },
		);
		expect(seen.plugin).toBeGreaterThan(100);
		expect(seen.list).toBeGreaterThan(100);
	});

	it("cleaned text is clean", () => {
		fc.assert(
			fc.property(fc.oneof(text, tricky), (value) => {
				const clean = cleanText(value);
				expect(clean).not.toMatch(UNSAFE);
				expect(clean).not.toMatch(/\p{Mn}{7}/u);
				expect(cleanText(clean)).toBe(clean);
			}),
			{ numRuns: 3000 },
		);
	});

	it("a typed address is stable once accepted", () => {
		fc.assert(
			fc.property(url, (value) => {
				const once = parseAddress(value);
				if (once.ok) expect(parseAddress(once.value)).toEqual(once);
			}),
			{ numRuns: 2000 },
		);
	});

	it("own keys named after the prototype change nothing", () => {
		const json: unknown = JSON.parse(
			`{"schema":"${RESULTS_SCHEMA}","__proto__":{"next":"evil"},"results":[{"title":"A","ref":"1","__proto__":{"seeders":9},"constructor":{"prototype":{"size":1}}}]}`,
		);
		expect(parseResults(json, true)).toEqual({ results: [{ title: "A", ref: "1" }], dropped: 0 });
		expect(({} as { seeders?: number }).seeders).toBeUndefined();
	});
});

describe("merging", () => {
	const plugins = ["One", "Two", "Three"].map((name): Plugin => ({ address: `https://${name}.example.org/`, id: "org.example.a", name, version: "1", search: `https://${name}.example.org/s` }));
	const valid = result
		.map((r) => parseResults({ schema: RESULTS_SCHEMA, results: [asJson(r)] }, true)?.results[0])
		.filter((r): r is SearchResult => r !== undefined);
	const copies = fc.array(fc.tuple(fc.nat(2), valid), { maxLength: 25 }).map((found) => {
		const ranks = [0, 0, 0];
		return found.map(([plugin, r]) => toCopy(r, plugin, ranks[plugin]++));
	});

	it("gives the same rows whatever the arrival order", () => {
		fc.assert(
			fc.property(
				copies.chain((all) => fc.tuple(fc.constant(all), fc.shuffledSubarray(all, { minLength: all.length }))),
				([all, shuffled]) => {
					expect(mergeCopies(shuffled, plugins)).toEqual(mergeCopies(all, plugins));
				},
			),
			{ numRuns: 1000 },
		);
	});

	it("loses no torrent and keeps every row openable", () => {
		fc.assert(
			fc.property(copies, (all) => {
				const rows = mergeCopies(all, plugins);
				expect(rows.map((r) => r.key).sort()).toEqual([...new Set(all.map((c) => c.key))].sort());
				for (const row of rows) {
					if (!("magnet" in row.open)) continue;
					expect(row.open.magnet.length).toBeLessThanOrEqual(8192);
					const parsed = parseMagnet(row.open.magnet);
					expect(parsed.v1 ?? parsed.v2).toBe(row.key);
					expect(parsed.name).toBe(row.title);
				}
			}),
			{ numRuns: 1000 },
		);
	});
});
