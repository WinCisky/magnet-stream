import { execFile } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { makeTorrent, torrentFile } from "@magnet-stream/fake-peer";
import { startFakePlugin, type FakePlugin, type FakePluginOptions, type PluginFault, type PluginRoute } from "@magnet-stream/harness";
import { check, type CheckOptions } from "../src/check.ts";
import { definePlugin, serve } from "../src/index.ts";

const PUBLIC = "https://plugin.example.org";
const MAGNET = `magnet:?xt=urn:btih:${"1".repeat(40)}&tr=${encodeURIComponent("udp://tracker.example.org:1337")}`;
const FILM = { title: "Secret Title", magnet: MAGNET, seeders: 5 };
const TORRENT = torrentFile(makeTorrent({ size: 100_000, pieceLength: 16_384 }), { announce: "udp://tracker.example.org:1337" });
/** Short, so that a plugin that doesn't answer doesn't take 15 s. */
const SECONDS = { document: 0.3, search: 0.3, resolve: 0.3, slow: 0.15 };

let fake: FakePlugin | undefined;
const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	await fake?.close();
	fake = undefined;
	await Promise.all(closing.splice(0).map((close) => close()));
});

const good: FakePluginOptions = {
	pages: (q) => (q.startsWith("zz") ? [[]] : [[FILM, { title: "By ref", ref: "/torrent/2", seeders: 1 }], [{ ...FILM, magnet: MAGNET.replaceAll("1111", "2222") }]]),
	resolve: { "/torrent/2": TORRENT },
};

/** A public name for a server on this computer, so that the rules for public addresses apply. */
const via =
	(url: string): typeof fetch =>
	(input, init) =>
		fetch(String(input).replace(PUBLIC, url), init);

async function run(address: string, options: Partial<CheckOptions> = {}) {
	const lines: string[] = [];
	const failures = await check(address, { print: (line) => lines.push(line), seconds: SECONDS, ...options });
	return { failures, lines, failed: lines.filter((l) => l.startsWith("FAIL")), warned: lines.filter((l) => l.startsWith("warn")), text: lines.join("\n") };
}

async function runFake(options: FakePluginOptions = {}, document = "/manifest.json") {
	fake = await startFakePlugin({ ...good, ...options });
	return run(`${PUBLIC}${document}`, { fetch: via(fake.url) });
}

describe("a good plugin", () => {
	it("passes, with a .torrent file behind its ref", async () => {
		const result = await runFake();
		expect(result.lines).toEqual([
			'ok    manifest: "Fake plugin" 1.0.0, id org.example.fake',
			"ok    errors carry the CORS header",
			'ok    search "big buck bunny": 2 results, and a "next"',
			"ok    next page: 1 result",
			"ok    search with quotes, brackets and accents, matching nothing: 0 results",
			"ok    resolve: a .torrent file with 1 file",
			"ok    resolve: refuses a ref you never returned (HTTP 404)",
			"Passed.",
		]);
		expect(result.failures).toBe(0);
		expect(fake!.requests.filter((r) => r.path === "/search").map((r) => r.query)).toEqual([{ q: "big buck bunny" }, { q: "big buck bunny", cursor: "1" }, { q: 'zzqxv "é" (7351)' }]);
		expect(fake!.requests.every((r) => r.headers.origin === "https://site.example")).toBe(true);
	});

	it("passes with a magnet behind its ref, and searches for the term given", async () => {
		fake = await startFakePlugin({ ...good, resolve: { "/torrent/2": MAGNET } });
		const result = await run(`${PUBLIC}/manifest.json`, { fetch: via(fake.url), query: "sintel" });
		expect(result.text).toContain('ok    search "sintel"');
		expect(result.text).toContain("ok    resolve: a magnet link");
		expect(result.failed).toEqual([]);
	});

	it("passes on this computer, saying that only its author can use it", async () => {
		fake = await startFakePlugin(good);
		const result = await run(fake.manifestUrl);
		expect(result.failures).toBe(0);
		expect(result.warned[0]).toContain("only you can use this plugin");
	});

	it("passes behind redirects that carry CORS, and the search is where they end", async () => {
		fake = await startFakePlugin({ ...good, faults: {} });
		const moved = `${PUBLIC}/manifest.json`;
		const fetched = via(fake.url);
		const result = await run("https://old.example.org/plugin", {
			fetch: (input, init) =>
				String(input) === "https://old.example.org/plugin"
					? Promise.resolve(new Response(null, { status: 301, headers: { location: moved, "access-control-allow-origin": "*" } }))
					: fetched(input, init),
		});
		expect(result.text).toContain(`ok    address: redirects to ${moved}`);
		expect(result.failures).toBe(0);
	});
});

