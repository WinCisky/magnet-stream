import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { makeTorrent, torrentFile, type FakeTorrent } from "@magnet-stream/fake-peer";
import { dictValueSpan } from "../src/bencode.ts";
import { magnetUri, parseMagnet } from "../src/magnet.ts";
import { MAX_TORRENT_FILE_SIZE, TorrentFileError, magnetOf, parseTorrentFile, torrentMagnet } from "../src/torrent-file.ts";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const text = new TextEncoder();
const cat = (parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const str = (s: string | Uint8Array) => {
	const b = typeof s === "string" ? text.encode(s) : s;
	return cat([text.encode(`${b.length}:`), b]);
};

const SMALL = { size: 200_000, pieceLength: 32_768 } as const;

describe("parseTorrentFile", () => {
	it("reads a v1 file: info bytes as in the file, trackers of announce and announce-list, top-level url-list", async () => {
		const t = makeTorrent({ ...SMALL, seed: 3 });
		const file = torrentFile(t, {
			announce: "udp://tracker.example:1337/announce",
			announceList: [["udp://tracker.example:1337/announce", "https://t2.example/announce"], ["wss://t3.example"]],
			urlList: ["https://cdn.example.org/files/", "https://cdn.example.org/files/"],
			comment: "ignored",
		});
		const parsed = await parseTorrentFile(file);
		expect(parsed.infoBytes).toEqual(t.info);
		expect(parsed.meta.infoHash).toBe(t.infoHashHex);
		expect(parsed.meta.version).toBe("v1");
		expect(parsed.meta.infoHashV1).toBe(t.infoHashHex);
		expect(parsed.meta.infoHashV2).toBeUndefined();
		expect(parsed.meta.name).toBe(t.name);
		expect(parsed.trackers).toEqual(["udp://tracker.example:1337/announce", "https://t2.example/announce", "wss://t3.example"]);
		expect(parsed.webSeeds).toEqual(["https://cdn.example.org/files/"]);
		// The info dict's own url-list is a different thing: none here.
		expect(parsed.meta.urlList).toBeUndefined();

		const m = magnetOf(parsed);
		expect(m.infoHashHex).toBe(t.infoHashHex);
		expect(m.infoHash).toEqual(t.infoHash);
		expect(m.v1).toBe(t.infoHashHex);
		expect(m.v2).toBeUndefined();
		expect(m.webSeeds).toEqual(["https://cdn.example.org/files/"]);
		const again = parseMagnet(magnetUri(m));
		expect(torrentMagnet(parsed)).toBe(magnetUri(m));
		expect(again.infoHashHex).toBe(t.infoHashHex);
		expect(again.v1).toBe(t.infoHashHex);
		expect(again.trackers).toEqual(m.trackers);
		expect(again.webSeeds).toEqual(m.webSeeds);
		expect(again.name).toBe(t.name);
	});

	it("reads a v2-only file: SHA-256 info-hash, truncated on the wire, as parseMagnet does", async () => {
		const t = makeTorrent({ ...SMALL, seed: 4, version: 2 });
		const parsed = await parseTorrentFile(torrentFile(t, { urlList: "https://cdn.example.org/x" }));
		expect(parsed.infoBytes).toEqual(t.info);
		expect(parsed.meta.version).toBe("v2");
		expect(parsed.meta.infoHashV2).toBe(hex(t.infoHashV2!));
		expect(parsed.meta.infoHashV1).toBeUndefined();
		expect(parsed.webSeeds).toEqual(["https://cdn.example.org/x"]);
		const m = magnetOf(parsed);
		expect(m.v1).toBeUndefined();
		expect(m.v2).toBe(hex(t.infoHashV2!));
		const fromMagnet = parseMagnet(t.magnet);
		expect(m.infoHashHex).toBe(fromMagnet.infoHashHex);
		expect(parseMagnet(magnetUri(m)).infoHashHex).toBe(fromMagnet.infoHashHex);
	});

	it("reads a hybrid file: both hashes, the v1 hash on the wire", async () => {
		const t = makeTorrent({ ...SMALL, seed: 5, version: "hybrid", files: [{ path: ["a.mkv"], length: 70_000 }, { path: ["b.srt"], length: 5_000 }] });
		const parsed = await parseTorrentFile(torrentFile(t, { announce: "http://t.example/announce" }));
		expect(parsed.infoBytes).toEqual(t.info);
		expect(parsed.meta.version).toBe("hybrid");
		expect(parsed.meta.infoHashV1).toBe(hex(t.infoHashV1!));
		expect(parsed.meta.infoHashV2).toBe(hex(t.infoHashV2!));
		const m = magnetOf(parsed);
		const fromMagnet = parseMagnet(t.magnet);
		expect({ wire: m.infoHashHex, v1: m.v1, v2: m.v2 }).toEqual({ wire: fromMagnet.infoHashHex, v1: fromMagnet.v1, v2: fromMagnet.v2 });
		expect(m.trackers).toEqual(["http://t.example/announce"]);
		const again = parseMagnet(magnetUri(m));
		expect({ wire: again.infoHashHex, v1: again.v1, v2: again.v2 }).toEqual({ wire: m.infoHashHex, v1: m.v1, v2: m.v2 });
	});

	it("hashes the info bytes as they appear, even with keys an encoder would order differently", async () => {
		const t = makeTorrent({ ...SMALL, seed: 6 });
		// The same info dict, keys in reverse order (a strict encoder would sort them).
		const info = cat([
			text.encode("d"),
			str("pieces"),
			str(t.pieceHashes),
			str("piece length"),
			text.encode(`i${t.pieceLength}e`),
			str("name"),
			str(t.name),
			str("length"),
			text.encode(`i${t.totalLength}e`),
			text.encode("e"),
		]);
		const file = cat([text.encode("d"), str("info"), info, str("announce"), str("udp://t.example:1"), text.encode("e")]);
		const parsed = await parseTorrentFile(file);
		expect(parsed.infoBytes).toEqual(info);
		const sha1 = createHash("sha1").update(info).digest("hex");
		expect(parsed.meta.infoHash).toBe(sha1);
		expect(sha1).not.toBe(t.infoHashHex);
		expect(parsed.trackers).toEqual(["udp://t.example:1"]);
	});

	it("reads a file whose long name is cut inside an emoji: no lone surrogate, the magnet builds (review fix)", async () => {
		const name = `${"a".repeat(254)}\u{1F600}.mkv`;
		const t = makeTorrent({ ...SMALL, seed: 11, name });
		const parsed = await parseTorrentFile(torrentFile(t));
		expect(parsed.meta.name).toBe("a".repeat(254));
		expect(/[\uD800-\uDFFF]/.test(parsed.meta.name)).toBe(false);
		const magnet = torrentMagnet(parsed);
		expect(parseMagnet(magnet).infoHashHex).toBe(parsed.meta.infoHash);
		// A Magnet from elsewhere with a lone surrogate in its name does not throw either.
		expect(() => magnetUri({ ...magnetOf(parsed), name: "x\uD83D" })).not.toThrow();
	});

	it("refuses what is not a .torrent file", async () => {
		const t = makeTorrent({ ...SMALL, seed: 7 });
		const refuse = (bytes: Uint8Array, opts = {}) => expect(parseTorrentFile(bytes, opts)).rejects.toBeInstanceOf(TorrentFileError);
		await refuse(new Uint8Array(0));
		await refuse(text.encode("hello"));
		await refuse(text.encode("li1ei2ee"));
		await refuse(cat([text.encode("d"), str("announce"), str("udp://t.example:1"), text.encode("e")]));
		await refuse(cat([text.encode("d"), str("info"), str("not a dict"), text.encode("e")]));
		// Trailing bytes, a truncated file.
		await refuse(cat([torrentFile(t), text.encode("x")]));
		await refuse(torrentFile(t).subarray(0, 100));
		// Over the size cap: refused before any parsing.
		await refuse(torrentFile(t), { maxSize: 100 });
		await refuse(new Uint8Array(MAX_TORRENT_FILE_SIZE + 1));
		// An info dict without piece hashes, or one that doesn't parse.
		await refuse(cat([text.encode("d"), str("info"), text.encode("d4:name1:ae"), text.encode("e")]));
		await refuse(cat([text.encode("d"), str("info"), text.encode("d4:name1:a12:piece lengthi0e6:pieces20:aaaaaaaaaaaaaaaaaaaae"), text.encode("e")]));
	});

	it("ignores trackers and web seeds of the wrong shape (not fatal), and bounds them", async () => {
		const t = makeTorrent({ ...SMALL, seed: 8 });
		const odd = await parseTorrentFile(
			torrentFile(t, {
				extra: {
					announce: 42,
					"announce-list": ["udp://flat.example:1", [["nested"]], 7, ["udp://ok.example:1", 3, ""], ["x".repeat(2000)]],
					"url-list": 12,
				},
			}),
		);
		expect(odd.trackers).toEqual(["udp://ok.example:1"]);
		expect(odd.webSeeds).toEqual([]);
		const many = await parseTorrentFile(
			torrentFile(t, {
				announceList: Array.from({ length: 80 }, (_, i) => [`udp://t${i}.example:1`]),
				urlList: Array.from({ length: 40 }, (_, i) => `https://w${i}.example/`),
			}),
		);
		expect(many.trackers).toHaveLength(50);
		expect(many.webSeeds).toHaveLength(16);
		// Invalid UTF-8 in a tracker: skipped.
		const bad = await parseTorrentFile(torrentFile(t, { extra: { announce: new Uint8Array([0x75, 0xff, 0xfe]) } }));
		expect(bad.trackers).toEqual([]);
		// magnetOf filters trackers and web seeds as a magnet's tr= and ws= are.
		const filtered = magnetOf(await parseTorrentFile(torrentFile(t, { announceList: [["javascript:alert(1)", "udp://good.example:1"]], urlList: ["ftp://x.example/", "https://ok.example/"] })));
		expect(filtered.trackers).toEqual(["udp://good.example:1"]);
		expect(filtered.webSeeds).toEqual(["https://ok.example/"]);
	});

	it("keeps its magnet within the magnet size cap (web seeds first, then trackers that fit)", async () => {
		const t = makeTorrent({ ...SMALL, seed: 10 });
		const long = (i: number) => `udp://t${i}.example:1/${"x".repeat(900)}`;
		const parsed = await parseTorrentFile(torrentFile(t, { announceList: [Array.from({ length: 20 }, (_, i) => long(i))], urlList: "https://w.example/" }));
		expect(parsed.trackers).toHaveLength(20);
		const link = torrentMagnet(parsed);
		expect(link.length).toBeLessThanOrEqual(8 * 1024);
		const m = parseMagnet(link);
		expect(m.webSeeds).toEqual(["https://w.example/"]);
		expect(m.trackers.length).toBeGreaterThan(0);
		expect(m.trackers.length).toBeLessThan(20);
	});

	it("keeps the info dict's own url-list beside the top-level one", async () => {
		const t: FakeTorrent = makeTorrent({ ...SMALL, seed: 9, urlList: "https://inside.example/" });
		const parsed = await parseTorrentFile(torrentFile(t, { urlList: "https://outside.example/" }));
		expect(parsed.meta.urlList).toEqual(["https://inside.example/"]);
		expect(parsed.webSeeds).toEqual(["https://outside.example/"]);
	});
});

describe("dictValueSpan", () => {
	it("finds the exact bytes of a top-level value", () => {
		const data = text.encode("d1:ai1e4:infod1:xli1ei2eee1:z0:e");
		const span = dictValueSpan(data, "info")!;
		expect(new TextDecoder().decode(data.subarray(span.start, span.end))).toBe("d1:xli1ei2eee");
		expect(dictValueSpan(data, "nope")).toBeUndefined();
		expect(() => dictValueSpan(text.encode("li1ee"), "info")).toThrow();
	});
});
