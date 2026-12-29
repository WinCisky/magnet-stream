import { describe, expect, it, vi } from "vitest";
import type { Row } from "@magnet-stream/search-plugin";
import { moreButton, rowMeta, searchStatus, sortRows, type SortOrder } from "./results-view";
import type { SearchSnapshot } from "./search-run";
import { plugin } from "./test-helpers";

// West of Greenwich, midnight UTC is still the day before.
vi.hoisted(() => (process.env.TZ = "America/Los_Angeles"));

const row = (key: string, fields: Partial<Row> = {}): Row => ({ key, title: key, plugins: ["One"], open: { magnet: "" }, ...fields });

describe("sortRows", () => {
	const rows = [
		row("unknown 1"),
		row("a", { seeders: 0, size: 5, published: "2008-05-30" }),
		row("b", { seeders: 9, size: 1, published: "2008-05-30T00:00:01Z" }),
		row("unknown 2"),
		row("c", { seeders: 9, size: 7, published: "2008-05-31T01:00:00+02:00" }),
		row("d", { seeders: 0 }),
	];
	const sorted = (order: SortOrder) => sortRows(rows, order).map((r) => r.key);

	it("puts the highest first and the unknown last, and keeps equal rows in order", () => {
		expect(sorted("seeders")).toEqual(["b", "c", "a", "d", "unknown 1", "unknown 2"]);
		expect(sorted("size")).toEqual(["c", "a", "b", "unknown 1", "unknown 2", "d"]);
		expect(sorted("newest")).toEqual(["c", "b", "a", "unknown 1", "unknown 2", "d"]);
		expect(rows[0].key).toBe("unknown 1");
	});
});

describe("rowMeta", () => {
	const text = (fields: Partial<Row>) => rowMeta(row("a", fields)).map((p) => p.text);

	it("has the known values in order, and always the plugin", () => {
		expect(rowMeta(row("a", { size: 1503238553, seeders: 120, leechers: 4, published: "2008-05-30" })).map((p) => p.kind)).toEqual([
			"size",
			"seeders",
			"leechers",
			"date",
			"plugins",
		]);
		expect(text({ size: 1503238553, seeders: 120, leechers: 4 })).toEqual(["1.40 GB", "120 seeders", "4 leechers", "One"]);
		expect(text({ seeders: 1, leechers: 1 })).toEqual(["1 seeder", "1 leecher", "One"]);
		expect(text({ size: 0, seeders: 0 })).toEqual(["0 B", "0 seeders", "One"]);
		expect(text({})).toEqual(["One"]);
	});

	it("names two plugins and counts the others", () => {
		expect(text({ plugins: ["One", "Two"] })).toEqual(["One, Two"]);
		expect(text({ plugins: ["One", "Two", "Three"] })).toEqual(["One and 2 others"]);
	});

	it("gives a date without a time as that day in every time zone", () => {
		expect(text({ published: "2008-05-30" })[0]).toMatch(/30/);
		expect(text({ published: "2008-05-30T03:00:00Z" })[0]).toMatch(/29/);
	});
});

/** "aaf" is two plugins that answered and one that failed; "w" waits. */
function snapshot(plugins: string, rows: number | Row[], fields: Partial<SearchSnapshot> = {}): SearchSnapshot {
	const failure = { code: "invalid" } as const;
	return {
		rows: typeof rows === "number" ? Array.from({ length: rows }, (_, i) => row(String(i), { plugins: ["P0"] })) : rows,
		order: "seeders",
		plugins: [...plugins].map((c, i) => (c === "f" ? { plugin: plugin(`P${i}`), status: "failed", failure } : { plugin: plugin(`P${i}`), status: c === "a" ? "answered" : "waiting" })),
		searching: plugins.includes("w"),
		waiting: 0,
		asking: false,
		more: false,
		...fields,
	};
}

describe("searchStatus (docs/design.md § 5.6)", () => {
	const cases: [string, SearchSnapshot][] = [
		["Searching… 1 of 3 plugins answered", snapshot("aww", 0)],
		["Searching… 0 of 1 plugin answered", snapshot("w", 0)],
		["84 results · 2 of 3 plugins answered · searching…", snapshot("aaw", 84)],
		["84 results from 3 plugins", snapshot("aaa", 84)],
		["1 result from 1 plugin", snapshot("a", 1)],
		["84 results · 1 of 3 plugins failed · searching…", snapshot("afw", 84)],
		["84 results · 1 of 3 plugins failed", snapshot("aaf", 84)],
		["0 results from 3 plugins", snapshot("aaa", 0)],
		["0 results · 1 of 2 plugins failed", snapshot("af", 0)],
		["No plugin answered", snapshot("ff", 0)],
		["1,000 results, the most one search shows", snapshot("aaf", 1000)],
	];
	it.each(cases)("%s", (text, s) => expect(searchStatus(s)).toBe(text));

	it("tells a failure of a further page too, though the plugin's rows are here", () => {
		expect(searchStatus(snapshot("fa", 50))).toBe("50 results · 1 of 2 plugins failed");
		expect(searchStatus(snapshot("f", 50))).toBe("50 results · 1 of 1 plugin failed");
	});

	it("never needs more room when a plugin fails", () => {
		for (const [before, after] of [["aaw", "aff"], ["aaw", "afw"], ["aww", "afw"]]) expect(searchStatus(snapshot(after, 84)).length).toBeLessThanOrEqual(searchStatus(snapshot(before, 84)).length);
	});
});

it("moreButton shows what waits, then what is asked for, then what could be", () => {
	const button = (fields: Partial<SearchSnapshot>) => moreButton(snapshot("a", 5, fields));
	expect(button({ waiting: 24, asking: true, more: true })).toEqual({ label: "Show 24 more results", busy: false });
	expect(button({ waiting: 1 })).toEqual({ label: "Show 1 more result", busy: false });
	expect(button({ asking: true, more: true })).toEqual({ label: "Searching…", busy: true });
	expect(button({ more: true })).toEqual({ label: "Show more results", busy: false });
	expect(button({ searching: true })).toBeNull();
});
