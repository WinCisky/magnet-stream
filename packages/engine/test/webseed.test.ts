// Web seeds (BEP 19, M5-02): which URLs are accepted, and how a piece maps
// to file URLs and byte ranges (single-file, multi-file, hybrid with BEP 47
// padding, v2-only with piece-aligned files). The HTTP side is in
// webseed.integration.test.ts.

import { describe, expect, it } from "vitest";
import { makeTorrent } from "@magnet-stream/fake-peer";
import { parseInfoDict } from "../src/metainfo.ts";
import { MAX_WEB_SEEDS, WebSeedMap, checkWebSeedUrl, publicHost, spansOf, webSeedFileUrl, webSeedUrls, type WebSeedPolicy } from "../src/webseed.ts";

const KiB = 1024;
const open: WebSeedPolicy = { httpsOnly: false, allowPrivate: false };
const httpsPage: WebSeedPolicy = { httpsOnly: true, allowPrivate: false };
const local: WebSeedPolicy = { httpsOnly: false, allowPrivate: true };

describe("web seed URLs", () => {
	it("only http: and https:, and only https: on an https page", () => {
		expect(checkWebSeedUrl("https://cdn.example.org/files/", open)).toBe("https://cdn.example.org/files/");
		expect(checkWebSeedUrl("http://cdn.example.org/files/", open)).toBe("http://cdn.example.org/files/");
		expect(checkWebSeedUrl("http://cdn.example.org/files/", httpsPage)).toBeUndefined();
		expect(checkWebSeedUrl("https://cdn.example.org/files/", httpsPage)).toBe("https://cdn.example.org/files/");
		for (const bad of ["ftp://cdn.example.org/a", "file:///etc/passwd", "javascript:alert(1)", "data:text/plain,x", "ws://cdn.example.org/", "blob:https://x.org/1", "//cdn.example.org/a", "cdn.example.org/a"]) {
			expect(checkWebSeedUrl(bad, open), bad).toBeUndefined();
		}
	});

	it("no credentials, no private or loopback host (unless allowed for tests), bounded length", () => {
		expect(checkWebSeedUrl("https://user:pw@cdn.example.org/", open)).toBeUndefined();
		expect(checkWebSeedUrl("https://user@cdn.example.org/", open)).toBeUndefined();
		for (const host of ["127.0.0.1", "10.1.2.3", "192.168.1.10", "172.16.0.1", "169.254.1.1", "0.0.0.0", "[::1]", "[fe80::1]", "[fd00::1]", "localhost", "nas.local", "router.lan", "printer", "0x7f.1", "2130706433"]) {
			expect(checkWebSeedUrl(`http://${host}:8080/f`, open), host).toBeUndefined();
		}
		expect(checkWebSeedUrl("http://127.0.0.1:8080/f", local)).toBe("http://127.0.0.1:8080/f");
		expect(checkWebSeedUrl("http://8.8.8.8/f", open)).toBe("http://8.8.8.8/f");
		expect(checkWebSeedUrl("http://[2606:4700::1]/f", open)).toBe("http://[2606:4700::1]/f");
		expect(checkWebSeedUrl(`https://cdn.example.org/${"a".repeat(2100)}`, open)).toBeUndefined();
		expect(checkWebSeedUrl(42, open)).toBeUndefined();
		// The fragment is dropped.
		expect(checkWebSeedUrl("https://cdn.example.org/f#x", open)).toBe("https://cdn.example.org/f");
		expect(publicHost("cdn.example.org.")).toBe(true);
		expect(publicHost("svc.home.arpa")).toBe(false);
		// Every trailing dot, and no empty label (review fix).
		expect(publicHost("router.lan..")).toBe(false);
		expect(publicHost("localhost...")).toBe(false);
		expect(publicHost("nas..local")).toBe(false);
		expect(publicHost(".example.org")).toBe(false);
		expect(publicHost("cdn.example.org..")).toBe(true);
	});

	it("at most MAX_WEB_SEEDS, without duplicates, refused ones skipped", () => {
		const raws = ["http://127.0.0.1/x", "https://a.example.org/", "https://a.example.org/#dup", ...Array.from({ length: 10 }, (_, i) => `https://m${i}.example.org/`)];
		const urls = webSeedUrls(raws, open);
		expect(urls).toHaveLength(MAX_WEB_SEEDS);
		expect(urls[0]).toBe("https://a.example.org/");
		expect(new Set(urls).size).toBe(urls.length);
	});
});

