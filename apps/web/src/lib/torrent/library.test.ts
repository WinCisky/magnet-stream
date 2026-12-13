import { describe, expect, it } from "vitest";
import { FakeFs } from "./fake-opfs";
import {
	LEGACY_PREFIX,
	LOCK_PREFIX,
	deleteAllSaved,
	deleteSavedFile,
	deleteSavedTorrent,
	discardEphemeral,
	exclusivePieces,
	fileProgress,
	listSaved,
	migrateLegacy,
	parseRecord,
	readSaved,
	recordLockName,
	rememberFile,
	rememberOpened,
	savedProgress,
	storedPieces,
	sweepEphemeral,
	torrentLockName,
	webRecordLock,
	webTorrentLocks,
	type RecordLock,
	type TorrentLocks,
} from "./library-core";
import { PieceFile } from "./piece-file";

/** Just enough of Cache Storage for the library. */
class FakeCache {
	readonly entries = new Map<string, Response>();

	async match(url: string): Promise<Response | undefined> {
		return this.entries.get(url)?.clone();
	}

	async put(url: string, res: Response): Promise<void> {
		this.entries.set(url, res);
	}

	async delete(url: string): Promise<boolean> {
		return this.entries.delete(url);
	}

	async keys(): Promise<Request[]> {
		return [...this.entries.keys()].map((url) => new Request(url));
	}
}

class FakeCacheStorage {
	readonly caches = new Map<string, FakeCache>();

	async open(name: string): Promise<FakeCache> {
		let cache = this.caches.get(name);
		if (!cache) this.caches.set(name, (cache = new FakeCache()));
		return cache;
	}

	async has(name: string): Promise<boolean> {
		return this.caches.has(name);
	}

	async delete(name: string): Promise<boolean> {
		return this.caches.delete(name);
	}

	async keys(): Promise<string[]> {
		return [...this.caches.keys()];
	}
}

const HASH = "a".repeat(40);
const OTHER = "b".repeat(40);
const PL = 100;
const TORRENT = { name: "Show", magnet: `magnet:?xt=urn:btih:${HASH}`, pieceLength: PL, totalLength: 1000 };
// Two episodes sharing piece 2 (bytes 200–299).
const E1 = { index: 4, path: "Show/E1.mkv", offset: 50, size: 200 }; // pieces 0–2
const E2 = { index: 7, path: "Show/E2.mkv", offset: 250, size: 300 }; // pieces 2–5

const bytesOf = (p: number) => new Uint8Array(PL).fill(p + 1);

/** Store pieces the way the engine worker does. */
async function store(fs: FakeFs, infoHash: string, pieces: number[], pieceCount = 10) {
	const dir = await fs.root.getDirectoryHandle("pieces", { create: true });
	const data = await (await dir.getFileHandle(`${infoHash}.data`, { create: true })).createSyncAccessHandle();
	const map = await (await dir.getFileHandle(`${infoHash}.map`, { create: true })).createSyncAccessHandle();
	const file = new PieceFile(data, map, { pieceLength: PL, pieceCount, pieceSize: () => PL });
	for (const p of pieces) file.write(p, bytesOf(p));
	return file;
}

async function pieces(fs: FakeFs, infoHash: string) {
	return [...(await storedPieces(fs.root, infoHash))].sort((a, b) => a - b);
}

async function files(fs: FakeFs): Promise<string[]> {
	const dir = await fs.root.getDirectoryHandle("pieces", { create: true });
	const out: string[] = [];
	for await (const name of dir.keys()) out.push(name);
	return out.sort();
}

describe("fileProgress", () => {
	it("counts only the file's bytes of each stored piece", () => {
		expect(fileProgress(E1, 100, new Set([0, 2]))).toEqual({ savedBytes: 50 + 50, size: 200, complete: false });
		expect(fileProgress(E1, 100, new Set([0, 1, 2]))).toEqual({ savedBytes: 200, size: 200, complete: true });
	});
});

