import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { parseMagnet } from "@magnet-stream/engine/magnet";
import { parseDocument, parseResults, type ResultsPage } from "@magnet-stream/search-plugin";
import bunny from "./recorded/big-buck-bunny.json" with { type: "json" };
import cosmos from "./recorded/cosmos-laundromat.json" with { type: "json" };
import sintel from "./recorded/sintel.json" with { type: "json" };
import tears from "./recorded/tears-of-steel.json" with { type: "json" };
import plugin from "./plugin.ts";

afterEach(() => void vi.unstubAllGlobals());

/** Answers as the index did, and keeps what it was asked. */
function index(answer: () => Response = () => Response.json(sintel)) {
	const asked: URL[] = [];
	vi.stubGlobal("fetch", (url: URL) => {
		asked.push(url);
		return Promise.resolve(answer());
	});
	return asked;
}

type Env = Parameters<typeof plugin.fetch>[1];

const ask = (path: string, env?: Env, address = "203.0.113.7") => plugin.fetch(new Request(`https://plugin.example.org${path}`, { headers: { "cf-connecting-ip": address } }), env);

async function page(path: string): Promise<ResultsPage> {
	const response = await ask(path);
	expect(response.status).toBe(200);
	return parseResults(await response.json(), false)!;
}

const [item] = sintel.torrents;
/** A page of as many copies of one entry as asked, each with its own info-hash. */
const full = (length: number, next: unknown = 9000) => () => Response.json({ torrents: Array.from({ length }, (_, i) => ({ ...item, infohash: (i + 1).toString(16).padStart(40, "0") })), next });

describe("the Torrents-CSV plugin", () => {
	it.each([
		["sintel", sintel],
		["big buck bunny", bunny],
		["tears of steel", tears],
		["cosmos laundromat", cosmos],
	])("turns the index's answer for %s into results the site takes", async (words, recorded) => {
		index(() => Response.json(recorded));
		const { results, next, dropped } = await page(`/search?q=${encodeURIComponent(words)}`);
		expect({ dropped, next, count: results.length }).toEqual({ dropped: 0, next: undefined, count: recorded.torrents.length });
		for (const [i, torrent] of recorded.torrents.entries()) {
			const { magnet, ...facts } = results[i];
			expect(facts).toEqual({
				title: torrent.name,
				size: torrent.size_bytes,
				seeders: torrent.seeders,
				leechers: torrent.leechers,
				published: new Date(torrent.created_unix * 1000).toISOString(),
			});
			expect(parseMagnet(magnet!)).toMatchObject({ v1: torrent.infohash, name: torrent.name });
			expect(parseMagnet(magnet!).trackers).toHaveLength(3);
		}
	});

	it("serves a manifest the site takes", async () => {
		const manifest = await (await ask("/manifest.json")).json();
		expect(parseDocument(manifest, "https://plugin.example.org/manifest.json")).toMatchObject({ ok: true, value: { kind: "plugin" } });
	});

	it("sends the index words with one space between them, so that nothing typed is read as its query syntax", async () => {
		const asked = index();
		await page(`/search?q=${encodeURIComponent("Sintel (2010): \"open\"  movie! a&b|c <-> d:* '")}`);
		expect(asked[0].searchParams.get("q")).toBe("Sintel 2010 open movie a b c d");
		expect(asked[0].origin + asked[0].pathname).toBe("https://torrents-csv.com/service/search");
		expect([asked[0].searchParams.get("size"), asked[0].searchParams.has("after")]).toEqual(["25", false]);
	});

	it("asks nothing for what the index would refuse as too short", async () => {
		const asked = index();
		for (const q of ["%22()%22", "si", "a!", "%C3%A9"]) expect((await page(`/search?q=${q}`)).results).toEqual([]);
		expect(asked).toEqual([]);
		// Three bytes in two characters are enough for it.
		await page("/search?q=%C3%A9a");
		expect(asked).toHaveLength(1);
	});

	it("asks after the cursor, and from the start for anything that isn't one", async () => {
		const asked = index();
		for (const cursor of ["4412", "2147483647", "2147483648", "0", "-1", "1e3", "4412 OR 1"]) await page(`/search?q=sintel&cursor=${encodeURIComponent(cursor)}`);
		expect(asked.map((url) => url.searchParams.get("after"))).toEqual(["4412", "2147483647", null, null, null, null, null]);
	});

	it("gives a next for a full page only, since the index sends one on its last page too", async () => {
		index(full(25));
		expect((await page("/search?q=sintel")).next).toBe("9000");
		index(full(24));
		expect((await page("/search?q=sintel")).next).toBeUndefined();
		index(() => Response.json({ torrents: [], next: null }));
		expect(await page("/search?q=sintel&cursor=4412")).toEqual({ results: [], dropped: 0 });
	});

	it.each<[string, unknown]>([
		["none", undefined],
		["null", null],
		["text", "9000"],
		["not a whole number", 1.5],
		["not beyond the cursor", 4412],
	])("gives no next when the index's is %s", async (_name, next) => {
		index(full(25, next === undefined ? null : next));
		expect((await page("/search?q=sintel&cursor=4412")).next).toBeUndefined();
	});

	it("drops a result without a usable info-hash or name", async () => {
		const wrong = [
			{ ...item, infohash: item.infohash.slice(1) },
			{ ...item, infohash: `${item.infohash}${item.infohash.slice(16)}` },
			{ ...item, infohash: "z".repeat(40) },
			{ ...item, infohash: 7 },
			{ ...item, infohash: undefined },
			{ ...item, name: "  " },
			{ ...item, name: 7 },
			null,
			"Sintel",
		];
		index(() => Response.json({ torrents: [...wrong, item], next: item.id }));
		const { results, dropped } = await page("/search?q=sintel");
		expect({ dropped, hashes: results.map((r) => parseMagnet(r.magnet!).v1) }).toEqual({ dropped: 0, hashes: [item.infohash] });
	});

	it.each<[string, Record<string, unknown>, string]>([
		["a negative count", { size_bytes: -1 }, "size"],
		["a size of nothing", { size_bytes: 0 }, "size"],
		["a size as text", { size_bytes: "129302391" }, "size"],
		["an absurd size", { size_bytes: 1e18 }, "size"],
		["negative seeders", { seeders: -1 }, "seeders"],
		["absurd seeders", { seeders: 4_000_000_000 }, "seeders"],
		["half a leecher", { leechers: 0.5 }, "leechers"],
		["no leechers", { leechers: null }, "leechers"],
		["a date of zero", { created_unix: 0 }, "published"],
		["a date before BitTorrent", { created_unix: 978_000_000 }, "published"],
		["a date to come", { created_unix: 4_000_000_000 }, "published"],
		["a date as text", { created_unix: "1682871531" }, "published"],
	])("leaves out %s, and keeps the result", async (_name, change, field) => {
		index(() => Response.json({ torrents: [{ ...item, ...change }], next: item.id }));
		const { results, dropped } = await page("/search?q=sintel");
		expect({ dropped, count: results.length }).toEqual({ dropped: 0, count: 1 });
		expect(results[0]).not.toHaveProperty(field);
	});

	it.each<[string, () => Response, number, string | null]>([
		["is busy", () => new Response("", { status: 429, headers: { "retry-after": "9" } }), 429, "9"],
		["refuses the query", () => new Response("bad request", { status: 400 }), 502, null],
		["fails", () => new Response("error returned from database", { status: 500 }), 502, null],
		["answers a page of its own", () => new Response("<html>"), 502, null],
		["answers another document", () => Response.json({ error: "no" }), 502, null],
		["answers null", () => Response.json(null), 502, null],
	])("says so when the index %s", async (_name, answer, status, wait) => {
		index(answer);
		const response = await ask("/search?q=sintel");
		expect([response.status, response.headers.get("retry-after")]).toEqual([status, wait]);
	});
});

