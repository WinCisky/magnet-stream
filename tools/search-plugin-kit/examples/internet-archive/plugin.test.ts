import { afterEach, describe, expect, it, vi } from "vitest";
import { parseMagnet } from "@magnet-stream/engine/magnet";
import { parseResults, type ResultsPage } from "@magnet-stream/search-plugin";
import recorded from "./recorded/night-of-the-living-dead.json" with { type: "json" };
import plugin from "./plugin.ts";

afterEach(() => void vi.unstubAllGlobals());

/** Answers as the Archive did, and keeps what it was asked. */
function archive(answer: () => Response = () => Response.json(recorded)) {
	const asked: URL[] = [];
	vi.stubGlobal("fetch", (url: URL) => {
		asked.push(url);
		return Promise.resolve(answer());
	});
	return asked;
}

const ask = (path: string) => plugin.fetch(new Request(`https://plugin.example.org${path}`));

async function page(path: string): Promise<ResultsPage> {
	const response = await ask(path);
	expect(response.status).toBe(200);
	return parseResults(await response.json(), false)!;
}

describe("the Internet Archive plugin", () => {
	it("turns the Archive's answer into results the site takes", async () => {
		archive();
		const { results, next, dropped } = await page("/search?q=night+of+the+living+dead");
		expect({ dropped, next, count: results.length }).toEqual({ dropped: 0, next: "2", count: 3 });
		expect(results[1]).toMatchObject({ title: "Night of the Living Dead", size: 62_255_372_249, published: "2009-04-15T05:49:36Z" });
		expect(parseMagnet(results[1].magnet!)).toMatchObject({
			v1: "c71032c2ab19a50536b1c34cdd5cad08ff4ff452",
			trackers: ["http://bt1.archive.org:6969/announce", "http://bt2.archive.org:6969/announce"],
		});
	});

	it("sends the Archive words only, so that nothing typed is read as its query syntax", async () => {
		const asked = archive();
		await page(`/search?q=${encodeURIComponent('Night OR "Day" -(of) title:x\\ é*')}`);
		expect(asked[0].searchParams.get("q")).toBe("title:(night or day of title x é) AND mediatype:movies AND btih:*");
		expect(asked[0].hostname).toBe("archive.org");
	});

	it("asks nothing when there is no word", async () => {
		const asked = archive();
		expect((await page("/search?q=%22()%22")).results).toEqual([]);
		expect(asked).toEqual([]);
	});

	it("asks the page of the cursor, the first one for anything else, and ends with no next", async () => {
		const asked = archive();
		expect((await page("/search?q=a&cursor=6")).next).toBeUndefined();
		await page("/search?q=a&cursor=6)%20OR%20x");
		expect(asked.map((url) => url.searchParams.get("page"))).toEqual(["6", "1"]);
	});

	it("leaves out an item without a usable info-hash or title", async () => {
		const [item] = recorded.response.docs;
		archive(() => Response.json({ response: { numFound: 3, docs: [{ ...item, btih: "nope" }, { ...item, title: undefined }, item] } }));
		expect((await page("/search?q=a")).results).toHaveLength(1);
	});

	it.each<[string, () => Response, number, string | null]>([
		["is busy", () => new Response("", { status: 429, headers: { "retry-after": "9" } }), 429, "9"],
		["fails", () => new Response("", { status: 500 }), 502, null],
		["can't run the query", () => Response.json({ error: "[PARSE ERROR]" }), 502, null],
	])("says so when the Archive %s", async (_name, answer, status, wait) => {
		archive(answer);
		const response = await ask("/search?q=a");
		expect([response.status, response.headers.get("retry-after")]).toEqual([status, wait]);
	});
});
