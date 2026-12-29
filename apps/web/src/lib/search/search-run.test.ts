import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Outcome, ResultsPage, SearchResult } from "@magnet-stream/search-plugin";
import type { PluginFailure } from "./plugin-client";
import { FIRST_LIST_WAIT_MS, SearchRun, type SearchSnapshot } from "./search-run";
import { plugin } from "./test-helpers";

const PLUGINS = [plugin("A"), plugin("B"), plugin("C")];

interface Call {
	plugin: string;
	query: string;
	cursor?: string;
	signal: AbortSignal;
	answer(titles: (string | SearchResult)[], next?: string): Promise<void>;
	fail(failure: PluginFailure): Promise<void>;
}

/** Letters are torrents: "x5" is the torrent x with 5 seeders. */
function result(spec: string | SearchResult): SearchResult {
	if (typeof spec !== "string") return spec;
	const [, name, seeders] = /^([a-z]+)(\d*)$/.exec(spec)!;
	const hash = Array.from(name.padEnd(20, "."), (c) => c.charCodeAt(0).toString(16)).join("");
	return { title: name, magnet: `magnet:?xt=urn:btih:${hash}`, ...(seeders ? { seeders: Number(seeders) } : {}) };
}

function start(count = 3) {
	const calls: Call[] = [];
	const snapshots: SearchSnapshot[] = [];
	const run = new SearchRun({
		query: "a film",
		plugins: PLUGINS.slice(0, count),
		onChange: (s) => snapshots.push(s),
		search: (p, query, cursor, signal) =>
			new Promise((resolve) => {
				const settle = async (outcome: Outcome<ResultsPage, PluginFailure>) => {
					resolve(outcome);
					await vi.advanceTimersByTimeAsync(0);
				};
				calls.push({
					plugin: p.name,
					query,
					cursor,
					signal: signal!,
					answer: (titles, next) => settle({ ok: true, value: { results: titles.map(result), dropped: 0, ...(next === undefined ? {} : { next }) } }),
					fail: (failure) => settle({ ok: false, failure }),
				});
			}),
	});
	const titles = () => run.snapshot.rows.map((r) => r.title);
	const facts = () => {
		const { waiting, asking, more, searching } = run.snapshot;
		return { rows: titles().join(" "), waiting, asking, more, searching };
	};
	return { run, calls, snapshots, titles, facts, statuses: () => run.snapshot.plugins.map((p) => p.status) };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("the first list", () => {
	it("appears when every plugin has answered, all having been asked at once", async () => {
		const { calls, facts, statuses, run } = start();
		expect(calls.map((c) => [c.plugin, c.query, c.cursor])).toEqual([["A", "a film", undefined], ["B", "a film", undefined], ["C", "a film", undefined]]);
		expect(statuses()).toEqual(["waiting", "waiting", "waiting"]);
		await calls[1].answer(["x1", "y5"], "2");
		await calls[0].answer(["z3"]);
		expect(facts()).toEqual({ rows: "", waiting: 0, asking: false, more: false, searching: true });
		await calls[2].fail({ code: "http", status: 503 });
		expect(facts()).toEqual({ rows: "y z x", waiting: 0, asking: false, more: true, searching: false });
		expect(run.snapshot.plugins).toMatchObject([{ status: "answered" }, { status: "answered" }, { status: "failed", failure: { code: "http", status: 503 } }]);
	});

	it("appears 3 s after the first results when a plugin is slow, which then waits its turn", async () => {
		const { calls, facts, statuses } = start();
		await calls[0].answer([]);
		await vi.advanceTimersByTimeAsync(10_000);
		await calls[1].answer(["x1"]);
		await vi.advanceTimersByTimeAsync(FIRST_LIST_WAIT_MS - 1);
		expect(facts().rows).toBe("");
		await vi.advanceTimersByTimeAsync(1);
		expect(facts()).toMatchObject({ rows: "x", searching: true });
		expect(statuses()).toEqual(["answered", "answered", "waiting"]);
		await calls[2].answer(["y9"]);
		expect(facts()).toEqual({ rows: "x", waiting: 1, asking: false, more: false, searching: false });
	});

	it("is empty when nothing is found, and works with no plugin at all", async () => {
		const { calls, facts } = start(1);
		await calls[0].answer([]);
		expect(facts()).toEqual({ rows: "", waiting: 0, asking: false, more: false, searching: false });
		expect(start(0).facts()).toMatchObject({ searching: false });
	});
});

describe("the rows shown", () => {
	it("don't change when a late result arrives, not even with a copy of one of them", async () => {
		const { run, calls, facts } = start();
		await calls[0].answer(["x5", "y3"]);
		await vi.advanceTimersByTimeAsync(FIRST_LIST_WAIT_MS);
		const { rows } = run.snapshot;
		await calls[1].answer(["y99", "z50"]);
		await calls[2].answer(["z1", "x5"]);
		expect(run.snapshot.rows).toBe(rows);
		expect(facts()).toEqual({ rows: "x y", waiting: 1, asking: false, more: false, searching: false });

		run.showMore();
		expect(facts()).toMatchObject({ rows: "y z x", waiting: 0 });
		expect(run.snapshot.rows.map((r) => [r.seeders, r.plugins])).toEqual([[99, ["A", "B"]], [50, ["B", "C"]], [5, ["A", "C"]]]);
		expect(run.snapshot.rows.find((r) => r.title === "y")?.key).toBe(rows[1].key);
	});

	it("take in the copies that wait, and nothing else, when the order changes", async () => {
		const { run, calls, facts } = start(2);
		await calls[0].answer([{ ...result("x5"), size: 1 }, { ...result("y3"), size: 2 }]);
		await vi.advanceTimersByTimeAsync(FIRST_LIST_WAIT_MS);
		await calls[1].answer(["y99", "z50"]);
		run.setOrder("size");
		expect(facts()).toMatchObject({ rows: "y x", waiting: 1 });
		expect(run.snapshot.rows[0].seeders).toBe(99);
		expect(run.snapshot.order).toBe("size");
		run.setOrder("seeders");
		expect(facts().rows).toBe("y x");
	});

	it("offer nothing when only copies wait", async () => {
		const { calls, facts } = start(2);
		await calls[0].answer(["x5"]);
		await vi.advanceTimersByTimeAsync(FIRST_LIST_WAIT_MS);
		await calls[1].answer(["x9"]);
		expect(facts()).toEqual({ rows: "x", waiting: 0, asking: false, more: false, searching: false });
	});
});

describe("showMore", () => {
	it("asks for further pages, which join on arrival when nothing was waiting", async () => {
		const { run, calls, facts, statuses } = start(2);
		await calls[0].answer(["x5"], "a2");
		await calls[1].answer(["y3"], "b2");
		run.showMore();
		expect(calls.slice(2).map((c) => [c.plugin, c.cursor])).toEqual([["A", "a2"], ["B", "b2"]]);
		expect(facts()).toEqual({ rows: "x y", waiting: 0, asking: true, more: false, searching: true });
		expect(statuses()).toEqual(["answered", "answered"]);
		run.showMore();
		expect(calls).toHaveLength(4);
		await calls[2].answer(["z4"], "a3");
		expect(facts()).toEqual({ rows: "x z y", waiting: 0, asking: true, more: true, searching: true });
		await calls[3].answer(["w9"]);
		expect(facts()).toEqual({ rows: "w x z y", waiting: 0, asking: false, more: true, searching: false });
	});

	it("shows what waits at once, and what the pages bring waits again", async () => {
		const { run, calls, facts } = start(2);
		await calls[0].answer(["x5"], "a2");
		await vi.advanceTimersByTimeAsync(FIRST_LIST_WAIT_MS);
		await calls[1].answer(["y9"]);
		run.showMore();
		expect(facts()).toMatchObject({ rows: "y x", waiting: 0, asking: true });
		await calls[2].answer(["z7"]);
		expect(facts()).toEqual({ rows: "y x", waiting: 1, asking: false, more: false, searching: false });
	});

	it("doesn't let a straggler in with the pages that were asked for", async () => {
		const { run, calls, facts } = start(2);
		await calls[0].answer(["x5"], "a2");
		await vi.advanceTimersByTimeAsync(FIRST_LIST_WAIT_MS);
		run.showMore();
		await calls[1].answer(["y9"]);
		expect(facts()).toMatchObject({ rows: "x", waiting: 1 });
		await calls[2].answer(["z7"]);
		expect(facts()).toMatchObject({ rows: "z x", waiting: 1 });
	});

	it("doesn't go on for ever with a plugin that repeats itself", async () => {
		const { run, calls, facts } = start(3);
		await calls[0].answer(["x1"], "same");
		await calls[1].answer(["y1"], "1");
		await calls[2].answer([{ title: "r", ref: "1" }], "1");
		run.showMore();
		await calls[3].answer(["z1"], "same");
		await calls[4].answer(["y1"], "2");
		await calls[5].answer([{ title: "r", ref: "1" }], "2");
		expect(facts()).toMatchObject({ waiting: 0, more: false });
		expect(run.snapshot.rows).toHaveLength(4);
	});

	it("goes on when a page only has what other plugins found", async () => {
		const { run, calls, facts } = start(2);
		await calls[0].answer(["x1", "y1"]);
		await calls[1].answer(["z1"], "2");
		run.showMore();
		await calls[2].answer(["x1"], "3");
		expect(facts().more).toBe(true);
	});

	it("stops at 1,000 rows", async () => {
		const { run, calls, facts } = start(1);
		let n = 0;
		const page = () => Array.from({ length: 200 }, (): SearchResult => ({ title: "t", ref: String(n++) }));
		for (let i = 0; i < 5; i++) {
			await calls[i].answer(i === 4 ? [...page(), ...page()] : page(), `${i}`);
			run.showMore();
		}
		expect(run.snapshot.rows).toHaveLength(1000);
		expect(calls).toHaveLength(5);
		expect(facts()).toMatchObject({ waiting: 0, more: false, searching: false });
	});
});

describe("retry", () => {
	const DOWN: PluginFailure = { code: "unreachable", ownComputer: false };

	it("asks only the plugins that failed, for the page that failed, and the answer waits", async () => {
		const { run, calls, facts, statuses } = start(2);
		await calls[0].answer(["x5"], "a2");
		await calls[1].fail(DOWN);
		run.showMore();
		await calls[2].fail(DOWN);
		expect(statuses()).toEqual(["failed", "failed"]);
		expect(facts()).toEqual({ rows: "x", waiting: 0, asking: false, more: false, searching: false });
		run.retry();
		expect(statuses()).toEqual(["waiting", "waiting"]);
		expect(calls.slice(3).map((c) => [c.plugin, c.cursor])).toEqual([["A", "a2"], ["B", undefined]]);
		await calls[3].answer(["y9"]);
		await calls[4].fail(DOWN);
		expect(facts()).toEqual({ rows: "x", waiting: 1, asking: false, more: false, searching: false });
		run.retry();
		expect(calls.slice(5).map((c) => c.plugin)).toEqual(["B"]);
	});

	it("shows a first list when there was none", async () => {
		const { run, calls, facts } = start(2);
		await calls[0].fail(DOWN);
		await calls[1].answer([]);
		run.retry();
		await calls[2].answer(["x1"]);
		expect(facts()).toMatchObject({ rows: "x", waiting: 0 });
	});

	it("is possible after a client that throws", async () => {
		const run = new SearchRun({ query: "a", plugins: [PLUGINS[0]], onChange: () => {}, search: () => Promise.reject(new Error("bug")) });
		await vi.advanceTimersByTimeAsync(0);
		expect(run.snapshot.plugins[0]).toMatchObject({ status: "failed", failure: { code: "invalid" } });
	});
});

describe("cancel", () => {
	it("aborts every request, leaves no timer and says nothing more", async () => {
		const { run, calls, snapshots } = start();
		await calls[0].answer(["x5"], "2");
		expect(vi.getTimerCount()).toBe(1);
		const told = snapshots.length;
		run.cancel();
		expect(vi.getTimerCount()).toBe(0);
		expect(calls.every((c) => c.signal.aborted)).toBe(true);
		await calls[1].answer(["y1"]);
		run.showMore();
		run.retry();
		run.setOrder("size");
		await vi.advanceTimersByTimeAsync(60_000);
		expect(snapshots).toHaveLength(told);
		expect(calls).toHaveLength(3);
	});
});