describe("the Torrents-CSV plugin, published", () => {
	// Not written out: the CI's secret scan would take it for a real one.
	const TOKEN = "0a1b".repeat(8);

	it("answers under the token only, once one is set", async () => {
		const asked = index();
		const env = { ACCESS_TOKEN: TOKEN };
		expect((await ask(`/${TOKEN}/manifest.json`, env)).status).toBe(200);
		expect((await ask(`/${TOKEN}/search?q=sintel`, env)).status).toBe(200);
		expect(asked).toHaveLength(1);

		const elsewhere = ["/manifest.json", "/search?q=sintel", "/", `/${TOKEN}`, `/${TOKEN.slice(1)}/search?q=sintel`, `/${TOKEN}0/search?q=sintel`, `/${TOKEN.replace("0", "1")}/search?q=sintel`, `/x/${TOKEN}/search?q=sintel`, `/${TOKEN}/x/search?q=sintel`, `/search?q=sintel&token=${TOKEN}`];
		for (const path of elsewhere) {
			const response = await ask(path, env);
			expect([path, response.status, response.headers.get("access-control-allow-origin"), await response.json()]).toEqual([path, 404, "*", { error: "not found" }]);
		}
		expect(asked).toHaveLength(1);
	});

	it("takes a token with the line break of the command that set it, and opens nothing for an empty one", async () => {
		expect((await ask(`/${TOKEN}/manifest.json`, { ACCESS_TOKEN: `${TOKEN}\n` })).status).toBe(200);
		for (const path of ["/manifest.json", "//manifest.json"]) expect((await ask(path, { ACCESS_TOKEN: "" })).status).toBe(404);
	});

	it("is open without a token, as on your own computer", async () => {
		expect((await ask("/manifest.json", {})).status).toBe(200);
		expect((await ask("/manifest.json")).status).toBe(200);
	});

	it("limits requests per address, guesses at the token included", async () => {
		const seen: string[] = [];
		const env = { ACCESS_TOKEN: TOKEN, LIMITER: { limit: async ({ key }: { key: string }) => (seen.push(key), { success: key !== "203.0.113.9" }) } };
		const refused = await ask("/guess/manifest.json", env, "203.0.113.9");
		expect([refused.status, refused.headers.get("retry-after"), refused.headers.get("access-control-allow-origin")]).toEqual([429, "60", "*"]);
		expect((await ask(`/${TOKEN}/manifest.json`, env)).status).toBe(200);
		expect(seen).toEqual(["203.0.113.9", "203.0.113.7"]);
	});

	it("has a configuration with a limit, no logs, no older version left reachable, and nothing secret", () => {
		const text = readFileSync(new URL("./wrangler.jsonc", import.meta.url), "utf8");
		const { config } = ts.parseConfigFileTextToJson("wrangler.jsonc", text);
		expect(config.observability).toEqual({ enabled: false });
		expect(config.preview_urls).toBe(false);
		expect(config.ratelimits).toEqual([{ name: "LIMITER", namespace_id: expect.not.stringMatching(/^1001$/), simple: { limit: 60, period: 60 } }]);
		expect(Object.keys(config)).not.toContain("account_id");
		expect(Object.keys(config)).not.toContain("vars");
	});
});