describe("exclusivePieces", () => {
	it("leaves out pieces a neighbouring file shares", () => {
		expect(exclusivePieces(E1, [E2], 100)).toEqual([0, 1]);
		expect(exclusivePieces(E2, [E1], 100)).toEqual([3, 4, 5]);
		expect(exclusivePieces(E2, [], 100)).toEqual([2, 3, 4, 5]);
	});
});

describe("saved library", () => {
	it("lists opened files with what's saved, newest first, tagging partial ones", async () => {
		const fs = new FakeFs();
		await rememberFile(fs.root, HASH, TORRENT, E1, { now: 1 });
		await rememberFile(fs.root, HASH, TORRENT, E2, { now: 2 });
		(await store(fs, HASH, [0, 1, 2, 3])).close();

		const { files: list, unnamed } = await listSaved(fs.root);
		expect(unnamed).toEqual([]);
		expect(list.map((f) => [f.path, f.complete, f.savedBytes])).toEqual([
			["Show/E2.mkv", false, 50 + 100],
			["Show/E1.mkv", true, 200],
		]);
		expect(list[0]).toMatchObject({ infoHash: HASH, torrentName: "Show", magnet: TORRENT.magnet, index: 7 });

		const progress = await savedProgress(fs.root, HASH);
		expect(progress.get(4)?.complete).toBe(true);
		expect(progress.get(7)?.complete).toBe(false);
	});

	it("reads the map while the engine worker holds the files open (a partly recovered video stays listed)", async () => {
		const fs = new FakeFs();
		await rememberFile(fs.root, HASH, TORRENT, E1);
		const open = await store(fs, HASH, [1]);
		expect((await listSaved(fs.root)).files.map((f) => [f.index, f.complete, f.savedBytes])).toEqual([[4, false, 100]]);
		open.write(0, bytesOf(0));
		expect(await pieces(fs, HASH)).toEqual([0, 1]);
		expect(await readSaved(fs.root, HASH, 0, 200, PL)).toEqual(new Uint8Array([...bytesOf(0), ...bytesOf(1)]));
		await expect(readSaved(fs.root, HASH, 100, 300, PL)).rejects.toThrow(/Piece 2 is missing/);
		open.close();
	});

	it("reopening a file moves it to the top and doesn't duplicate it", async () => {
		const fs = new FakeFs();
		await rememberFile(fs.root, HASH, TORRENT, E1, { now: 1 });
		await rememberFile(fs.root, HASH, TORRENT, E2, { now: 2 });
		await rememberFile(fs.root, HASH, TORRENT, E1, { now: 3 });
		(await store(fs, HASH, [1, 3])).close();
		expect((await listSaved(fs.root)).files.map((f) => f.index)).toEqual([4, 7]);
	});

	it("leaves out files with nothing saved yet", async () => {
		const fs = new FakeFs();
		await rememberFile(fs.root, HASH, TORRENT, E1);
		expect((await listSaved(fs.root)).files).toEqual([]);
	});

	it("lists pieces without a record as unnamed, and deletes them", async () => {
		const fs = new FakeFs();
		(await store(fs, OTHER, [5, 6, 7])).close();
		expect((await listSaved(fs.root)).unnamed).toEqual([{ infoHash: OTHER, pieces: 3 }]);
		await deleteSavedTorrent(fs.root, OTHER);
		expect(await files(fs)).toEqual([]);
	});

	it("deleting a file keeps the pieces a saved neighbour needs, then removes the files with the last one", async () => {
		const fs = new FakeFs();
		await rememberFile(fs.root, HASH, TORRENT, E1);
		await rememberFile(fs.root, HASH, TORRENT, E2);
		(await store(fs, HASH, [0, 1, 2, 3, 4, 5])).close();

		// Not the last one: the torrent stays (and so does its session memory).
		expect(await deleteSavedFile(fs.root, HASH, 4)).toBe(false);
		expect(await pieces(fs, HASH)).toEqual([2, 3, 4, 5]);
		expect((await listSaved(fs.root)).files.map((f) => [f.index, f.complete])).toEqual([[7, true]]);
		expect(await readSaved(fs.root, HASH, 200, 600, PL)).toHaveLength(400);

		// The last one: the whole torrent goes (its session memory with it).
		expect(await deleteSavedFile(fs.root, HASH, 7)).toBe(true);
		expect(await files(fs)).toEqual([]);
	});

	it("gives back the space of trailing pieces when a later episode is deleted", async () => {
		const fs = new FakeFs();
		await rememberFile(fs.root, HASH, TORRENT, E1);
		await rememberFile(fs.root, HASH, TORRENT, E2);
		(await store(fs, HASH, [0, 1, 2, 3, 4, 5])).close();
		const data = async () => (await (await (await fs.root.getDirectoryHandle("pieces")).getFileHandle(`${HASH}.data`)).getFile()).size;
		expect(await data()).toBe(6 * PL);
		await deleteSavedFile(fs.root, HASH, 7);
		expect(await pieces(fs, HASH)).toEqual([0, 1, 2]);
		expect(await data()).toBe(3 * PL);
	});

	it("deleting the only file with anything saved removes the torrent's files", async () => {
		const fs = new FakeFs();
		await rememberFile(fs.root, HASH, TORRENT, E1);
		await rememberFile(fs.root, HASH, TORRENT, E2);
		(await store(fs, HASH, [3, 4])).close();
		await deleteSavedFile(fs.root, HASH, 7);
		expect(await files(fs)).toEqual([]);
	});

	it("removes the map first, so no map is ever left over a data file deleted", async () => {
		const fs = new FakeFs();
		await rememberFile(fs.root, HASH, TORRENT, E1);
		(await store(fs, HASH, [0, 1, 2])).close();
		const dir = (await fs.root.getDirectoryHandle("pieces")) as unknown as { removeEntry(name: string): Promise<void> };
		const remove = dir.removeEntry.bind(dir);
		const order: string[] = [];
		dir.removeEntry = async (name) => {
			order.push(name.slice(41));
			await remove(name);
		};
		await deleteSavedTorrent(fs.root, HASH);
		expect(order).toEqual(["map", "data", "json"]);
		expect(await files(fs)).toEqual([]);
	});

	it("a delete stopped at the data file leaves no map: the pieces read as missing, and are written again", async () => {
		const fs = new FakeFs();
		await rememberFile(fs.root, HASH, TORRENT, E1);
		(await store(fs, HASH, [0, 1, 2])).close();
		const dir = await fs.root.getDirectoryHandle("pieces");
		// Something holds the data file only (the map is never held without it by the engine worker).
		const data = await (await dir.getFileHandle(`${HASH}.data`)).createSyncAccessHandle();
		await expect(deleteSavedTorrent(fs.root, HASH)).rejects.toMatchObject({ code: "busy" });
		expect(await files(fs)).toEqual([`${HASH}.data`, `${HASH}.json`]);
		expect(await pieces(fs, HASH)).toEqual([]);
		data.close();
		// The store opened again (an empty map): nothing reads as verified, a piece is written for real.
		const reopened = await store(fs, HASH, []);
		expect(reopened.size).toBe(0);
		reopened.write(1, bytesOf(1));
		expect(reopened.readPiece(1)).toEqual(bytesOf(1));
		reopened.close();
	});

	it("refuses to delete files in use, and changes nothing", async () => {
		const fs = new FakeFs();
		await rememberFile(fs.root, HASH, TORRENT, E1);
		await rememberFile(fs.root, HASH, TORRENT, E2);
		const open = await store(fs, HASH, [0, 1, 2, 3, 4, 5]);
		await expect(deleteSavedFile(fs.root, HASH, 4)).rejects.toMatchObject({ code: "busy" });
		await expect(deleteSavedTorrent(fs.root, HASH)).rejects.toMatchObject({ code: "busy" });
		expect((await listSaved(fs.root)).files).toHaveLength(2);
		open.close();
		await deleteSavedFile(fs.root, HASH, 4);
		expect((await listSaved(fs.root)).files).toHaveLength(1);
	});

	it("deletes everything it saved (and the old caches), and nothing else on the origin", async () => {
		const fs = new FakeFs();
		const legacy = new FakeCacheStorage();
		await rememberFile(fs.root, HASH, TORRENT, E1);
		(await store(fs, HASH, [0])).close();
		(await store(fs, OTHER, [1])).close();
		await fs.root.getFileHandle("some-other-app", { create: true });
		await legacy.open(LEGACY_PREFIX + HASH);
		await legacy.open("some-other-app");
		await deleteAllSaved(fs.root, legacy as unknown as CacheStorage);
		expect(await files(fs)).toEqual([]);
		expect([...fs.root.entries.keys()].sort()).toEqual(["pieces", "some-other-app"]);
		expect(await legacy.keys()).toEqual(["some-other-app"]);
	});
});

