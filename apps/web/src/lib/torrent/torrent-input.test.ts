import { describe, expect, it } from "vitest";
import { parseMagnet } from "@magnet-stream/engine";
import { MAX_TORRENT_BYTES } from "./session-protocol";
import { TorrentInputError, readTorrentFile } from "./torrent-input";
import { encode, sha1, toHex } from "./test-helpers";

const asFile = (bytes: Uint8Array, size = bytes.length) => ({
	size,
	arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer,
});

describe("readTorrentFile", () => {
	it("reads a .torrent into its magnet (hash, name, ws= of the top-level url-list, trackers) and its bytes", async () => {
		const info = encode({ name: "film.mp4", "piece length": 32_768, pieces: new Uint8Array(20).fill(1), length: 1000 });
		const raw = new Uint8Array([...encode({ announce: "udp://t.example:1337" }).slice(0, -1), ...new TextEncoder().encode("4:info"), ...info, ...encode({ "url-list": ["https://cdn.example.org/film.mp4"] }).slice(1)]);
		const read = await readTorrentFile(asFile(raw));
		const m = parseMagnet(read.magnet);
		expect(m.infoHashHex).toBe(toHex(await sha1(info)));
		expect(m.name).toBe("film.mp4");
		expect(m.trackers).toEqual(["udp://t.example:1337"]);
		expect(m.webSeeds).toEqual(["https://cdn.example.org/film.mp4"]);
		expect(new Uint8Array(read.bytes)).toEqual(raw);
	});

	it("refuses empty, oversized (before reading) and invalid files", async () => {
		await expect(readTorrentFile(asFile(new Uint8Array(0)))).rejects.toBeInstanceOf(TorrentInputError);
		let read = false;
		const huge = { size: MAX_TORRENT_BYTES + 1, arrayBuffer: async () => ((read = true), new ArrayBuffer(1)) };
		await expect(readTorrentFile(huge)).rejects.toBeInstanceOf(TorrentInputError);
		expect(read).toBe(false);
		await expect(readTorrentFile(asFile(new TextEncoder().encode("not a torrent")))).rejects.toBeInstanceOf(TorrentInputError);
		await expect(readTorrentFile(asFile(encode({ announce: "udp://t.example:1" })))).rejects.toBeInstanceOf(TorrentInputError);
	});

	it("takes bytes as well as a file, with the same checks", async () => {
		const info = encode({ name: "film.mp4", "piece length": 32_768, pieces: new Uint8Array(20).fill(1), length: 1000 });
		const raw = new Uint8Array([...new TextEncoder().encode("d4:info"), ...info, 0x65]);
		const fromBytes = await readTorrentFile(raw.slice().buffer);
		expect(fromBytes.magnet).toBe((await readTorrentFile(asFile(raw))).magnet);
		expect(new Uint8Array(fromBytes.bytes)).toEqual(raw);
		for (const bytes of [new ArrayBuffer(0), new ArrayBuffer(MAX_TORRENT_BYTES + 1), new TextEncoder().encode("<html>").buffer]) await expect(readTorrentFile(bytes)).rejects.toBeInstanceOf(TorrentInputError);
	});
});
