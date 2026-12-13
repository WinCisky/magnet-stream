// What the browser e2e sessions look at in the site's OPFS piece store
// (docs/storage.md), from a page of the site: a torrent's files, verified
// pieces and record; a leftover as a killed tab leaves it; and the start
// sweep of ephemeral torrents (OQ-13 revised), which the site reports on
// the root element (`data-sweep="deleted kept"`) once it is over.

import type { Page } from "playwright-core";

/** A torrent in the pieces directory: its file names, verified pieces, and whether its record says ephemeral. */
export function pieceStore(page: Page, infoHash: string): Promise<{ names: string[]; pieces: number[]; ephemeral: boolean }> {
	return page.evaluate(async (ih) => {
		// Browser-side code: the DOM types aren't loaded here.
		type Dir = {
			getDirectoryHandle(name: string): Promise<Dir>;
			getFileHandle(name: string): Promise<{ getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string> }> }>;
			keys(): AsyncIterable<string>;
		};
		const storage = (globalThis as unknown as { navigator: { storage: { getDirectory(): Promise<Dir> } } }).navigator.storage;
		const names: string[] = [];
		const pieces: number[] = [];
		let ephemeral = false;
		try {
			const dir = await (await storage.getDirectory()).getDirectoryHandle("pieces");
			for await (const name of dir.keys()) names.push(name);
			if (names.includes(`${ih}.map`)) {
				const map = new Uint8Array(await (await (await dir.getFileHandle(`${ih}.map`)).getFile()).arrayBuffer());
				map.forEach((byte, i) => {
					for (let b = 0; b < 8; b++) if (byte & (0x80 >> b)) pieces.push(i * 8 + b);
				});
			}
			if (names.includes(`${ih}.json`)) ephemeral = (JSON.parse(await (await (await dir.getFileHandle(`${ih}.json`)).getFile()).text()) as { ephemeral?: unknown }).ephemeral === true;
		} catch {
			// No pieces directory.
		}
		return { names: names.filter((n) => n.startsWith(ih)).sort(), pieces, ephemeral };
	}, infoHash);
}

/** What a tab killed with an ephemeral video open leaves in OPFS: one piece, its map and its record. */
export function plantLeftover(page: Page, infoHash: string): Promise<void> {
	return page.evaluate(async (ih) => {
		type Writable = { write(data: Uint8Array | string): Promise<void>; close(): Promise<void> };
		type Dir = {
			getDirectoryHandle(name: string, options: { create: boolean }): Promise<Dir>;
			getFileHandle(name: string, options: { create: boolean }): Promise<{ createWritable(): Promise<Writable> }>;
		};
		const storage = (globalThis as unknown as { navigator: { storage: { getDirectory(): Promise<Dir> } } }).navigator.storage;
		const dir = await (await storage.getDirectory()).getDirectoryHandle("pieces", { create: true });
		const write = async (name: string, data: Uint8Array | string) => {
			const out = await (await dir.getFileHandle(name, { create: true })).createWritable();
			await out.write(data);
			await out.close();
		};
		const record = {
			v: 1,
			name: "left",
			magnet: `magnet:?xt=urn:btih:${ih}`,
			pieceLength: 65536,
			totalLength: 65536,
			files: [{ index: 0, path: "left.mkv", offset: 0, size: 65536, openedAt: 1 }],
			ephemeral: true,
		};
		await write(`${ih}.json`, JSON.stringify(record));
		await write(`${ih}.data`, new Uint8Array(65536));
		await write(`${ih}.map`, Uint8Array.of(0x80));
	}, infoHash);
}

/** Wait for the page's start sweep to be over: the ephemeral torrents it deleted, and those it left (held, in use). */
export async function sweepResult(page: Page, timeoutMs = 15_000): Promise<{ deleted: number; kept: number }> {
	const root = page.locator("html[data-sweep]");
	await root.waitFor({ state: "attached", timeout: timeoutMs });
	const value = (await root.getAttribute("data-sweep")) ?? "";
	const m = /^(\d+) (\d+)$/.exec(value);
	if (!m) throw new Error(`the start sweep didn't run: data-sweep="${value}"`);
	return { deleted: Number(m[1]), kept: Number(m[2]) };
}

/**
 * A saved (not ephemeral) one-file torrent as the library keeps it, with only
 * the pieces in `have` stored: a partial video in the Saved list without a
 * download. `pieces` pieces of `pieceLength` bytes.
 */
export function plantSaved(
	page: Page,
	infoHash: string,
	opts: { name: string; pieceLength: number; pieces: number; have: number[] },
): Promise<void> {
	return page.evaluate(
		async ({ ih, name, pieceLength, pieces, have }) => {
			type Writable = { write(data: Uint8Array | string): Promise<void>; close(): Promise<void> };
			type Dir = {
				getDirectoryHandle(name: string, options: { create: boolean }): Promise<Dir>;
				getFileHandle(name: string, options: { create: boolean }): Promise<{ createWritable(): Promise<Writable> }>;
			};
			const storage = (globalThis as unknown as { navigator: { storage: { getDirectory(): Promise<Dir> } } }).navigator.storage;
			const dir = await (await storage.getDirectory()).getDirectoryHandle("pieces", { create: true });
			const write = async (file: string, data: Uint8Array | string) => {
				const out = await (await dir.getFileHandle(file, { create: true })).createWritable();
				await out.write(data);
				await out.close();
			};
			const size = pieceLength * pieces;
			const record = {
				v: 1,
				name,
				magnet: `magnet:?xt=urn:btih:${ih}&dn=${encodeURIComponent(name)}`,
				pieceLength,
				totalLength: size,
				files: [{ index: 0, path: name, offset: 0, size, openedAt: 1 }],
			};
			const map = new Uint8Array(Math.ceil(pieces / 8));
			for (const i of have) map[i >> 3] |= 0x80 >> (i & 7);
			await write(`${ih}.json`, JSON.stringify(record));
			await write(`${ih}.data`, new Uint8Array(size));
			await write(`${ih}.map`, map);
		},
		{ ih: infoHash, ...opts },
	);
}
