import { describe, expect, it, vi } from "vitest";
import type { Row } from "@magnet-stream/search-plugin";
import { NO_FILTER, SEVERAL, filterLabel, filterRows, languageChoices, listed, moreButton, rowOrigin, searchStatus, sortRows, type ResultFilter, type SortOrder } from "./results-view";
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

describe("rowOrigin", () => {
	it("names two plugins and counts the others", () => {
		expect(rowOrigin(row("a"))).toEqual({ date: undefined, plugins: "One" });
		expect(rowOrigin(row("a", { plugins: ["One", "Two"] })).plugins).toBe("One, Two");
		expect(rowOrigin(row("a", { plugins: ["One", "Two", "Three"] })).plugins).toBe("One and 2 others");
	});

	it("gives a date without a time as that day in every time zone", () => {
		expect(rowOrigin(row("a", { published: "2008-05-30" })).date).toMatch(/30/);
		expect(rowOrigin(row("a", { published: "2008-05-30T03:00:00Z" })).date).toMatch(/29/);
	});
});

describe("the filter", () => {
	const list = listed(["Film 2020 2160p ITA ENG", "Film 2020 1080p MULTi", "Film 2020 720p ITA", "Film 2020 DVDRip ENG", "Film 2020"].map((title) => row(title)));
	const kept = (filter: Partial<ResultFilter>) => filterRows(list, { ...NO_FILTER, ...filter }).map(({ row }) => row.title.slice(10));

	it("keeps the rows whose title says enough, in order", () => {
		expect(kept({})).toHaveLength(5);
		expect(kept({ lines: 1080 })).toEqual(["2160p ITA ENG", "1080p MULTi"]);
		expect(kept({ language: "ITA" })).toEqual(["2160p ITA ENG", "720p ITA"]);
		expect(kept({ language: SEVERAL })).toEqual(["2160p ITA ENG", "1080p MULTi"]);
		expect(kept({ lines: 2160, language: "ENG" })).toEqual(["2160p ITA ENG"]);
		expect(kept({ lines: 1080, language: "JPN" })).toEqual([]);
	});

	it("offers the languages the titles name, and the one chosen", () => {
		expect(languageChoices(list, "").map((c) => [c.name, c.rows])).toEqual([["Several languages", 2], ["English", 2], ["Italian", 2]]);
		expect(languageChoices(list, "JPN").at(-1)).toEqual({ code: "JPN", name: "Japanese", rows: 0 });
		expect(languageChoices(listed([row("Film")]), "")).toEqual([]);
		expect(languageChoices([], SEVERAL)).toEqual([{ code: SEVERAL, name: "Several languages", rows: 0 }]);
	});

	it("says on its button what it lets through", () => {
		expect(filterLabel(NO_FILTER)).toBe("Filter");
		expect(filterLabel({ lines: 1080, language: "ITA" })).toBe("Filter: 1080p and up, Italian");
		expect(filterLabel({ lines: 0, language: SEVERAL })).toBe("Filter: several languages");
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

	it("says how many of the rows the filter shows", () => {
		expect(searchStatus(snapshot("aaa", 84), 12)).toBe("12 of 84 results from 3 plugins");
		expect(searchStatus(snapshot("aaf", 84), 0)).toBe("0 of 84 results · 1 of 3 plugins failed");
		expect(searchStatus(snapshot("a", 1000), 1)).toBe("1 of 1,000 results, the most one search shows");
		expect(moreButton(snapshot("a", 5, { waiting: 3 }), true)).toEqual({ label: "Show more results", busy: false });
	});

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
