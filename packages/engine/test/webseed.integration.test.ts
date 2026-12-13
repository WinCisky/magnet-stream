// Web seeds (BEP 19, M5-02) against local HTTP servers (fake-peer's
// startFakeWebSeed): a session with no peer at all downloads a torrent from
// a web seed alone, every piece verified; web seeds without Range support,
// with error statuses, oversized, short or mis-ranged bodies, or wrong data
// are dropped (after bounded retries when retrying can help) without
// blocking the session; the bytes are counted on the `webseed` path, none
// through a gateway. The tunnel is a fake WebSocket that carries nothing.
// (CORS itself is the browser's: a fetch it blocks fails like a network
// error, simulated here; the browser session covers the real thing,
// tools/e2e/src/webseed-session.ts.)

import { afterEach, describe, expect, it } from "vitest";
import { SUBPROTOCOL } from "@magnet-stream/tunnel-protocol";
import { makeTorrent, startFakeWebSeed, type FakeTorrent, type FakeWebSeed, type WebSeedBehaviour } from "@magnet-stream/fake-peer";
import { ConnectionManager, parseInfoDict, type WebSeedOptions, type WebSocketLike } from "../src/index.ts";

const MiB = 1024 * 1024;

/** A gateway that opens and never carries anything (the session has no peer). */
class IdleSocket implements WebSocketLike {
	binaryType = "blob";
	readyState = 0;
	protocol = "";
	private listeners: Record<string, ((e: { data?: unknown; code?: number }) => void)[]> = {};
	addEventListener(type: string, l: (e: { data?: unknown; code?: number }) => void) {
		(this.listeners[type] ??= []).push(l);
	}
	emit(type: string, e: { data?: unknown; code?: number } = {}) {
		for (const l of this.listeners[type] ?? []) l(e);
	}
	send() {}
	close(code = 1000) {
		this.readyState = 3;
		this.emit("close", { code });
	}
}

const factory = (_url: string, protocol: string) => {
	const ws = new IdleSocket();
	queueMicrotask(() => {
		ws.readyState = 1;
		ws.protocol = protocol === SUBPROTOCOL ? SUBPROTOCOL : "";
		ws.emit("open");
	});
	return ws;
};

const servers: FakeWebSeed[] = [];
const managers: ConnectionManager[] = [];