/** Web Locks as the library sees them: a torrent is held while a tab has one of its videos open. */
class FakeLocks implements TorrentLocks {
	/** Info-hashes some tab holds (shared). */
	readonly open = new Set<string>();
	private readonly exclusive = new Set<string>();

	async ifFree(infoHash: string, fn: () => Promise<void>): Promise<boolean> {
		if (this.open.has(infoHash) || this.exclusive.has(infoHash)) return false;
		this.exclusive.add(infoHash);
		try {
			await fn();
		} finally {
			this.exclusive.delete(infoHash);
		}
		return true;
	}
}

async function recordOf(fs: FakeFs, infoHash: string) {
	const dir = await fs.root.getDirectoryHandle("pieces");
	return parseRecord(new Uint8Array(await (await (await dir.getFileHandle(`${infoHash}.json`)).getFile()).arrayBuffer()));
}

const THIRD = "c".repeat(40);
const FOURTH = "d".repeat(40);
const T = (infoHash: string) => ({ ...TORRENT, magnet: `magnet:?xt=urn:btih:${infoHash}` });

describe("ephemeral torrents (OQ-13 revised)", () => {
	it("an ephemeral open is recorded as such, isn't listed and shows no saved progress, while its pieces stay readable", async () => {
		const fs = new FakeFs();
		expect(await rememberFile(fs.root, HASH, TORRENT, E1, { ephemeral: true })).toEqual({ ephemeral: true });
		const open = await store(fs, HASH, [0, 1, 2]);
		expect((await recordOf(fs, HASH))?.ephemeral).toBe(true);
		expect(await listSaved(fs.root)).toEqual({ files: [], unnamed: [] });
		expect((await savedProgress(fs.root, HASH)).size).toBe(0);
		// What the engine lists at open (another file of the torrent reuses them).
		expect(await pieces(fs, HASH)).toEqual([0, 1, 2]);
		expect(await readSaved(fs.root, HASH, 0, 100, PL)).toEqual(bytesOf(0));
		// Another file of it opened with the option off: still ephemeral.
		expect(await rememberFile(fs.root, HASH, TORRENT, E2, { ephemeral: true })).toEqual({ ephemeral: true });
		expect((await recordOf(fs, HASH))?.files.map((f) => f.index)).toEqual([4, 7]);
		open.close();
	});

	it("the option decides at open time: a saved torrent stays saved, an ephemeral one opened with it on becomes saved", async () => {
		const fs = new FakeFs();
		// Saved, then opened with the option off.
		await rememberFile(fs.root, HASH, TORRENT, E1, { now: 1 });
		(await store(fs, HASH, [0, 1, 2])).close();
		expect(await rememberFile(fs.root, HASH, TORRENT, E2, { ephemeral: true, now: 2 })).toEqual({ ephemeral: false });
		expect((await listSaved(fs.root)).files.map((f) => f.index)).toEqual([7, 4]);
		// Pieces saved before files were recorded (an unnamed torrent): saved.
		(await store(fs, OTHER, [5])).close();
		expect(await rememberFile(fs.root, OTHER, T(OTHER), E2, { ephemeral: true })).toEqual({ ephemeral: false });
		expect((await recordOf(fs, OTHER))?.ephemeral).toBeUndefined();
		// Ephemeral, then opened with the option on: saved from then on.
		await rememberFile(fs.root, THIRD, T(THIRD), E1, { ephemeral: true });
		(await store(fs, THIRD, [1])).close();
		expect(await rememberFile(fs.root, THIRD, T(THIRD), E1)).toEqual({ ephemeral: false });
		expect((await listSaved(fs.root)).files.some((f) => f.infoHash === THIRD)).toBe(true);
		// ...and a later open with the option off doesn't make it ephemeral again.
		expect(await rememberFile(fs.root, THIRD, T(THIRD), E2, { ephemeral: true })).toEqual({ ephemeral: false });
	});

	it("reads a record as ephemeral only from `ephemeral: true`", () => {
		const record = (extra: object) => new TextEncoder().encode(JSON.stringify({ v: 1, name: "x", magnet: "m", pieceLength: 1, files: [], ...extra }));
		expect(parseRecord(record({ ephemeral: true }))?.ephemeral).toBe(true);
		for (const value of ["true", 1, false, null, {}]) expect(parseRecord(record({ ephemeral: value }))?.ephemeral).toBeUndefined();
	});

	it("discards an ephemeral torrent only once no tab holds it", async () => {
		const fs = new FakeFs();
		const locks = new FakeLocks();
		await rememberFile(fs.root, HASH, TORRENT, E1, { ephemeral: true });
		(await store(fs, HASH, [0, 1])).close();
		locks.open.add(HASH);
		expect(await discardEphemeral(fs.root, HASH, { locks, heldIsFinal: true })).toBe("held");
		expect(await files(fs)).toHaveLength(3);
		locks.open.delete(HASH);
		expect(await discardEphemeral(fs.root, HASH, { locks })).toBe("deleted");
		expect(await files(fs)).toEqual([]);
		expect(await discardEphemeral(fs.root, HASH, { locks })).toBe("absent");
	});

	it("never discards a saved torrent: saved record, unnamed pieces, saved in the session memory, or no Web Locks", async () => {
		const fs = new FakeFs();
		const locks = new FakeLocks();
		await rememberFile(fs.root, HASH, TORRENT, E1);
		(await store(fs, HASH, [0])).close();
		expect(await discardEphemeral(fs.root, HASH, { locks })).toBe("saved");
		(await store(fs, OTHER, [3])).close();
		expect(await discardEphemeral(fs.root, OTHER, { locks })).toBe("saved");
		// The memory calls it saved (two tabs opened it at once, one with the option on): kept, and the record corrected.
		await rememberFile(fs.root, THIRD, T(THIRD), E1, { ephemeral: true });
		(await store(fs, THIRD, [1])).close();
		expect(await discardEphemeral(fs.root, THIRD, { locks, isSaved: async (ih) => ih === THIRD })).toBe("saved");
		expect((await recordOf(fs, THIRD))?.ephemeral).toBeUndefined();
		expect((await listSaved(fs.root)).files.some((f) => f.infoHash === THIRD)).toBe(true);
		// Without Web Locks a video open in another tab can't be told from a leftover.
		await rememberFile(fs.root, FOURTH, T(FOURTH), E1, { ephemeral: true });
		(await store(fs, FOURTH, [1])).close();
		expect(await discardEphemeral(fs.root, FOURTH, { retries: [1, 1] })).toBe("held");
		expect(await sweepEphemeral(fs.root, {})).toEqual({ deleted: 0, kept: 1 });
		expect((await files(fs)).filter((n) => n.startsWith(FOURTH))).toHaveLength(3);
		expect((await files(fs)).filter((n) => !n.startsWith(FOURTH))).toHaveLength(8);
	});

	it("a delete refused because the engine worker has the files open changes nothing and is tried again", async () => {
		const fs = new FakeFs();
		const locks = new FakeLocks();
		await rememberFile(fs.root, HASH, TORRENT, E1, { ephemeral: true });
		const open = await store(fs, HASH, [0, 1, 2]);
		const waits: number[] = [];
		// Still in use after every wait: busy, and nothing is gone.
		expect(await discardEphemeral(fs.root, HASH, { locks, retries: [10, 20], sleep: async (ms) => void waits.push(ms) })).toBe("busy");
		expect(waits).toEqual([10, 20]);
		expect(await files(fs)).toHaveLength(3);
		expect(await pieces(fs, HASH)).toEqual([0, 1, 2]);
		expect((await recordOf(fs, HASH))?.ephemeral).toBe(true);
		// The worker lets go of them during the first wait: deleted on the next try.
		expect(await discardEphemeral(fs.root, HASH, { locks, retries: [10, 20], sleep: async () => open.close() })).toBe("deleted");
		expect(await files(fs)).toEqual([]);
	});

	it("tries again while the closing page's own lock is still held (it is leaving), unless held is final", async () => {
		const fs = new FakeFs();
		const locks = new FakeLocks();
		await rememberFile(fs.root, HASH, TORRENT, E1, { ephemeral: true });
		(await store(fs, HASH, [0])).close();
		locks.open.add(HASH);
		let slept = 0;
		const sleep = async () => {
			slept++;
			locks.open.delete(HASH);
		};
		expect(await discardEphemeral(fs.root, HASH, { locks, retries: [5], heldIsFinal: true, sleep })).toBe("held");
		expect(slept).toBe(0);
		expect(await discardEphemeral(fs.root, HASH, { locks, retries: [5], sleep })).toBe("deleted");
		expect(slept).toBe(1);
	});

	it("the start sweep removes what no tab holds, and spares a torrent open in another tab and saved ones", async () => {
		const fs = new FakeFs();
		const locks = new FakeLocks();
		// Open in another tab.
		await rememberFile(fs.root, HASH, TORRENT, E1, { ephemeral: true });
		(await store(fs, HASH, [0, 1])).close();
		locks.open.add(HASH);
		// Left by a killed tab.
		await rememberFile(fs.root, OTHER, T(OTHER), E2, { ephemeral: true });
		(await store(fs, OTHER, [3, 4])).close();
		// Saved, and saved before records.
		await rememberFile(fs.root, THIRD, T(THIRD), E1);
		(await store(fs, THIRD, [0])).close();
		(await store(fs, FOURTH, [9])).close();
		expect(await sweepEphemeral(fs.root, { locks })).toEqual({ deleted: 1, kept: 1 });
		const left = await files(fs);
		expect(left.filter((n) => n.startsWith(OTHER))).toEqual([]);
		expect(left.filter((n) => n.startsWith(HASH))).toHaveLength(3);
		expect(left.filter((n) => n.startsWith(THIRD))).toHaveLength(3);
		expect(left.filter((n) => n.startsWith(FOURTH))).toHaveLength(2);
		// The other tab closed its video and its own delete didn't happen: the next start takes it.
		locks.open.delete(HASH);
		expect(await sweepEphemeral(fs.root, { locks })).toEqual({ deleted: 1, kept: 0 });
		expect((await files(fs)).filter((n) => n.startsWith(HASH))).toEqual([]);
	});

	it("\"Delete all\" leaves ephemeral torrents to their videos and the sweep", async () => {
		const fs = new FakeFs();
		await rememberFile(fs.root, HASH, TORRENT, E1);
		(await store(fs, HASH, [0])).close();
		await rememberFile(fs.root, OTHER, T(OTHER), E1, { ephemeral: true });
		(await store(fs, OTHER, [0])).close();
		await deleteAllSaved(fs.root);
		expect(await files(fs)).toEqual([`${OTHER}.data`, `${OTHER}.json`, `${OTHER}.map`]);
	});

	it("memory that can't be read counts as saved: nothing is deleted, nothing is hidden", async () => {
		const fs = new FakeFs();
		const locks = new FakeLocks();
		await rememberFile(fs.root, HASH, TORRENT, E1, { ephemeral: true });
		(await store(fs, HASH, [0, 1])).close();
		const unreadable = async (): Promise<boolean> => {
			throw new Error("IndexedDB refused");
		};
		expect(await discardEphemeral(fs.root, HASH, { locks, isSaved: unreadable, retries: [1] })).toBe("saved");
		expect(await sweepEphemeral(fs.root, { locks, isSaved: unreadable })).toEqual({ deleted: 0, kept: 1 });
		expect(await files(fs)).toHaveLength(3);
		// Not corrected either (nothing says saved): a later start, with the memory readable, deletes it.
		expect((await recordOf(fs, HASH))?.ephemeral).toBe(true);
		expect(await sweepEphemeral(fs.root, { locks, isSaved: async () => false })).toEqual({ deleted: 1, kept: 0 });
		// Opened with the option off while the memory can't be read: kept as saved, listed.
		const memory = { isSaved: unreadable, markSaved: async () => {} };
		expect(await rememberOpened(fs.root, OTHER, T(OTHER), E1, { ephemeral: true, memory })).toEqual({ ephemeral: false });
		expect((await recordOf(fs, OTHER))?.ephemeral).toBeUndefined();
	});

	it("two tabs opening the torrent at once: the record lock keeps both files and the saved state", async () => {
		const fs = new FakeFs();
		let saved = false;
		const memory = { isSaved: async () => saved, markSaved: async () => void (saved = true) };
		const held: string[] = [];
		let tail: Promise<unknown> = Promise.resolve();
		const recordLock: RecordLock = (infoHash, fn) => {
			held.push(infoHash);
			const run = tail.then(fn);
			tail = run.catch(() => {});
			return run;
		};
		// Tab A with the option off, tab B with it on, the same moment.
		const [a, b] = await Promise.all([
			rememberOpened(fs.root, HASH, TORRENT, E1, { ephemeral: true, memory, recordLock }),
			rememberOpened(fs.root, HASH, TORRENT, E2, { ephemeral: false, memory, recordLock }),
		]);
		expect(a).toEqual({ ephemeral: true });
		expect(b).toEqual({ ephemeral: false });
		const record = await recordOf(fs, HASH);
		expect(record?.ephemeral).toBeUndefined();
		expect(record?.files.map((f) => f.index).sort()).toEqual([4, 7]);
		expect(held).toEqual([HASH, HASH]);
		// The other order: the saved one first, the one with the option off then stays saved.
		const fs2 = new FakeFs();
		saved = false;
		await Promise.all([
			rememberOpened(fs2.root, HASH, TORRENT, E2, { ephemeral: false, memory, recordLock }),
			rememberOpened(fs2.root, HASH, TORRENT, E1, { ephemeral: true, memory, recordLock }),
		]);
		expect((await recordOf(fs2, HASH))?.ephemeral).toBeUndefined();
		expect((await recordOf(fs2, HASH))?.files).toHaveLength(2);
	});

	it("takes the record lock exclusively, under its own name", async () => {
		const calls: { name: string; options: LockOptions }[] = [];
		const manager = {
			request: (async (name: string, options: LockOptions, callback: (lock: Lock | null) => unknown) => {
				calls.push({ name, options });
				return callback({ name, mode: options.mode } as Lock);
			}) as LockManager["request"],
		};
		expect(await webRecordLock(manager)(HASH, async () => 42)).toBe(42);
		expect(calls).toEqual([{ name: await recordLockName(HASH), options: { mode: "exclusive" } }]);
		expect(calls[0].name).toBe(`${await torrentLockName(HASH)}-record`);
	});

	it("names a torrent's lock without the info-hash in it", async () => {
		const name = await torrentLockName(HASH);
		expect(name.startsWith(LOCK_PREFIX)).toBe(true);
		expect(name).toMatch(/^mw-torrent-[0-9a-f]{32}$/);
		expect(name).not.toContain(HASH.slice(0, 8));
		expect(await torrentLockName(HASH)).toBe(name);
		expect(await torrentLockName(OTHER)).not.toBe(name);
		await expect(torrentLockName("../etc")).rejects.toThrow(/info-hash/);
	});

	it("asks the Web Locks API for the torrent's lock, exclusive and only if free", async () => {
		const calls: { name: string; options: LockOptions }[] = [];
		let free = true;
		const manager = {
			request: (async (name: string, options: LockOptions, callback: (lock: Lock | null) => unknown) => {
				calls.push({ name, options });
				return callback(free ? ({ name, mode: options.mode } as Lock) : null);
			}) as LockManager["request"],
		};
		const locks = webTorrentLocks(manager);
		let ran = 0;
		expect(await locks.ifFree(HASH, async () => void ran++)).toBe(true);
		free = false;
		expect(await locks.ifFree(HASH, async () => void ran++)).toBe(false);
		expect(ran).toBe(1);
		expect(calls).toEqual([
			{ name: await torrentLockName(HASH), options: { mode: "exclusive", ifAvailable: true } },
			{ name: await torrentLockName(HASH), options: { mode: "exclusive", ifAvailable: true } },
		]);
	});
});