type Case = [name: string, route: PluginRoute, fault: PluginFault, line: RegExp];

const endless: PluginFault = { endless: true };
const huge = (bytes: number) => " ".repeat(bytes);

// Every fault of the harness's fake plugin, on every route it has a meaning on.
const FAULTS: Case[] = [
	["a manifest that comes late", "manifest", { delayMs: 500 }, /^FAIL {2}address: no answer within 0\.3 s/],
	["a manifest that never comes", "manifest", { silent: true }, /^FAIL {2}address: no answer within/],
	["a manifest answered 500", "manifest", { status: 500 }, /^FAIL {2}address: answered HTTP 500/],
	["a manifest without CORS", "manifest", { cors: false }, /^FAIL {2}address: no "Access-Control-Allow-Origin: \*"/],
	["a CORS header for one site only", "manifest", { headers: { "access-control-allow-origin": "https://my.example" } }, /^FAIL {2}address: no "Access-Control-Allow-Origin: \*"/],
	["a redirect without CORS", "manifest", { redirect: "/other.json", cors: false }, /^FAIL {2}address: the redirect from .*: no "Access-Control-Allow-Origin/],
	["a redirect to http", "manifest", { redirect: "http://plugin.example.org/manifest.json" }, /^FAIL {2}address: redirects to an address the site refuses: .*https/],
	["a redirect to this computer", "manifest", { redirect: "http://127.0.0.1/manifest.json" }, /^FAIL {2}address: redirects to an address the site refuses: only the user/],
	["a redirect to itself", "manifest", { redirect: "/manifest.json" }, /^FAIL {2}address: more than 20 redirects/],
	["a manifest that isn't JSON", "manifest", { body: "<html>" }, /^FAIL {2}address: the answer is not JSON/],
	["a manifest over the limit", "manifest", { body: huge(300 * 1024) }, /^FAIL {2}address: the answer is over 256 KiB/],
	["a manifest over the limit once unzipped", "manifest", { body: huge(300 * 1024), gzip: true }, /^FAIL {2}address: the answer is over 256 KiB/],
	["a manifest without end", "manifest", endless, /^FAIL {2}address: the answer is over 256 KiB/],

	["results that come late", "search", { delayMs: 500 }, /^FAIL {2}search "big buck bunny": no answer within/],
	["results that never come", "search", { silent: true }, /^FAIL {2}search "big buck bunny": no answer within/],
	["a search answered 500", "search", { status: 500 }, /^FAIL {2}search "big buck bunny": answered HTTP 500/],
	["a search answered 429", "search", { status: 429, headers: { "retry-after": "7" } }, /^FAIL {2}search "big buck bunny": answered 429.*Retry-After: 7/],
	["a search without CORS", "search", { cors: false }, /^FAIL {2}search "big buck bunny": no "Access-Control-Allow-Origin/],
	["an error of search without CORS", "search", { status: 502, cors: false }, /^FAIL {2}search "big buck bunny": no "Access-Control-Allow-Origin/],
	["a search that redirects", "search", { redirect: "/elsewhere" }, /^FAIL {2}search "big buck bunny": answered with a redirect \(HTTP 302\)/],
	["a redirect of search without CORS", "search", { redirect: "/elsewhere", cors: false }, /^FAIL {2}search "big buck bunny": no "Access-Control-Allow-Origin/],
	["results that aren't JSON", "search", { body: "<html>" }, /^FAIL {2}search "big buck bunny": the answer is not JSON/],
	["results over the limit", "search", { body: huge(3 * 1024 * 1024) }, /^FAIL {2}search "big buck bunny": the answer is over 2 MiB/],
	["results over the limit once unzipped", "search", { body: huge(3 * 1024 * 1024), gzip: true }, /^FAIL {2}search "big buck bunny": the answer is over 2 MiB/],
	["results without end", "search", endless, /^FAIL {2}search "big buck bunny": the answer is over 2 MiB/],

	["a resolve that comes late", "resolve", { delayMs: 500 }, /^FAIL {2}resolve: no answer within/],
	["a resolve that never comes", "resolve", { silent: true }, /^FAIL {2}resolve: no answer within/],
	["a resolve answered 500", "resolve", { status: 500 }, /^FAIL {2}resolve: answered HTTP 500/],
	["a resolve without CORS", "resolve", { cors: false }, /^FAIL {2}resolve: no "Access-Control-Allow-Origin/],
	["a resolve that redirects", "resolve", { redirect: "/elsewhere" }, /^FAIL {2}resolve: answered with a redirect/],
	["a resolve that is neither", "resolve", { body: "<html>", headers: { "content-type": "text/html" } }, /^FAIL {2}resolve: answer \{ "magnet"/],
	["a .torrent file with the wrong type", "resolve", { headers: { "content-type": "application/octet-stream" } }, /^FAIL {2}resolve: a \.torrent file needs "Content-Type: application\/x-bittorrent"/],
	["a .torrent file that isn't one", "resolve", { body: "<html>" }, /^FAIL {2}resolve: the site can't open it/],
	["a resolve over the limit", "resolve", { body: huge(17 * 1024 * 1024) }, /^FAIL {2}resolve: the answer is over 16 MiB/],
];

describe("each fault of a plugin", () => {
	it.each(FAULTS)("fails with a line that says it: %s", async (_name, route, fault, line) => {
		const result = await runFake({ faults: { [route]: fault } });
		expect(result.failed[0]).toMatch(line);
		expect(result.failures).toBeGreaterThan(0);
		expect(result.lines.at(-1)).toMatch(/failed\.$/);
	});

	it.each<[string, FakePluginOptions, RegExp]>([
		["no manifest at the address", { manifest: { schema: undefined } }, /not a manifest nor a list/],
		["a newer version", { manifest: { schema: "magnet-stream.search-plugin/2" } }, /version number this checker doesn't know/],
		["a search on another origin", { manifest: { search: "https://other.example.org/search" } }, /"search" and "resolve" must be on the same scheme, host and port/],
		["a resolve on another origin", { manifest: { resolve: "http://plugin.example.org/resolve" } }, /"search" and "resolve" must be on the same/],
		["a bad id and no name", { manifest: { id: "A B", name: undefined } }, /"id" must be 3 to 64.*; "name" must be/],
		["no search in the manifest", { manifest: { search: undefined } }, /"search" must be a URL/],
		["a wrong document of results", { pages: () => [[...Array<unknown>(201).fill(FILM)]] }, /refuses the whole answer: more than 200 results/],
		["results with no schema", { faults: { search: { body: '{"results":[]}' } } }, /refuses the whole answer: it needs "schema"/],
	])("fails: %s", async (_name, options, line) => {
		const result = await runFake(options);
		expect(result.failed[0]).toMatch(line);
		expect(result.failures).toBeGreaterThan(0);
	});

	it("says which rule drops results, how many and where the first is, without their titles", async () => {
		const result = await runFake({ pages: (q) => (q.startsWith("zz") ? [[]] : [[FILM, { ...FILM, size: "1 GB" }, { ...FILM, size: -1 }, { title: "Secret Title" }]]) });
		expect(result.failed).toHaveLength(1);
		expect(result.failed[0]).toContain("the site drops 3 of 4 results");
		expect(result.failed[0]).toMatch(/"size" must be .*2 results, such as results\[1\]/);
		expect(result.failed[0]).toContain('a result needs "magnet" or "ref" (1 result, such as results[3])');
		expect(result.text).not.toContain("Secret");
	});

	it("says nothing of results it never got", async () => {
		const result = await runFake({ faults: { search: { cors: false } } });
		expect(result.warned).toEqual([]);
	});

	it("doesn't call a page empty when the site would drop all of it", async () => {
		const result = await runFake({ pages: () => [[{ title: "A" }]] });
		expect(result.warned.join()).not.toContain("nothing found");
	});

	it("fails on a next the site ignores", async () => {
		const result = await runFake({ faults: { search: { body: JSON.stringify({ schema: "magnet-stream.search-results/1", results: [FILM], next: 2 }) } } });
		expect(result.failed[0]).toContain('"next" must be text');
	});

	it("fails on a plugin that can't be reached", async () => {
		fake = await startFakePlugin();
		const url = fake.manifestUrl;
		await fake.close();
		const result = await run(url);
		expect(result.failed).toEqual([expect.stringContaining("can't be reached (ECONNREFUSED)")]);
	});

	it.each([
		["http://plugin.example.org/manifest.json", /must be https/],
		["https://user:password@plugin.example.org/manifest.json", /user name or a password/],
		["https://192.168.1.2/manifest.json", /private networks/],
		["magnet:?xt=urn:btih:1", /not an address/],
	])("fails on an address the site refuses, without asking it: %s", async (address, line) => {
		const result = await run(address, { fetch: () => Promise.reject(new Error("asked")) });
		expect(result.failed).toEqual([expect.stringMatching(line)]);
	});

	it("fails an error answer without CORS, even when everything else is right", async () => {
		const inner = definePlugin({ id: "org.example.errors", name: "Errors", version: "1", search: () => ({ results: [FILM] }) });
		// As a server would whose error pages come from somewhere else.
		const running = await serve(
			{
				fetch: async (request) => (new URL(request.url).pathname === "/no-such-page" ? new Response("no", { status: 404 }) : inner.fetch(request)),
			},
			{ port: 0 },
		);
		closing.push(() => running.close());
		const result = await run(`${running.url}/manifest.json`);
		expect(result.failed).toEqual([expect.stringMatching(/^FAIL {2}an error \(HTTP 404 for an unknown path\): no "Access-Control-Allow-Origin/)]);
	});
});

describe("what is allowed but bad", () => {
	it.each<[string, FakePluginOptions, RegExp]>([
		["no seeders", { pages: () => [[{ title: "A", magnet: MAGNET }]] }, /no "seeders" in 1 of 1 result\./],
		["nobody seeding", { pages: () => [[{ ...FILM, seeders: 0 }]] }, /every result has 0 seeders/],
		["no trackers", { pages: () => [[{ ...FILM, magnet: `magnet:?xt=urn:btih:${"1".repeat(40)}` }]] }, /in the magnet of 1 of 1 result:/],
		["a slow answer", { faults: { search: { delayMs: 200 } } }, /search "big buck bunny": took 0\.\d s/],
		["a Retry-After the page can't read", { faults: { search: { status: 429, headers: { "retry-after": "7" } } } }, /Access-Control-Expose-Headers: Retry-After/],
		["a 429 with no wait", { faults: { search: { status: 429 } } }, /without "Retry-After"/],
		["a next page with nothing new", { pages: () => [[FILM], [FILM]] }, /nothing new in it/],
		["no results to check", { pages: () => [[]] }, /nothing found for "big buck bunny"/],
		["no ref to resolve", { pages: () => [[FILM]] }, /resolve: not tried/],
		["a null next", { faults: { search: { body: JSON.stringify({ schema: "magnet-stream.search-results/1", results: [FILM], next: null }) } } }, /leave "next" out on the last page, rather than sending null/],
		["a resolve that takes any ref", { faults: { resolve: { status: 200, body: `{"magnet":"${MAGNET}"}`, headers: { "content-type": "application/json" } } } }, /resolve: answers 200 to "not-a-ref-of-yours"/],
	])("is warned about: %s", async (_name, options, line) => {
		const result = await runFake(options);
		expect(result.warned.join("\n")).toMatch(line);
	});

	it("says nothing about Retry-After when the page can read it", async () => {
		const result = await runFake({ faults: { search: { status: 429, headers: { "retry-after": "7", "access-control-expose-headers": "Retry-After" } } } });
		expect(result.warned.join()).not.toContain("Retry-After");
	});
});

describe("a list", () => {
	const entry = (name: string, manifest: string) => ({ name, manifest });

	it("passes when its entries lead to good manifests", async () => {
		const result = await runFake({ list: { plugins: [entry("One", "/manifest.json"), entry("Two", `${PUBLIC}/manifest.json`)] } }, "/list.json");
		expect(result.failures).toBe(0);
		expect(result.lines[0]).toBe('ok    list "Fake list": 2 entries');
		expect(result.text).toContain(`ok    plugins[1] "Two": its manifest is good. To check its search too, run the checker on ${PUBLIC}/manifest.json`);
	});

	it("fails entry by entry", async () => {
		const plugins = [entry("Good", "/manifest.json"), entry("Mine", "http://127.0.0.1:1/manifest.json"), { manifest: "/manifest.json" }, entry("Gone", "/nope"), entry("List", "/list.json")];
		const result = await runFake({ list: { plugins } }, "/list.json");
		expect(result.failed).toEqual([
			expect.stringContaining("list: the site doesn't show 1 entry without"),
			expect.stringMatching(/plugins\[1\] "Mine": "manifest" is refused: only the user/),
			expect.stringContaining('plugins[2] "Gone": answered HTTP 404'),
			expect.stringContaining('plugins[3] "List": leads to another list'),
		]);
	});

	it.each<[string, FakePluginOptions, RegExp]>([
		["no plugins", { list: { plugins: [] } }, /the list needs "name"/],
		["without CORS", { faults: { list: { cors: false } } }, /no "Access-Control-Allow-Origin/],
		["a redirect without CORS", { faults: { list: { redirect: "/other", cors: false } } }, /the redirect from/],
		["answered 503", { faults: { list: { status: 503 } } }, /answered HTTP 503/],
		["not JSON", { faults: { list: { body: "no" } } }, /not JSON/],
		["over the limit", { faults: { list: { body: huge(300 * 1024) } } }, /over 256 KiB/],
		["never sent", { faults: { list: { silent: true } } }, /no answer within/],
	])("fails: %s", async (_name, options, line) => {
		const result = await runFake(options, "/list.json");
		expect(result.failed[0]).toMatch(line);
	});
});

describe("the command", () => {
	const exec = promisify(execFile);
	const cli = (...args: string[]) => exec(process.execPath, [path.join(import.meta.dirname, "../src/check-cli.ts"), ...args]);

	it("exits 0 for a good plugin, 1 for a fault, 2 when called wrongly", async () => {
		fake = await startFakePlugin(good);
		expect((await cli(fake.manifestUrl, "--query", "sintel")).stdout).toContain('ok    search "sintel"');
		fake.setFault("search", { cors: false });
		await expect(cli(fake.manifestUrl)).rejects.toMatchObject({ code: 1 });
		await expect(cli()).rejects.toMatchObject({ code: 2 });
		await expect(cli(fake.manifestUrl, "--query")).rejects.toMatchObject({ code: 2 });
		await expect(cli(fake.manifestUrl, "--verbose")).rejects.toMatchObject({ code: 2 });
	}, 30_000);

	it("sends the header a browser would, to a real server", async () => {
		const seen: string[] = [];
		const server = http.createServer((req, res) => {
			seen.push(req.headers.origin ?? "");
			res.writeHead(404, { "access-control-allow-origin": "*" }).end();
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		closing.push(() => new Promise((done) => server.close(done)));
		await run(`http://127.0.0.1:${(server.address() as { port: number }).port}/manifest.json`);
		expect(seen).toEqual(["https://site.example"]);
	});
});
