import { afterEach, describe, expect, it, vi } from "vitest";
import { FAKE_RESULTS, startFakePlugin, type FakePlugin, type FakePluginOptions } from "../src/index.ts";

let plugin: FakePlugin | undefined;
afterEach(() => plugin?.close());
const start = async (options?: FakePluginOptions) => (plugin = await startFakePlugin(options));
const json = async (url: string) => (await fetch(url)).json() as Promise<Record<string, unknown>>;

describe("the fake search plugin", () => {
	it("serves a manifest and a list, changed as asked, with CORS on every answer", async () => {
		const p = await start({ manifest: { name: "Other", resolve: undefined }, list: { name: "Mine" } });
		expect(p.manifestUrl).toBe(`http://127.0.0.1:${p.port}/manifest.json`);
		const manifest = await json(p.manifestUrl);
		expect(manifest).toMatchObject({ schema: "magnet-stream.search-plugin/1", name: "Other", search: "/search" });
		expect(manifest).not.toHaveProperty("resolve");
		expect(await json(p.listUrl)).toMatchObject({ schema: "magnet-stream.search-list/1", name: "Mine", plugins: [{ manifest: "/manifest.json" }] });
		const missing = await fetch(`${p.url}/nope`);
		expect([missing.status, missing.headers.get("access-control-allow-origin")]).toEqual([404, "*"]);
		expect((await fetch(p.manifestUrl, { method: "OPTIONS" })).status).toBe(405);
	});

	it("serves pages of results as they are, and records the requests", async () => {
		const p = await start({ pages: [[...FAKE_RESULTS, "nonsense"], [{ title: "Last" }]] });
		expect(await json(`${p.url}/search?q=a+film`)).toEqual({ schema: "magnet-stream.search-results/1", results: [...FAKE_RESULTS, "nonsense"], next: "1" });
		const last = await json(`${p.url}/search?q=a+film&cursor=1`);
		expect(last.results).toEqual([{ title: "Last" }]);
		expect(last).not.toHaveProperty("next");
		expect(p.requests).toMatchObject([
			{ method: "GET", path: "/search", query: { q: "a film" }, search: "?q=a+film", aborted: false },
			{ path: "/search", query: { q: "a film", cursor: "1" } },
		]);
		expect(p.requests[0].headers.host).toBe(`127.0.0.1:${p.port}`);
	});

	it("answers by the words searched for, when told how", async () => {
		const p = await start({ pages: (q) => (q === "a film" ? [[{ title: "One" }], [{ title: "Two" }]] : [[]]) });
		expect(await json(`${p.url}/search?q=a+film&cursor=1`)).toMatchObject({ results: [{ title: "Two" }] });
		expect((await json(`${p.url}/search?q=other`)).results).toEqual([]);
	});

	it("resolves a ref to a magnet or to the bytes of a .torrent file", async () => {
		const p = await start({ resolve: { a: "magnet:?xt=1", b: new Uint8Array([100, 101]) } });
		expect(await json(`${p.url}/resolve?ref=a`)).toEqual({ magnet: "magnet:?xt=1" });
		const torrent = await fetch(`${p.url}/resolve?ref=b`);
		expect(torrent.headers.get("content-type")).toBe("application/x-bittorrent");
		expect(new Uint8Array(await torrent.arrayBuffer())).toEqual(new Uint8Array([100, 101]));
		expect((await fetch(`${p.url}/resolve?ref=c`)).status).toBe(404);
	});

	it("fails as told, on one route, until told otherwise", async () => {
		const p = await start({ faults: { search: { status: 429, headers: { "retry-after": "7" }, cors: false } } });
		const busy = await fetch(`${p.url}/search?q=a`);
		expect([busy.status, busy.headers.get("retry-after"), busy.headers.get("access-control-allow-origin")]).toEqual([429, "7", null]);
		expect((await fetch(p.manifestUrl)).status).toBe(200);

		p.setFault("search", { body: "<html>" });
		expect(await (await fetch(`${p.url}/search?q=a`)).text()).toBe("<html>");
		p.setFault("search", { body: " ".repeat(100_000), gzip: true });
		expect((await (await fetch(`${p.url}/search?q=a`)).text()).length).toBe(100_000);
		expect(p.requests.at(-1)!.sent).toBeLessThan(1000);

		p.setFault("search", null);
		expect((await fetch(`${p.url}/search?q=a`)).status).toBe(200);
	});

	it("redirects, with or without CORS", async () => {
		const p = await start({ faults: { manifest: { redirect: "/list.json", cors: false } } });
		const refused = await fetch(p.manifestUrl, { redirect: "manual" });
		expect([refused.status, refused.headers.get("location"), refused.headers.get("access-control-allow-origin")]).toEqual([302, "/list.json", null]);
		p.setFault("manifest", { redirect: "/list.json" });
		expect((await fetch(p.manifestUrl, { redirect: "manual" })).headers.get("access-control-allow-origin")).toBe("*");
		expect((await fetch(p.manifestUrl)).url).toBe(p.listUrl);
	});

	it("answers late, never, or without end, and sees the client hang up", async () => {
		const p = await start({ faults: { search: { delayMs: 60 }, manifest: { silent: true }, list: { endless: true } } });
		const started = performance.now();
		expect((await fetch(`${p.url}/search?q=a`)).status).toBe(200);
		expect(performance.now() - started).toBeGreaterThan(50);

		await expect(fetch(p.manifestUrl, { signal: AbortSignal.timeout(50) })).rejects.toThrow(/timeout/i);
		await vi.waitFor(() => expect(p.requests[1].aborted).toBe(true));

		const controller = new AbortController();
		const endless = await fetch(p.listUrl, { signal: controller.signal });
		const reader = endless.body!.getReader();
		await reader.read();
		controller.abort();
		await reader.closed.catch(() => {});
		await vi.waitFor(() => expect(p.requests[2].aborted).toBe(true));
		expect(p.requests[2].sent).toBeGreaterThan(0);
	});

	it("answers one byte at a time", async () => {
		const p = await start({ faults: { search: { trickle: true } } });
		const controller = new AbortController();
		const reader = (await fetch(`${p.url}/search?q=a`, { signal: controller.signal })).body!.getReader();
		for (let i = 0; i < 2; i++) expect((await reader.read()).value).toHaveLength(1);
		controller.abort();
		await reader.closed.catch(() => {});
		await vi.waitFor(() => expect(p.requests[0].aborted).toBe(true));
	});
});
