import { describe, expect, it } from "vitest";
import type { Outcome, ResultsPage } from "@magnet-stream/search-plugin";
import { KeptSearch, type ShownSearch } from "./kept-search";
import type { PluginFailure } from "./plugin-client";
import { plugin } from "./test-helpers";

const [A, B] = [plugin("A"), plugin("B")];
const result = (title: string, seeders: number) => ({ title, magnet: `magnet:?xt=urn:btih:${title.repeat(40)}`, seeders, size: 100 - seeders });

function start() {
	const asked: { what: string; signal: AbortSignal; answer(...results: ReturnType<typeof result>[]): Promise<void>; page(next: string, ...results: ReturnType<typeof result>[]): Promise<void> }[] = [];
	const told: (ShownSearch | null)[] = [];
	const off = new Set<string>();
	const kept = new KeptSearch({
		isOn: (p) => !off.has(p.address),
		onChange: (shown) => told.push(shown),
		search: (p, query, _cursor, signal) =>
			new Promise<Outcome<ResultsPage, PluginFailure>>((resolve) => {
				const page = async (next: string | undefined, ...results: ReturnType<typeof result>[]) => {
					resolve({ ok: true, value: { results, dropped: 0, ...(next === undefined ? {} : { next }) } });
					await new Promise((r) => setTimeout(r));
				};
				asked.push({ what: `${p.name}: ${query}`, signal: signal!, page, answer: (...results) => page(undefined, ...results) });
			}),
	});
	const titles = () => kept.shown?.snapshot.rows.map((r) => r.title).join("");
	return { kept, asked, told, off, titles, questions: () => asked.map((a) => a.what) };
}

describe("a search that is kept", () => {
	it("comes back as it was, and asks nothing", async () => {
		const { kept, asked, titles, questions } = start();
		kept.start("films", [A]);
		expect(kept.shown).toMatchObject({ query: "films", snapshot: { searching: true, rows: [] }, place: { scrollY: 0, row: null } });
		await asked[0].answer(result("a", 1), result("b", 2));
		const before = kept.shown!;
		Object.assign(before.place, { scrollY: 420, row: "a".repeat(40) });
		// The plugins are read again from storage: equal, not the same.
		kept.resume("films", [{ ...A }]);
		expect(kept.shown).toBe(before);
		expect(kept.shown!.place).toEqual({ scrollY: 420, row: "a".repeat(40) });
		expect([titles(), questions()]).toEqual(["ba", ["A: films"]]);
	});

	it("goes on while it isn't shown", async () => {
		const { kept, asked, titles } = start();
		kept.start("films", [A, B]);
		await asked[0].answer(result("a", 1));
		kept.resume("films", [A, B]);
		await asked[1].answer(result("b", 2));
		expect(titles()).toBe("ba");
	});

	it("is not shown for other words: they are asked for anew, and its late answers are dropped", async () => {
		const { kept, asked, titles, questions } = start();
		kept.start("films", [A]);
		await asked[0].answer(result("a", 1));
		kept.start("shorts", [A]);
		expect(kept.shown).toMatchObject({ query: "shorts", snapshot: { rows: [] }, place: { scrollY: 0, row: null } });
		kept.resume("films", [A]);
		expect(kept.shown).toMatchObject({ query: "films", snapshot: { rows: [], searching: true } });
		expect(asked[1].signal.aborted).toBe(true);
		await asked[1].answer(result("b", 1));
		expect(titles()).toBe("");
		await asked[2].answer(result("c", 1));
		expect([titles(), questions()]).toEqual(["c", ["A: films", "A: shorts", "A: films"]]);
	});

	it("is not shown when the plugins that are on have changed", async () => {
		for (const plugins of [[A, B], [B], [{ ...A, search: "https://a.example.org/v2" }]]) {
			const { kept, asked, questions } = start();
			kept.start("films", [A]);
			await asked[0].answer(result("a", 1));
			kept.resume("films", plugins);
			expect(kept.shown!.snapshot.rows).toEqual([]);
			expect(questions().slice(1)).toEqual(plugins.map((p) => `${p.name}: films`));
		}
	});

	it("starts again when the same words are searched for again", async () => {
		const { kept, asked, questions } = start();
		kept.start("films", [A]);
		await asked[0].answer(result("a", 1));
		kept.start("films", [A]);
		expect([kept.shown!.snapshot.rows, questions()]).toEqual([[], ["A: films", "A: films"]]);
	});

	it("asks nothing more of a plugin turned off meanwhile, and drops what it still sends", async () => {
		const { kept, asked, off, titles, questions } = start();
		kept.start("films", [A, B]);
		await asked[0].page("2", result("a", 1));
		off.add(B.address);
		await asked[1].answer(result("b", 9));
		expect([titles(), kept.shown!.snapshot]).toMatchObject(["a", { waiting: 0, searching: false, more: true }]);
		off.add(A.address);
		kept.showMore();
		await new Promise((r) => setTimeout(r));
		expect(questions()).toEqual(["A: films", "B: films"]);
		expect([titles(), kept.shown!.snapshot]).toMatchObject(["a", { searching: false, more: false }]);
	});

	it("ends with nothing shown and nothing under way", async () => {
		const { kept, asked, told } = start();
		kept.end();
		kept.start("films", [A]);
		kept.end();
		expect([kept.shown, asked[0].signal.aborted]).toEqual([null, true]);
		const before = told.length;
		await asked[0].answer(result("a", 1));
		kept.showMore();
		kept.retry();
		expect(told).toHaveLength(before);
		kept.resume("films", [A]);
		expect(asked).toHaveLength(2);
	});
});

it("the order chosen lasts for the searches that follow", async () => {
	const { kept, asked, titles } = start();
	kept.start("films", [A]);
	await asked[0].answer(result("a", 1), result("b", 2));
	expect(titles()).toBe("ba");
	kept.setOrder("size");
	expect(titles()).toBe("ab");
	kept.start("shorts", [A]);
	await asked[1].answer(result("c", 2), result("d", 1));
	expect([titles(), kept.shown!.snapshot.order]).toEqual(["dc", "size"]);
});

it("the filter lasts for the searches that follow, and changing it doesn't move the page", async () => {
	const { kept, asked } = start();
	kept.setFilter({ lines: 720, language: "" });
	expect(kept.shown).toBeNull();
	kept.start("films", [A]);
	await asked[0].answer(result("a", 1));
	const { place, snapshot, filter } = kept.shown!;
	expect(filter).toEqual({ lines: 720, language: "" });
	kept.setFilter({ lines: 1080, language: "ITA" });
	expect(kept.shown).toEqual({ query: "films", snapshot, place, filter: { lines: 1080, language: "ITA" } });
	expect(kept.shown!.place).toBe(place);
	kept.start("shorts", [A]);
	expect(kept.shown!.filter).toEqual({ lines: 1080, language: "ITA" });
});
