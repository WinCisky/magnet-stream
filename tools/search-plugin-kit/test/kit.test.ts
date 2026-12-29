import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTorrent, torrentFile } from "@magnet-stream/fake-peer";
import { fetchDocument, resolve, search } from "../../../apps/web/src/lib/search/plugin-client.ts";
import { definePlugin, errorResponse, indexFailed, notFound, rateLimited, serve, type PluginDefinition, type PluginHandler, type RunningPlugin } from "../src/index.ts";

const MAGNET = `magnet:?xt=urn:btih:${"1".repeat(40)}`;
const SECRET = "https://index.example/api?key=s3cret";

let running: RunningPlugin | undefined;
afterEach(async () => {
	await running?.close();
	running = undefined;
	vi.restoreAllMocks();
	vi.useRealTimers();
});

const define = (parts: Partial<PluginDefinition> = {}) =>
	definePlugin({ id: "org.example.test", name: "Test", version: "1.0.0", search: () => ({ results: [{ title: "A film", magnet: MAGNET }] }), ...parts });

const ask = (plugin: PluginHandler, path: string, method = "GET") => plugin.fetch(new Request(`https://plugin.example.org${path}`, { method }));

const quiet = () => {
	const logged: string[] = [];
	for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...args) => void logged.push(args.join(" ")));
	return logged;
};

const headers = (response: Response) => [response.headers.get("access-control-allow-origin"), response.headers.get("access-control-expose-headers"), response.headers.get("cache-control")];
const CORS = ["*", "retry-after", "no-store"];

