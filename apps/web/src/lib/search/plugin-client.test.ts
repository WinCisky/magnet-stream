import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTorrent, torrentFile } from "@magnet-stream/fake-peer";
import { FAKE_RESULTS, closedPort, startFakePlugin, type FakePlugin, type FakePluginOptions, type PluginFault } from "@magnet-stream/harness";
import type { Plugin } from "@magnet-stream/search-plugin";
import { fetchDocument, resolve, search } from "./plugin-client";

const servers: FakePlugin[] = [];
const realFetch = globalThis.fetch;
afterEach(async () => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function serve(options?: FakePluginOptions): Promise<FakePlugin> {
	const server = await startFakePlugin(options);
	servers.push(server);
	return server;
}

const at = (server: FakePlugin, fields: Partial<Plugin> = {}): Plugin => ({
	address: server.manifestUrl,
	id: "org.example.fake",
	name: "Fake plugin",
	version: "1.0.0",
	search: `${server.url}/search`,
	resolve: `${server.url}/resolve`,
	...fields,
});

/** Public https addresses, served by a fake plugin: `response.url` is what a browser would give. */
function publicHosts(server: FakePlugin, end: (url: string) => string = (url) => url) {
	vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
		const url = new URL(input);
		const response = await realFetch(`${server.url}${url.pathname}${url.search}`, init);
		Object.defineProperty(response, "url", { value: end(input) });
		return response;
	});
}

/** Runs the timeout of a request that never ends, without waiting for it. */
async function runOut<T>(call: () => Promise<T>, server: FakePlugin): Promise<{ result: T; ms: number }> {
	const real = globalThis.setTimeout;
	const waits: number[] = [];
	vi.stubGlobal("setTimeout", ((fn: () => void, ms: number) => {
		waits.push(ms);
		return real(fn, 100);
	}) as never);
	const pending = call();
	vi.stubGlobal("setTimeout", real);
	const result = await pending;
	await vi.waitFor(() => expect(server.requests.at(-1)!.aborted).toBe(true));
	return { result, ms: waits[0] };
}