describe("piece → file URLs and ranges", () => {
	it("single file: the URL is the file, or the directory it sits in (trailing slash)", async () => {
		const t = makeTorrent({ seed: 1, size: 100 * KiB + 3, pieceLength: 32 * KiB, name: "My Movie (2026).mkv" });
		const meta = await parseInfoDict(t.info, t.infoHashHex);
		expect(meta.multiFile).toBe(false);
		const file = meta.files[0];
		expect(webSeedFileUrl("https://cdn.example.org/dl/movie.mkv", meta, file)).toBe("https://cdn.example.org/dl/movie.mkv");
		expect(webSeedFileUrl("https://cdn.example.org/dl/", meta, file)).toBe("https://cdn.example.org/dl/My%20Movie%20(2026).mkv");
		const map = new WebSeedMap("https://cdn.example.org/dl/", meta);
		expect(map.piece(1)).toEqual({ requests: [{ url: "https://cdn.example.org/dl/My%20Movie%20(2026).mkv", start: 32 * KiB, end: 64 * KiB - 1, at: 0, fileLength: 100 * KiB + 3 }], zeros: [] });
		// The last piece is short.
		const last = map.piece(meta.pieceCount - 1)!;
		expect(last.requests[0]).toMatchObject({ start: 96 * KiB, end: 100 * KiB + 2 });
	});

	it("multi-file: URL + name/ + path, each component percent-encoded; a piece that spans files takes one range per file", async () => {
		const t = makeTorrent({
			seed: 2,
			name: "Show é",
			pieceLength: 16 * KiB,
			files: [
				{ path: ["S01", "e1 #1.mkv"], length: 10 * KiB },
				{ path: ["S01", "empty"], length: 0 },
				{ path: ["S01", "100%?.srt"], length: 3 * KiB },
				{ path: ["z.nfo"], length: 20 * KiB },
			],
		});
		const meta = await parseInfoDict(t.info, t.infoHashHex);
		expect(meta.multiFile).toBe(true);
		const base = "https://cdn.example.org/pub";
		expect(webSeedFileUrl(base, meta, meta.files[0])).toBe("https://cdn.example.org/pub/Show%20%C3%A9/S01/e1%20%231.mkv");
		expect(webSeedFileUrl(`${base}/`, meta, meta.files[2])).toBe("https://cdn.example.org/pub/Show%20%C3%A9/S01/100%25%3F.srt");
		const map = new WebSeedMap(base, meta);
		// Piece 0: 10 KiB of e1, the empty file (nothing), 3 KiB of the subtitles, 3 KiB of z.nfo.
		const p0 = map.piece(0)!;
		expect(p0.zeros).toEqual([]);
		expect(p0.requests.map((r) => [r.url.split("/").pop(), r.start, r.end, r.at])).toEqual([
			["e1%20%231.mkv", 0, 10 * KiB - 1, 0],
			["100%25%3F.srt", 0, 3 * KiB - 1, 10 * KiB],
			["z.nfo", 0, 3 * KiB - 1, 13 * KiB],
		]);
		// Piece 1: more of z.nfo, piece 2 (short) its end.
		expect(map.piece(1)!.requests.map((r) => [r.start, r.end, r.at])).toEqual([[3 * KiB, 19 * KiB - 1, 0]]);
		expect(map.piece(2)!.requests.map((r) => [r.start, r.end, r.at])).toEqual([[19 * KiB, 20 * KiB - 1, 0]]);
		// A block inside a piece.
		expect(map.plan(12 * KiB, 2 * KiB)!.requests.map((r) => [r.url.split("/").pop(), r.start, r.end, r.at])).toEqual([["100%25%3F.srt", 2 * KiB, 3 * KiB - 1, 0], ["z.nfo", 0, KiB - 1, KiB]]);
	});

	it("a path component a URL would resolve away is never fetched", async () => {
		const t = makeTorrent({ seed: 3, name: "d", pieceLength: 16 * KiB, files: [{ path: ["..", "x"], length: 5 }, { path: ["ok"], length: 5 }] });
		const meta = await parseInfoDict(t.info, t.infoHashHex);
		expect(webSeedFileUrl("https://cdn.example.org/", meta, meta.files[0])).toBeUndefined();
		expect(new WebSeedMap("https://cdn.example.org/", meta).piece(0)).toBeUndefined();
	});

	it("hybrid with BEP 47 padding: padding files are zeros, never fetched", async () => {
		const t = makeTorrent({
			seed: 4,
			version: "hybrid",
			pieceLength: 16 * KiB,
			files: [
				{ path: ["a.bin"], length: 20 * KiB },
				{ path: ["b.bin"], length: 5 * KiB },
			],
		});
		const meta = await parseInfoDict(t.info, t.infoHashHex);
		const pad = meta.files.findIndex((f) => f.padding);
		expect(pad).toBeGreaterThan(0);
		expect(webSeedFileUrl("https://cdn.example.org/", meta, meta.files[pad])).toBeUndefined();
		const map = new WebSeedMap("https://cdn.example.org/", meta);
		// Piece 1: 4 KiB of a.bin, then 12 KiB of padding.
		const p1 = map.piece(1)!;
		expect(p1.requests.map((r) => [r.url.split("/").pop(), r.start, r.end, r.at])).toEqual([["a.bin", 16 * KiB, 20 * KiB - 1, 0]]);
		expect(p1.zeros).toEqual([{ at: 4 * KiB, length: 12 * KiB }]);
		expect(map.piece(2)!.requests.map((r) => [r.url.split("/").pop(), r.start, r.end])).toEqual([["b.bin", 0, 5 * KiB - 1]]);
		expect(spansOf(meta, 16 * KiB, 16 * KiB).filter((s) => s.file === pad)).toEqual([]);
	});

	it("v2-only: files start at piece boundaries, a file's last piece ends with it", async () => {
		const t = makeTorrent({
			seed: 5,
			version: 2,
			pieceLength: 16 * KiB,
			files: [
				{ path: ["one.bin"], length: 20 * KiB },
				{ path: ["two.bin"], length: 1 * KiB },
			],
		});
		const meta = await parseInfoDict(t.info, t.infoHashHex);
		expect(meta.multiFile).toBe(true);
		expect(meta.files.map((f) => f.offset)).toEqual([0, 32 * KiB]);
		const map = new WebSeedMap("https://cdn.example.org/", meta);
		expect(map.piece(1)!.requests.map((r) => [r.url, r.start, r.end])).toEqual([[`https://cdn.example.org/${encodeURIComponent(t.name)}/one.bin`, 16 * KiB, 20 * KiB - 1]]);
		expect(map.piece(1)!.zeros).toEqual([]);
		// Between the files: nothing to fetch.
		expect(spansOf(meta, 20 * KiB, 12 * KiB)).toEqual([{ at: 0, length: 12 * KiB, fileOffset: 0 }]);
		expect(map.piece(2)!.requests.map((r) => [r.url.split("/").pop(), r.start, r.end, r.at])).toEqual([["two.bin", 0, KiB - 1, 0]]);
	});

	it("v2-only single file: the URL is the file", async () => {
		const t = makeTorrent({ seed: 6, version: 2, size: 40 * KiB, pieceLength: 16 * KiB, name: "clip.mp4" });
		const meta = await parseInfoDict(t.info, t.infoHashHex);
		expect(meta.multiFile).toBe(false);
		expect(webSeedFileUrl("https://cdn.example.org/v/", meta, meta.files[0])).toBe("https://cdn.example.org/v/clip.mp4");
	});
});