describe("the plugin's answers", () => {
	it("are accepted by the page's client", async () => {
		const torrent = torrentFile(makeTorrent({ size: 100_000, pieceLength: 16_384 }));
		const plugin = define({
			description: "Films that don't exist.",
			search: ({ query, cursor }) => ({
				results: [
					{ title: `${query} ${cursor ?? "1"}`, magnet: MAGNET, size: 1500, seeders: 3, leechers: 0, published: "2008-05-30" },
					{ title: "By ref", ref: "/torrent/2" },
				],
				next: cursor === undefined ? "2" : undefined,
			}),
			resolve: ({ ref }) => (ref === "/torrent/2" ? MAGNET : torrent),
		});
		running = await serve(plugin, { port: 0 });
		const document = await fetchDocument(`${running.url}/manifest.json`);
		expect(document).toMatchObject({ ok: true, value: { kind: "plugin", plugin: { name: "Test", search: `${running.url}/search`, resolve: `${running.url}/resolve` } } });
		if (!document.ok || document.value.kind !== "plugin") throw new Error("not a plugin");
		const found = document.value.plugin;
		expect(await search(found, "a film")).toMatchObject({ ok: true, value: { dropped: 0, next: "2", results: [{ title: "a film 1", size: 1500 }, { ref: "/torrent/2" }] } });
		expect(await search(found, "a film", "2")).toMatchObject({ ok: true, value: { results: [{ title: "a film 2" }, {}] } });
		expect(await resolve(found, "/torrent/2")).toEqual({ ok: true, value: { magnet: MAGNET } });
		const file = await resolve(found, "other");
		expect(file.ok && file.value.torrent && new Uint8Array(file.value.torrent)).toEqual(torrent);
	});

	it("keep working under a path of their own, such as a personal one", async () => {
		const plugin = define();
		expect(await (await ask(plugin, "/token123/manifest.json")).json()).toMatchObject({ search: "search" });
		expect((await ask(plugin, "/token123/search?q=a")).status).toBe(200);
	});

	it("all carry CORS, errors and OPTIONS included", async () => {
		quiet();
		const cases: [PluginHandler, string, string, number][] = [
			[define(), "GET", "/manifest.json", 200],
			[define(), "GET", "/search?q=a", 200],
			[define(), "GET", "/search", 400],
			[define(), "GET", "/search?q=magnet:?xt=1", 400],
			[define(), "GET", `/search?q=${"a".repeat(201)}`, 400],
			[define(), "GET", `/search?q=a&cursor=${"a".repeat(513)}`, 400],
			[define(), "GET", "/nope", 404],
			[define(), "GET", "/", 404],
			[define(), "GET", "/resolve?ref=a", 404],
			[define({ resolve: () => MAGNET }), "GET", "/resolve", 400],
			[define({ resolve: () => MAGNET }), "GET", `/resolve?ref=${"a".repeat(1025)}`, 400],
			[define(), "POST", "/search?q=a", 405],
			[define(), "OPTIONS", "/search?q=a", 204],
		];
		for (const [plugin, method, path, status] of cases) {
			const response = await ask(plugin, path, method);
			expect([method, path, response.status, ...headers(response)]).toEqual([method, path, status, ...CORS]);
			if (status !== 204) expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
		}
		expect((await ask(define(), "/search", "PUT")).headers.get("allow")).toBe("GET, OPTIONS");
	});

	it.each([
		["rate limited", () => rateLimited(30), 429, "30"],
		["rate limited, with a silly wait", () => rateLimited(1e9), 429, "3600"],
		["rate limited, wait unknown", () => rateLimited(), 429, null],
		["not found", () => notFound(), 404, null],
		["index failed", () => indexFailed(), 502, null],
		["anything else", () => new TypeError(`fetch failed: ${SECRET}`), 500, null],
		["a thrown string", () => SECRET, 500, null],
		["an error with a status of its own", () => Object.assign(new Error(SECRET), { status: 401 }), 500, null],
	])("tell of an error by its status only: %s", async (_name, thrown, status, wait) => {
		const logged = quiet();
		const plugin = define({
			search: () => {
				throw thrown();
			},
			resolve: async () => {
				throw thrown();
			},
		});
		for (const path of ["/search?q=private+words", "/resolve?ref=private-ref"]) {
			const response = await ask(plugin, path);
			expect([response.status, response.headers.get("retry-after"), ...headers(response)]).toEqual([status, wait, ...CORS]);
			expect(Object.keys((await response.json()) as object)).toEqual(["error"]);
			expect(await (await ask(plugin, path)).text()).not.toMatch(/s3cret|index\.example|private/);
		}
		expect(logged.join("\n")).not.toMatch(/s3cret|index\.example|private/);
	});

	it("log where the author's code threw, without the message", async () => {
		const logged = quiet();
		await ask(define({ search: () => JSON.parse(`{"key": ${SECRET}`) as never }), "/search?q=a");
		expect(logged).toEqual([expect.stringMatching(/^search plugin: search\(\) threw SyntaxError at .*:\d+:\d+\)?$/)]);
		expect(logged[0]).not.toContain("s3cret");
	});

	it("give up before the page does, whether the search listens or not", async () => {
		vi.useFakeTimers();
		const logged = quiet();
		const signals: AbortSignal[] = [];
		const forever = ({ signal }: { signal: AbortSignal }) => {
			signals.push(signal);
			return new Promise<never>(() => {});
		};
		const plugin = define({ search: forever, resolve: forever });
		const searching = ask(plugin, "/search?q=a");
		await vi.advanceTimersByTimeAsync(11_999);
		expect(signals[0].aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		const answer = await searching;
		expect([answer.status, signals[0].aborted, ...headers(answer)]).toEqual([504, true, ...CORS]);

		const resolving = ask(plugin, "/resolve?ref=a");
		await vi.advanceTimersByTimeAsync(17_000);
		expect((await resolving).status).toBe(504);
		expect(logged).toHaveLength(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("leave no timer behind", async () => {
		vi.useFakeTimers();
		await ask(define(), "/search?q=a");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("serve requests that Node takes and a Request can't", async () => {
		running = await serve(define(), { port: 0 });
		const http = process.getBuiltinModule("node:http");
		const status = await new Promise<number | undefined>((done) => http.request(`${running!.url}/search?q=a`, { method: "TRACE" }, (r) => done(r.resume().statusCode)).end());
		expect(status).toBe(400);
		expect((await fetch(`${running.url}/search?q=a`)).status).toBe(200);
	});
});

describe("what search gets and returns", () => {
	it("gets the words tidied and the cursor as it was returned", async () => {
		const given: unknown[] = [];
		const plugin = define({
			search: ({ query, cursor }) => {
				given.push([query, cursor]);
				return { results: [] };
			},
		});
		await ask(plugin, "/search?q=+caf%C3%A9%00+%E2%80%AE%0Aau++lait+&cursor=+a%3Fb%26c+");
		await ask(plugin, "/search?q=a&cursor=");
		expect(given).toEqual([
			["café au lait", " a?b&c "],
			["a", undefined],
		]);
	});

	it("calls search on its definition", async () => {
		const definition = {
			id: "org.example.this",
			name: "This",
			version: "1",
			title: "From this",
			search() {
				return { results: [{ title: this.title, magnet: MAGNET }] };
			},
		};
		expect(await (await ask(definePlugin(definition), "/search?q=a")).text()).toContain("From this");
	});

	it("sends what was returned, and says what the site will drop, by index and never by title", async () => {
		const logged = quiet();
		const results = [
			{ title: "Secret Title", magnet: MAGNET },
			{ title: "Secret Title", magnet: MAGNET, size: -1 },
			{ title: "Secret Title", magnet: MAGNET, seeders: null },
			{ title: "Secret Title", magnet: MAGNET, size: -1 },
			{ title: "Secret Title", ref: "no-resolve" },
		];
		const response = await ask(define({ search: () => ({ results: results as never, next: 2 as never }) }), "/search?q=a");
		expect(response.status).toBe(200);
		expect(((await response.json()) as { results: unknown[] }).results).toHaveLength(5);
		expect(logged).toHaveLength(2);
		expect(logged[0]).toContain("the site drops 4 of 5 results");
		expect(logged[0]).toMatch(/"size" must be a whole number of bytes.*2 results, such as results\[1\]/);
		expect(logged[0]).toMatch(/"seeders" must be.*1 result, such as results\[2\]/);
		expect(logged[0]).toContain('a result with a "ref" needs a "resolve" (1 result, such as results[4])');
		expect(logged[1]).toContain('"next" must be text');
		expect(logged.join()).not.toContain("Secret");
	});

	it("says nothing about a good page, and leaves out an empty next", async () => {
		const logged = quiet();
		const response = await ask(define({ search: () => ({ results: [], next: null as never }) }), "/search?q=a");
		expect(await response.json()).toEqual({ schema: "magnet-stream.search-results/1", results: [] });
		expect(logged).toEqual([]);
	});

	it("keeps a page the site would take when too much is returned", async () => {
		const logged = quiet();
		const many = Array.from({ length: 201 }, () => ({ title: "A film", magnet: MAGNET }));
		const long = await (await ask(define({ search: () => ({ results: many }) }), "/search?q=a")).json();
		expect((long as { results: unknown[] }).results).toHaveLength(200);
		const heavy = Array.from({ length: 200 }, () => ({ title: "A film", magnet: MAGNET, extra: "x".repeat(20_000) }));
		const body = await (await ask(define({ search: () => ({ results: heavy }) }), "/search?q=a")).text();
		expect(body.length).toBeLessThanOrEqual(2 * 1024 * 1024);
		expect(body.length).toBeGreaterThan(2 * 1024 * 1024 - 30_000);
		expect(logged).toHaveLength(2);
	});

	it.each([
		["a list", () => []],
		["nothing", () => undefined],
		["a number that isn't JSON", () => ({ results: [{ title: "A", magnet: MAGNET, size: 1n }] })],
	])("answers 500 when search returns %s", async (_name, returns) => {
		const logged = quiet();
		const response = await ask(define({ search: returns as never }), "/search?q=a");
		expect([response.status, ...headers(response)]).toEqual([500, ...CORS]);
		expect(logged).toHaveLength(1);
	});

	it.each([
		["text that is no magnet", "https://example.org/file"],
		["a page of HTML", new TextEncoder().encode("<html></html>")],
		["nothing", undefined],
	])("answers 502 when resolve returns %s", async (_name, returns) => {
		const logged = quiet();
		const response = await ask(define({ resolve: () => returns as never }), "/resolve?ref=a");
		expect([response.status, ...headers(response)]).toEqual([502, ...CORS]);
		expect(logged).toHaveLength(1);
	});

	it("serves the bytes of a .torrent file given as an ArrayBuffer", async () => {
		const torrent = torrentFile(makeTorrent({ size: 1000 }));
		const response = await ask(define({ resolve: () => torrent.slice().buffer as ArrayBuffer }), "/resolve?ref=a");
		expect(response.headers.get("content-type")).toBe("application/x-bittorrent");
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(torrent);
	});
});

describe("definePlugin", () => {
	it.each([
		[{ id: "My Plugin" }, /"id" must be 3 to 64/],
		[{ id: undefined }, /"id"/],
		[{ name: "" }, /"name" must be visible text of 1 to 60/],
		[{ version: 1 }, /"version"/],
		[{ description: "x".repeat(301) }, /"description"/],
		[{ search: undefined }, /"search" must be a function/],
		[{ resolve: "resolve" }, /"resolve" must be a function/],
	])("refuses at once what the site would refuse later: %o", (parts, message) => {
		expect(() => define(parts as never)).toThrow(message);
	});

	it("offers errorResponse for code around the plugin", async () => {
		const response = errorResponse(rateLimited(60));
		expect([response.status, response.headers.get("retry-after"), ...headers(response)]).toEqual([429, "60", ...CORS]);
	});
});