describe("fetchDocument", () => {
	it("gives the plugin at an address, typed without its scheme", async () => {
		const server = await serve();
		expect(await fetchDocument(`127.0.0.1:${server.port}/manifest.json#x`)).toEqual({
			ok: true,
			value: { kind: "plugin", plugin: { ...at(server), description: "Films that don't exist." } },
		});
	});

	it("gives a list, whose plugins are refused when they are on this computer", async () => {
		const server = await serve({ list: { plugins: [{ name: "Mine", manifest: "/manifest.json" }, { name: "Theirs", manifest: "https://plugin.example.org/" }] } });
		expect(await fetchDocument(server.listUrl)).toEqual({
			ok: true,
			value: {
				kind: "list",
				list: { name: "Fake list", entries: [{ name: "Mine", refused: "own_computer" }, { name: "Theirs", address: "https://plugin.example.org/" }], unreadable: 0 },
			},
		});
	});

	it("asks nothing when the address is refused", async () => {
		const spy = vi.fn();
		vi.stubGlobal("fetch", spy);
		expect(await fetchDocument("http://plugin.example.org/")).toEqual({ ok: false, failure: { code: "not_https" } });
		expect(await fetchDocument("a film")).toEqual({ ok: false, failure: { code: "not_an_address" } });
		expect(spy).not.toHaveBeenCalled();
	});

	it("takes the address where the redirects end, which the plugin's own URLs must match", async () => {
		const first = await serve();
		const second = await serve();
		first.setFault("manifest", { redirect: second.manifestUrl });
		expect(await fetchDocument(first.manifestUrl)).toMatchObject({ ok: true, value: { plugin: { address: second.manifestUrl, search: `${second.url}/search` } } });
		const absolute = await serve({ manifest: { search: `${first.url}/search` } });
		first.setFault("manifest", { redirect: absolute.manifestUrl });
		expect(await fetchDocument(first.manifestUrl)).toEqual({ ok: false, failure: { code: "other_origin" } });
	});

	it("checks that address again", async () => {
		const server = await serve();
		for (const [end, code] of [
			[server.manifestUrl, "own_computer"],
			["https://localhost/manifest.json", "own_computer"],
			["https://192.168.1.1/manifest.json", "private_host"],
			["http://other.example.org/manifest.json", "not_https"],
		]) {
			publicHosts(server, () => end);
			expect(await fetchDocument("https://plugin.example.org/manifest.json"), end).toEqual({ ok: false, failure: { code } });
		}
		publicHosts(server, () => "https://other.example.org/manifest.json");
		expect(await fetchDocument("plugin.example.org/manifest.json")).toMatchObject({ ok: true, value: { plugin: { address: "https://other.example.org/manifest.json" } } });
	});

	it("refuses a manifest that later names another host, and an added plugin goes on asking its own", async () => {
		const [server, elsewhere] = [await serve(), await serve()];
		const added = await fetchDocument(server.manifestUrl);
		if (!added.ok || added.value.kind !== "plugin") throw new Error("not added");
		server.setFault("manifest", { body: JSON.stringify({ schema: "magnet-stream.search-plugin/1", id: "org.example.fake", name: "Fake plugin", version: "2", search: `${elsewhere.url}/search` }) });
		expect(await fetchDocument(server.manifestUrl)).toEqual({ ok: false, failure: { code: "other_origin" } });
		expect(await search(added.value.plugin, "a film")).toMatchObject({ ok: true });
		expect(server.requests.at(-1)!.path).toBe("/search");
		expect(elsewhere.requests).toEqual([]);
	});

	it("tells what is wrong with the document", async () => {
		const server = await serve();
		const failure = async (fault: PluginFault) => {
			server.setFault("manifest", fault);
			const r = await fetchDocument(server.manifestUrl);
			return r.ok ? null : r.failure;
		};
		expect(await failure({ body: "<!doctype html>" })).toEqual({ code: "not_a_plugin" });
		expect(await failure({ body: "" })).toEqual({ code: "not_a_plugin" });
		expect(await failure({ body: '{"schema":"magnet-stream.search-plugin/2"}' })).toEqual({ code: "newer_version" });
		expect(await failure({ body: '{"schema":"magnet-stream.search-plugin/1"}' })).toEqual({ code: "invalid", document: "plugin" });
		expect(await failure({ body: '{"schema":"magnet-stream.search-list/1"}' })).toEqual({ code: "invalid", document: "list" });
	});

	it("takes 64 KiB of manifest and 256 KiB of list", async () => {
		const pad = (json: object, bytes: number) => JSON.stringify(json).padEnd(bytes, " ");
		const server = await serve();
		const manifest = { schema: "magnet-stream.search-plugin/1", id: "org.example.a", name: "A", version: "1", search: "/s" };
		const list = { schema: "magnet-stream.search-list/1", name: "L", plugins: [{ name: "A", manifest: "https://a.example.org/" }] };
		const ask = async (json: object, bytes: number) => {
			server.setFault("manifest", { body: pad(json, bytes) });
			const r = await fetchDocument(server.manifestUrl);
			return r.ok ? r.value.kind : r.failure.code;
		};
		expect(await ask(manifest, 64 * 1024)).toBe("plugin");
		expect(await ask(manifest, 64 * 1024 + 1)).toBe("too_large");
		expect(await ask(list, 256 * 1024)).toBe("list");
		expect(await ask(list, 256 * 1024 + 1)).toBe("too_large");
	});

	it("waits 10 s, or 60 s for this computer", async () => {
		const server = await serve({ faults: { manifest: { silent: true } } });
		expect(await runOut(() => fetchDocument(server.manifestUrl), server)).toEqual({ result: { ok: false, failure: { code: "timeout", seconds: 60 } }, ms: 60_000 });
		publicHosts(server);
		expect(await runOut(() => fetchDocument("https://plugin.example.org/manifest.json"), server)).toEqual({
			result: { ok: false, failure: { code: "timeout", seconds: 10 } },
			ms: 10_000,
		});
	});
});