describe("migration from Cache Storage", () => {
	const url = (piece: number | string) => `https://magnet-watcher.pieces/${HASH}/${piece}`;
	const record = { v: 1, name: "Show", magnet: TORRENT.magnet, pieceLength: PL, files: [{ ...E1, openedAt: 5 }] };

	async function legacyWith(pieceList: number[]) {
		const legacy = new FakeCacheStorage();
		const cache = await legacy.open(LEGACY_PREFIX + HASH);
		await cache.put(url("files"), new Response(JSON.stringify(record)));
		for (const p of pieceList) await cache.put(url(p), new Response(bytesOf(p)));
		return legacy;
	}

	it("moves named torrents into OPFS and deletes the caches, unnamed ones are dropped", async () => {
		const fs = new FakeFs();
		const legacy = await legacyWith([0, 2]);
		const unnamed = await legacy.open(LEGACY_PREFIX + OTHER);
		await unnamed.put(`https://magnet-watcher.pieces/${OTHER}/3`, new Response(bytesOf(3)));
		expect(await migrateLegacy(fs.root, legacy as unknown as CacheStorage)).toBe(1);
		expect(await legacy.keys()).toEqual([]);
		expect(await pieces(fs, HASH)).toEqual([0, 2]);
		expect(await readSaved(fs.root, HASH, 200, 300, PL)).toEqual(bytesOf(2));
		expect((await listSaved(fs.root)).files.map((f) => [f.index, f.savedBytes])).toEqual([[4, 100]]);
		// Nothing left: a second start does nothing.
		expect(await migrateLegacy(fs.root, legacy as unknown as CacheStorage)).toBe(0);
	});

	it("keeps the cache when the copy doesn't fit, and leaves no partial copy", async () => {
		const fs = new FakeFs();
		const legacy = await legacyWith([0, 9]);
		fs.quota = 500;
		expect(await migrateLegacy(fs.root, legacy as unknown as CacheStorage)).toBe(0);
		expect(await legacy.keys()).toEqual([LEGACY_PREFIX + HASH]);
		expect(await files(fs)).toEqual([]);
	});
});