afterEach(async () => {
	for (const m of managers.splice(0)) m.stop();
	await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function seed(torrent: FakeTorrent, behaviour: WebSeedBehaviour = {}): Promise<FakeWebSeed> {
	const s = await startFakeWebSeed(torrent, behaviour);
	servers.push(s);
	return s;
}

function manager(torrent: FakeTorrent, webSeeds: WebSeedOptions): ConnectionManager {
	const mgr = new ConnectionManager({
		gatewayUrl: "ws://gateway.example/v1/tunnel",
		infoHash: torrent.infoHash,
		allowPrivate: true,
		factory,
		stallTimeoutMs: 20_000,
		// Retries are judged on the sweep: a short one keeps the tests quick.
		sweepMs: 25,
		webSeeds: { retryMs: 50, timeoutMs: 2_000, ...webSeeds },
	});
	managers.push(mgr);
	return mgr;
}

/** Download the whole torrent; every piece handed over is compared with the source. */
async function download(torrent: FakeTorrent, mgr: ConnectionManager) {
	const meta = await parseInfoDict(torrent.info, torrent.infoHashHex);
	let mismatched = 0;
	const result = await mgr.download(meta, {
		onPiece: (piece, data) => {
			const at = piece * meta.pieceLength;
			if (!Buffer.from(data).equals(Buffer.from(torrent.data.subarray(at, at + data.length)))) mismatched++;
		},
	});
	return { meta, result, mismatched, diag: mgr.diagnostics() };
}

function expectComplete(r: Awaited<ReturnType<typeof download>>): void {
	expect(r.result.verified.length).toBe(r.meta.pieceCount);
	expect(r.result.missing).toEqual([]);
	expect(r.result.corrupt).toEqual([]);
	expect(r.mismatched).toBe(0);
}

describe("web seeds: downloads from HTTP alone", { timeout: 20_000 }, () => {
	it("a single-file v1 torrent, from the URL of its directory", async () => {
		const torrent = makeTorrent({ seed: 1901, size: 3 * MiB + 1234, pieceLength: 256 * 1024 });
		const ws = await seed(torrent);
		const r = await download(torrent, manager(torrent, { urls: [ws.url] }));
		expectComplete(r);
		expect(r.diag.paths.webseed.downloaded).toBe(torrent.totalLength);
		expect(r.diag.paths.webseed.connections).toBe(1);
		expect(r.diag.paths.cloudflare.downloaded + r.diag.paths.vps.downloaded).toBe(0);
		expect(r.diag.webseeds).toMatchObject({ sources: 1, refused: 0, failures: {}, dropped: {} });
		// Adjacent blocks go in one range: far fewer HTTP requests than blocks.
		expect(ws.stats.requests).toBeLessThan(Math.ceil(torrent.totalLength / (16 * 1024)) / 8);
		expect(ws.stats.log.every((l) => l.startsWith(`/files/${torrent.name} bytes=`))).toBe(true);
	});

	it("a single-file torrent whose URL is the file itself", async () => {
		const torrent = makeTorrent({ seed: 1902, size: MiB, pieceLength: 64 * 1024, name: "movie one.mkv" });
		const ws = await seed(torrent);
		const r = await download(torrent, manager(torrent, { urls: [`${ws.url}movie%20one.mkv`] }));
		expectComplete(r);
		expect(ws.stats.log.every((l) => l.startsWith("/files/movie%20one.mkv "))).toBe(true);
	});

	it("a multi-file v1 torrent: pieces that span files take one range per file, names percent-encoded", async () => {
		const files = [
			{ path: ["a", "first part.bin"], length: 300 * 1024 + 7 },
			{ path: ["a", "empty"], length: 0 },
			{ path: ["b#c", "100%?.bin"], length: 50 * 1024 },
			{ path: ["zz.bin"], length: 700 * 1024 },
		];
		const torrent = makeTorrent({ seed: 1903, files, pieceLength: 128 * 1024, name: "dir é" });
		const ws = await seed(torrent);
		const r = await download(torrent, manager(torrent, { urls: [ws.url] }));
		expectComplete(r);
		const paths = new Set(ws.stats.log.map((l) => l.split(" ")[0]));
		expect([...paths].sort()).toEqual(["/files/dir%20%C3%A9/a/first%20part.bin", "/files/dir%20%C3%A9/b%23c/100%25%3F.bin", "/files/dir%20%C3%A9/zz.bin"]);
	});

	it("a hybrid torrent with padding files: the padding is never fetched", async () => {
		const files = [
			{ path: ["one.bin"], length: 200 * 1024 + 5 },
			{ path: ["two.bin"], length: 90 * 1024 },
			{ path: ["three.bin"], length: 300 * 1024 },
		];
		const torrent = makeTorrent({ seed: 1904, files, pieceLength: 64 * 1024, version: "hybrid" });
		expect(torrent.files.some((f) => f.pad)).toBe(true);
		const ws = await seed(torrent);
		const r = await download(torrent, manager(torrent, { urls: [ws.url] }));
		expectComplete(r);
		expect(ws.stats.log.some((l) => l.includes(".pad"))).toBe(false);
		// Only the real bytes came over HTTP (padding is zeros, filled in locally).
		const real = torrent.files.filter((f) => !f.pad).reduce((n, f) => n + f.length, 0);
		expect(ws.stats.served).toBe(real);
	});

	it("a v2-only torrent whose files fit in one piece (no piece layer needed)", async () => {
		const files = [
			{ path: ["x.bin"], length: 60 * 1024 },
			{ path: ["y.bin"], length: 64 * 1024 },
			{ path: ["z.bin"], length: 1000 },
		];
		const torrent = makeTorrent({ seed: 1905, files, pieceLength: 64 * 1024, version: 2 });
		const ws = await seed(torrent);
		const r = await download(torrent, manager(torrent, { urls: [ws.url] }));
		expectComplete(r);
		expect(ws.stats.served).toBe(files.reduce((n, f) => n + f.length, 0));
	});

	it("the info dict's url-list, without ws= in the magnet", async () => {
		const plain = makeTorrent({ seed: 1906, size: MiB, pieceLength: 128 * 1024 });
		const ws = await seed(plain);
		// Same name and bytes, with the url-list in its info dict.
		const torrent = makeTorrent({ seed: 1906, size: MiB, pieceLength: 128 * 1024, urlList: [ws.url] });
		const r = await download(torrent, manager(torrent, {}));
		expectComplete(r);
		expect(r.diag.webseeds.sources).toBe(1);
		// And off on request.
		const off = manager(torrent, { urlList: false });
		off.setInfo(r.meta);
		expect(off.diagnostics().webseeds.sources).toBe(0);
	});
});

// The good seed is slowed down (small ranges, one at a time, a delay per
// request) so that the bad one is judged before the download ends.
const SLOW_GOOD = { delayMs: 100 } as const;
const ONE_AT_A_TIME = { concurrency: 1, maxRunBytes: 64 * 1024 } as const;

describe("web seeds without a gateway", { timeout: 20_000 }, () => {
	/** A gateway that is down: every WebSocket closes before it opens. */
	const down = () => {
		const ws = new IdleSocket();
		queueMicrotask(() => {
			ws.readyState = 3;
			ws.emit("error");
			ws.emit("close", { code: 1006 });
		});
		return ws;
	};

	it("the tunnel never opens: the web seed alone completes the download", async () => {
		const torrent = makeTorrent({ seed: 1940, size: 2 * MiB, pieceLength: 256 * 1024 });
		const ws = await seed(torrent);
		const mgr = new ConnectionManager({ gatewayUrl: "ws://gateway.example/v1/tunnel", infoHash: torrent.infoHash, allowPrivate: true, factory: down, stallTimeoutMs: 5_000, webSeeds: { urls: [ws.url] } });
		managers.push(mgr);
		const r = await download(torrent, mgr);
		expectComplete(r);
		expect(r.diag.paths.webseed.downloaded).toBe(torrent.totalLength);
	});

	it("the tunnel never opens and the web seed fails: the download stalls out, it does not hang", async () => {
		const torrent = makeTorrent({ seed: 1941, size: MiB, pieceLength: 256 * 1024 });
		const ws = await seed(torrent, { status: 404 });
		const mgr = new ConnectionManager({
			gatewayUrl: "ws://gateway.example/v1/tunnel",
			infoHash: torrent.infoHash,
			allowPrivate: true,
			factory: down,
			stallTimeoutMs: 1_000,
			sweepMs: 25,
			webSeeds: { urls: [ws.url] },
		});
		managers.push(mgr);
		const meta = await parseInfoDict(torrent.info, torrent.infoHashHex);
		await expect(mgr.download(meta)).rejects.toThrow(/no progress/);
		expect(mgr.diagnostics().webseeds.dropped).toEqual({ http_4xx: 1 });
	});
});

describe("web seeds the session refuses", () => {
	it("on an https page only https: web seeds (the page's protocol, or the option); never more than 4", async () => {
		const torrent = makeTorrent({ seed: 1930, size: MiB, pieceLength: 256 * 1024 });
		const meta = await parseInfoDict(torrent.info, torrent.infoHashHex);
		const urls = ["http://127.0.0.1:9/a/", "https://127.0.0.1:9/b/", "ftp://127.0.0.1/c", "https://u:p@127.0.0.1:9/d/"];
		const g = globalThis as { location?: unknown };
		const before = g.location;
		g.location = { protocol: "https:" };
		try {
			const onHttps = manager(torrent, { urls });
			onHttps.setInfo(meta);
			expect(onHttps.diagnostics().webseeds).toMatchObject({ sources: 1, refused: 3 });
		} finally {
			if (before === undefined) delete g.location;
			else g.location = before;
		}
		const onHttp = manager(torrent, { urls });
		onHttp.setInfo(meta);
		expect(onHttp.diagnostics().webseeds).toMatchObject({ sources: 2, refused: 2 });
		const forced = manager(torrent, { urls, httpsOnly: true });
		forced.setInfo(meta);
		expect(forced.diagnostics().webseeds).toMatchObject({ sources: 1, refused: 3 });
		const many = manager(torrent, { urls: Array.from({ length: 9 }, (_, i) => `https://127.0.0.${i + 1}/`) });
		many.setInfo(meta);
		expect(many.diagnostics().webseeds).toMatchObject({ sources: 4, refused: 5 });
		// Off: none at all.
		const off = new ConnectionManager({ gatewayUrl: "ws://gateway.example/v1/tunnel", infoHash: torrent.infoHash, allowPrivate: true, factory, webSeeds: false });
		managers.push(off);
		off.setInfo(meta);
		expect(off.diagnostics().webseeds.sources).toBe(0);
	});

	it("loopback and private hosts only with the allowPrivate test option", async () => {
		const torrent = makeTorrent({ seed: 1931, size: MiB, pieceLength: 256 * 1024 });
		const meta = await parseInfoDict(torrent.info, torrent.infoHashHex);
		const mgr = new ConnectionManager({
			gatewayUrl: "ws://gateway.example/v1/tunnel",
			infoHash: torrent.infoHash,
			factory,
			webSeeds: { urls: ["http://127.0.0.1:9/", "http://192.168.0.2/", "https://cdn.example.org/"] },
		});
		managers.push(mgr);
		mgr.setInfo(meta);
		expect(mgr.diagnostics().webseeds).toMatchObject({ sources: 1, refused: 2 });
	});
});

describe("web seeds that misbehave are dropped without blocking the session", { timeout: 20_000 }, () => {
	it("no Range support: a 200 to a partial request is aborted unread, the seed dropped at once", async () => {
		const torrent = makeTorrent({ seed: 1910, size: 16 * MiB, pieceLength: 256 * 1024 });
		const noRange = await seed(torrent, { ranges: false });
		const good = await seed(torrent);
		const r = await download(torrent, manager(torrent, { urls: [noRange.url, good.url] }));
		expectComplete(r);
		expect(r.diag.webseeds.dropped).toEqual({ no_range: 1 });
		// The 16 MiB answers were not read whole.
		expect(noRange.stats.served).toBeLessThan(torrent.totalLength / 2);
		expect(r.diag.paths.webseed.downloaded).toBe(torrent.totalLength);
	});

	it("an error status: dropped at once (4xx); retried, then used (5xx that clears)", async () => {
		const torrent = makeTorrent({ seed: 1911, size: 2 * MiB, pieceLength: 256 * 1024 });
		const missing = await seed(torrent, { status: 404 });
		const flaky = await seed(torrent, { failFirst: 1 });
		const r = await download(torrent, manager(torrent, { urls: [missing.url, flaky.url] }));
		expectComplete(r);
		expect(missing.stats.requests).toBeLessThanOrEqual(3);
		expect(r.diag.webseeds.dropped).toEqual({ http_4xx: 1 });
		expect(r.diag.webseeds.failures).toEqual({ http_4xx: 1, http_5xx: 1 });
	});

	it("a seed that fails every time is tried a bounded number of times, then dropped", async () => {
		const torrent = makeTorrent({ seed: 1912, size: MiB, pieceLength: 256 * 1024 });
		const down = await seed(torrent, { status: 503 });
		const good = await seed(torrent, SLOW_GOOD);
		const r = await download(torrent, manager(torrent, { urls: [down.url, good.url], maxFailures: 3, ...ONE_AT_A_TIME }));
		expectComplete(r);
		expect(r.diag.webseeds.dropped).toEqual({ http_5xx: 1 });
		expect(r.diag.webseeds.failures.http_5xx).toBe(3);
		expect(down.stats.requests).toBe(3);
	});

	it("no CORS (the browser refuses the response: fetch fails) on the first request: dropped at once (IMP-06)", async () => {
		const torrent = makeTorrent({ seed: 1913, size: MiB, pieceLength: 256 * 1024 });
		const good = await seed(torrent, SLOW_GOOD);
		let blocked = 0;
		const blockedUrl = "http://127.0.0.2:9/files/";
		const fetchImpl: typeof fetch = (input, init) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.startsWith(blockedUrl)) {
				blocked++;
				return Promise.reject(new TypeError("Failed to fetch"));
			}
			return fetch(input, init);
		};
		const r = await download(torrent, manager(torrent, { urls: [blockedUrl, good.url], fetch: fetchImpl, ...ONE_AT_A_TIME }));
		expectComplete(r);
		expect(r.diag.webseeds.dropped).toEqual({ network: 1 });
		expect(r.diag.webseeds.failures).toEqual({ network: 1 });
		expect(blocked).toBe(1);
	});

	it("a seed that delivered and then fails with a network error is still retried (an outage can clear) (IMP-06)", async () => {
		const torrent = makeTorrent({ seed: 1920, size: 2 * MiB, pieceLength: 256 * 1024 });
		const flaky = await seed(torrent);
		let calls = 0;
		const fetchImpl: typeof fetch = (input, init) => {
			calls++;
			// The first request is served; the next two fail like a dropped connection; then it is back.
			if (calls === 2 || calls === 3) return Promise.reject(new TypeError("Failed to fetch"));
			return fetch(input, init);
		};
		const r = await download(torrent, manager(torrent, { urls: [flaky.url], fetch: fetchImpl, maxFailures: 3, ...ONE_AT_A_TIME }));
		expectComplete(r);
		expect(r.diag.webseeds.failures).toEqual({ network: 2 });
		expect(r.diag.webseeds.dropped).toEqual({});
	});

	it("more bytes than asked: the body is cut, the seed dropped", async () => {
		const torrent = makeTorrent({ seed: 1914, size: 2 * MiB, pieceLength: 256 * 1024 });
		const big = await seed(torrent, { extraBytes: 100_000 });
		const good = await seed(torrent, { delayMs: 200 });
		const r = await download(torrent, manager(torrent, { urls: [big.url, good.url] }));
		expectComplete(r);
		expect(r.diag.webseeds.dropped).toEqual({ oversized: 1 });
	});

	it("fewer bytes than asked: retried, then dropped", async () => {
		const torrent = makeTorrent({ seed: 1915, size: MiB, pieceLength: 256 * 1024 });
		// (Short of more than a block: nothing of it is delivered.)
		const short = await seed(torrent, { shortBytes: 60_000 });
		const good = await seed(torrent, SLOW_GOOD);
		const r = await download(torrent, manager(torrent, { urls: [short.url, good.url], ...ONE_AT_A_TIME }));
		expectComplete(r);
		expect(r.diag.webseeds.dropped).toEqual({ short: 1 });
	});

	it("a seed that delivers a little and then fails, every time, is dropped after a bounded number of failures", async () => {
		const torrent = makeTorrent({ seed: 1920, size: 4 * MiB, pieceLength: 256 * 1024 });
		// Each answer lacks its last bytes: the blocks before them are delivered.
		const short = await seed(torrent, { shortBytes: 1000 });
		const good = await seed(torrent, { delayMs: 50 });
		const r = await download(torrent, manager(torrent, { urls: [short.url, good.url], maxFailures: 2, ...ONE_AT_A_TIME }));
		expectComplete(r);
		// Two in a row without a block, or eight in all.
		expect(r.diag.webseeds.dropped).toEqual({ short: 1 });
		expect(r.diag.webseeds.failures.short).toBeGreaterThanOrEqual(2);
		expect(r.diag.webseeds.failures.short).toBeLessThanOrEqual(8);
		expect(short.stats.requests).toBe(r.diag.webseeds.failures.short);
	});

	it("another range than asked: dropped at once", async () => {
		const torrent = makeTorrent({ seed: 1916, size: MiB, pieceLength: 256 * 1024 });
		const wrong = await seed(torrent, { wrongRange: true });
		const good = await seed(torrent, { delayMs: 200 });
		const r = await download(torrent, manager(torrent, { urls: [wrong.url, good.url] }));
		expectComplete(r);
		expect(r.diag.webseeds.dropped).toEqual({ bad_range: 1 });
	});

	it("a hidden Content-Range (not exposed by CORS) is fine: the length and the hash decide", async () => {
		const torrent = makeTorrent({ seed: 1917, size: MiB, pieceLength: 256 * 1024 });
		const ws = await seed(torrent, { exposeRange: false });
		// Node's fetch shows every header: hide it as a browser would.
		const fetchImpl: typeof fetch = async (input, init) => {
			const res = await fetch(input, init);
			const headers = new Headers(res.headers);
			headers.delete("content-range");
			return new Response(res.body, { status: res.status, headers });
		};
		const r = await download(torrent, manager(torrent, { urls: [ws.url], fetch: fetchImpl }));
		expectComplete(r);
	});

	it("wrong data: banned like a corrupting peer after two failed pieces; the good seed completes", async () => {
		const torrent = makeTorrent({ seed: 1918, size: 2 * MiB, pieceLength: 256 * 1024 });
		const bad = await seed(torrent, { corrupt: true });
		const good = await seed(torrent, { delayMs: 150 });
		const mgr = manager(torrent, { urls: [bad.url, good.url] });
		const r = await download(torrent, mgr);
		expectComplete(r);
		expect(r.result.hashFailures).toBeGreaterThanOrEqual(2);
		expect(r.result.banned).toBe(1);
		expect(r.diag.webseeds.dropped).toEqual({ corrupt: 1 });
		expect(mgr.strikesOf("webseed:0")).toBe(2);
	});

	it("a seed that never answers times out, and the session goes on with the other", async () => {
		const torrent = makeTorrent({ seed: 1919, size: MiB, pieceLength: 256 * 1024 });
		const slow = await seed(torrent, { delayMs: 10_000 });
		const good = await seed(torrent, SLOW_GOOD);
		const r = await download(torrent, manager(torrent, { urls: [slow.url, good.url], timeoutMs: 400, maxFailures: 2, ...ONE_AT_A_TIME }));
		expectComplete(r);
		expect(r.diag.webseeds.failures).toEqual({ timeout: 2 });
		expect(r.diag.webseeds.dropped).toEqual({ timeout: 1 });
	});
});