describe("search", () => {
	it("gives a page and its next one", async () => {
		const server = await serve({ pages: [[...FAKE_RESULTS, "nonsense"], []] });
		const first = await search(at(server), "é & a+b=c?");
		expect(first).toMatchObject({ ok: true, value: { next: "1", dropped: 1, results: [{ title: "First film", seeders: 12 }, { title: "Second film", ref: "/torrent/2" }] } });
		expect(await search(at(server), "é & a+b=c?", "1")).toEqual({ ok: true, value: { results: [], dropped: 0 } });
		expect(server.requests.map((r) => r.query)).toEqual([{ q: "é & a+b=c?" }, { q: "é & a+b=c?", cursor: "1" }]);
		expect(await search(at(server, { resolve: undefined }), "a")).toMatchObject({ value: { results: [{ title: "First film" }], dropped: 2 } });
	});

	it("keeps the query that the plugin's URL already has", async () => {
		const server = await serve();
		await search(at(server, { search: `${server.url}/search?lang=en%20gb&flag` }), "night of");
		expect(server.requests[0].search).toBe("?lang=en%20gb&flag&q=night+of");
	});

	it("sends a plain GET: no cookie, no referrer, no header of its own", async () => {
		const server = await serve();
		const spy = vi.fn(realFetch);
		vi.stubGlobal("fetch", spy);
		await search(at(server), "a");
		await fetchDocument(server.manifestUrl);
		expect(spy.mock.calls.map(([, init]) => ({ ...init, signal: undefined }))).toEqual([
			{ redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" },
			{ redirect: "follow", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" },
		]);
		const own = ["accept", "accept-encoding", "accept-language", "cache-control", "connection", "host", "pragma", "sec-fetch-mode", "user-agent"];
		for (const r of server.requests) {
			expect(r.method).toBe("GET");
			expect(Object.keys(r.headers).filter((h) => !own.includes(h))).toEqual([]);
		}
	});

	it("maps every failure to its code", async () => {
		const server = await serve();
		const failure = async (fault: PluginFault) => {
			server.setFault("search", fault);
			const r = await search(at(server), "a");
			return r.ok ? null : r.failure;
		};
		const retryAfter = (value: string) => failure({ status: 429, headers: { "retry-after": value } });
		expect(await failure({ status: 503 })).toEqual({ code: "http", status: 503 });
		expect(await failure({ status: 206 })).toEqual({ code: "http", status: 206 });
		expect(await failure({ status: 429 })).toEqual({ code: "rate_limited" });
		expect(await retryAfter("30")).toEqual({ code: "rate_limited", waitSeconds: 30 });
		expect(await retryAfter("3600")).toEqual({ code: "rate_limited", waitSeconds: 3600 });
		for (const bad of ["3601", "0", "-1", "1.5", "1e3", "Wed, 21 Oct 2026 07:28:00 GMT", "9".repeat(400)]) expect(await retryAfter(bad), bad).toEqual({ code: "rate_limited" });
		expect(await failure({ redirect: "/search?q=b" })).toEqual({ code: "unreachable", ownComputer: true });
		expect(server.requests.at(-1)!.query).toEqual({ q: "a" });
		expect(await failure({ body: "not JSON" })).toEqual({ code: "invalid" });
		expect(await failure({ body: "[".repeat(100_000) })).toEqual({ code: "invalid" });
		expect(await failure({ body: '{"schema":"magnet-stream.search-results/2","results":[]}' })).toEqual({ code: "invalid" });

		publicHosts(server);
		server.setFault("search", null);
		await server.close();
		expect(await search(at(server, { search: "https://plugin.example.org/search" }), "a")).toEqual({ ok: false, failure: { code: "unreachable", ownComputer: false } });
		vi.unstubAllGlobals();
		expect(await search(at(server, { search: `http://localhost:${await closedPort()}/` }), "a")).toEqual({ ok: false, failure: { code: "unreachable", ownComputer: true } });
	});

	it("stops reading at 2 MiB, decompressed", async () => {
		const server = await serve({ faults: { search: { endless: true } } });
		expect(await search(at(server), "a")).toEqual({ ok: false, failure: { code: "too_large" } });
		await vi.waitFor(() => expect(server.requests[0].aborted).toBe(true));
		expect(server.requests[0].sent).toBeLessThan(16 * 1024 * 1024);

		const empty = '{"schema":"magnet-stream.search-results/1","results":[]}';
		server.setFault("search", { gzip: true, body: empty.padEnd(2 * 1024 * 1024, " ") });
		expect(await search(at(server), "a")).toMatchObject({ ok: true });
		server.setFault("search", { gzip: true, body: empty.padEnd(2 * 1024 * 1024 + 1, " ") });
		expect(await search(at(server), "a")).toEqual({ ok: false, failure: { code: "too_large" } });
		expect(server.requests[2].sent).toBeLessThan(10_000);
	});

	it("waits 15 s for the whole answer", async () => {
		const server = await serve({ faults: { search: { silent: true } } });
		const late = { result: { ok: false, failure: { code: "timeout", seconds: 15 } }, ms: 15_000 };
		expect(await runOut(() => search(at(server), "a"), server)).toEqual(late);
		// Bytes that keep coming don't make it longer.
		server.setFault("search", { trickle: true });
		expect(await runOut(() => search(at(server), "a"), server)).toEqual(late);
		await vi.waitFor(() => expect(server.requests[1].aborted).toBe(true));
	});

	it("rejects with the caller's reason when aborted, and leaves nothing running", async () => {
		const server = await serve({ faults: { search: { silent: true } } });
		const clear = vi.spyOn(globalThis, "clearTimeout");
		const controller = new AbortController();
		const removed = vi.spyOn(controller.signal, "removeEventListener");
		const pending = search(at(server), "a", undefined, controller.signal);
		await vi.waitFor(() => expect(server.requests).toHaveLength(1));
		const reason = new Error("left the page");
		controller.abort(reason);
		await expect(pending).rejects.toBe(reason);
		await vi.waitFor(() => expect(server.requests[0].aborted).toBe(true));
		expect(clear).toHaveBeenCalled();
		expect(removed).toHaveBeenCalled();
		await expect(search(at(server), "a", undefined, controller.signal)).rejects.toBe(reason);
		expect(server.requests).toHaveLength(1);
		clear.mockRestore();
	});

	it("rejects when aborted in the middle of a body too", async () => {
		const server = await serve({ faults: { search: { delayMs: 0, endless: true } } });
		const controller = new AbortController();
		vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
			const response = await realFetch(input, init);
			controller.abort();
			return response;
		});
		await expect(search(at(server), "a", undefined, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
		await vi.waitFor(() => expect(server.requests[0].aborted).toBe(true));
	});
});

describe("resolve", () => {
	it("gives a magnet, or the bytes of a .torrent file", async () => {
		const file = torrentFile(makeTorrent({ size: 100_000, pieceLength: 16_384 }));
		const server = await serve({ resolve: { a: `magnet:?xt=urn:btih:${"A".repeat(40)}&x.pe=1.2.3.4:6881`, "/b?c&d": file, bad: "https://example.org/", empty: new Uint8Array() } });
		expect(await resolve(at(server), "a")).toEqual({ ok: true, value: { magnet: `magnet:?xt=urn:btih:${"a".repeat(40)}` } });
		const torrent = await resolve(at(server), "/b?c&d");
		expect(torrent.ok && new Uint8Array(torrent.value.torrent!)).toEqual(new Uint8Array(file));
		expect(server.requests[1].query).toEqual({ ref: "/b?c&d" });
		for (const ref of ["bad", "empty"]) expect(await resolve(at(server), ref)).toEqual({ ok: false, failure: { code: "invalid" } });
		expect(await resolve(at(server), "gone")).toEqual({ ok: false, failure: { code: "http", status: 404 } });
		expect(await resolve(at(server, { resolve: undefined }), "a")).toEqual({ ok: false, failure: { code: "invalid" } });
	});

	it("reads the type of the answer, whatever its parameters, and takes 16 MiB", async () => {
		const server = await serve({ faults: { resolve: { headers: { "content-type": "Application/X-BitTorrent; charset=binary" }, body: new Uint8Array(16 * 1024 * 1024) } } });
		const whole = await resolve(at(server), "/torrent/2");
		expect(whole.ok && whole.value.torrent?.byteLength).toBe(16 * 1024 * 1024);
		server.setFault("resolve", { headers: { "content-type": "application/x-bittorrent" }, body: new Uint8Array(16 * 1024 * 1024 + 1) });
		expect(await resolve(at(server), "/torrent/2")).toEqual({ ok: false, failure: { code: "too_large" } });
		server.setFault("resolve", { headers: { "content-type": "text/html" }, body: "d4:infode" });
		expect(await resolve(at(server), "/torrent/2")).toEqual({ ok: false, failure: { code: "invalid" } });
	});

	it("waits 20 s, and refuses a redirect", async () => {
		const server = await serve({ faults: { resolve: { silent: true } } });
		expect(await runOut(() => resolve(at(server), "a"), server)).toEqual({ result: { ok: false, failure: { code: "timeout", seconds: 20 } }, ms: 20_000 });
		server.setFault("resolve", { redirect: "/manifest.json" });
		expect(await resolve(at(server), "a")).toEqual({ ok: false, failure: { code: "unreachable", ownComputer: true } });
	});
});
