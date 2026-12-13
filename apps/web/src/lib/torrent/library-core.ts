// The videos kept in this browser (decision OQ-13, revised in the UX
// round). Each torrent has three OPFS files in `pieces/`, named after its
// hex info-hash: the sparse data file and the verified-piece map
// (piece-file.ts), and a record of the files opened from it (name, magnet,
// piece length, files), so they can be listed, reopened and deleted file by
// file. Pieces at a file's edges may be shared with the neighbouring file:
// deleting a file keeps the ones another saved file still needs.
//
// With "Save partial video chunks" on, a video opened is saved, even partly,
// until the user deletes it. Off (the default), the record says the torrent
// is `ephemeral`: OPFS is scratch space while its videos are open, it is not
// listed, and the page discards it (discardEphemeral) when its last video
// closes; leftovers (a killed tab) are swept at the next start
// (sweepEphemeral). A tab with a video of the torrent open holds its Web
// Lock (shared, torrentLockName): what another tab holds is never deleted.
//
// Runs in the library worker (library.worker.ts): deletes need
// FileSystemSyncAccessHandle, which a page cannot open. Reads use getFile(),
// which works while the engine worker holds the files open.

import { PieceFile, STORE_DIR, StoreError, bitsToPieces, hasBit, storeNames, toStoreError, type PieceLayout, type SyncFile } from "./piece-file.ts";

export interface SavedFileRecord {
	/** Index in the magnet's file listing (the page's `file` URL parameter). */
	index: number;
	path: string;
	/** Byte range within the torrent, from the verified info dict. */
	offset: number;
	size: number;
	openedAt: number;
}

export interface TorrentRecord {
	v: 1;
	name: string;
	magnet: string;
	pieceLength: number;
	/** Torrent bytes (absent in records migrated from Cache Storage). */
	totalLength?: number;
	files: SavedFileRecord[];
	/**
	 * Opened with "Save partial video chunks" off: scratch space while its
	 * videos are open, deleted when the last one closes. Only `true` counts:
	 * anything else reads as saved (never delete what may be kept).
	 */
	ephemeral?: true;
}

export interface SavedProgress {
	savedBytes: number;
	size: number;
	complete: boolean;
}

export interface SavedFile extends SavedFileRecord, SavedProgress {
	infoHash: string;
	torrentName: string;
	magnet: string;
}

/** Pieces saved without a record of their files: no name, can only be deleted. */
export interface UnnamedTorrent {
	infoHash: string;
	pieces: number;
}

export interface SavedLibrary {
	/** Most recently opened first; files with nothing saved are left out. */
	files: SavedFile[];
	unnamed: UnnamedTorrent[];
}

// --- the part of the File System API used here (OPFS, or a fake in tests) ---

export interface FileHandleLike {
	readonly kind: "file";
	getFile(): Promise<{ size: number; arrayBuffer(): Promise<ArrayBuffer>; slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> } }>;
	createSyncAccessHandle(): Promise<SyncFile>;
}

export interface DirHandleLike {
	readonly kind: "directory";
	getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
	getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirHandleLike>;
	removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
	keys(): AsyncIterable<string>;
}

/** The pieces directory, or null when it doesn't exist and `create` is false. */
export async function piecesDir(root: DirHandleLike, create: boolean): Promise<DirHandleLike | null> {
	try {
		return await root.getDirectoryHandle(STORE_DIR, { create });
	} catch (e) {
		if ((e as { name?: string }).name === "NotFoundError") return null;
		throw toStoreError(e);
	}
}

async function fileOrNull(dir: DirHandleLike, name: string): Promise<FileHandleLike | null> {
	try {
		return await dir.getFileHandle(name);
	} catch (e) {
		if ((e as { name?: string }).name === "NotFoundError" || (e as { name?: string }).name === "TypeMismatchError") return null;
		throw toStoreError(e);
	}
}

async function readBytes(handle: FileHandleLike | null): Promise<Uint8Array | null> {
	if (!handle) return null;
	try {
		return new Uint8Array(await (await handle.getFile()).arrayBuffer());
	} catch (e) {
		throw toStoreError(e);
	}
}

async function writeWhole(dir: DirHandleLike, name: string, bytes: Uint8Array): Promise<void> {
	const handle = await dir.getFileHandle(name, { create: true });
	let file: SyncFile;
	try {
		file = await handle.createSyncAccessHandle();
	} catch (e) {
		throw toStoreError(e);
	}
	try {
		file.truncate(0);
		if (file.write(bytes, { at: 0 }) !== bytes.length) throw new StoreError("quota", "short write");
		file.flush();
	} catch (e) {
		throw toStoreError(e);
	} finally {
		file.close();
	}
}

// --- records -----------------------------------------------------------------

export function parseRecord(bytes: Uint8Array | null): TorrentRecord | null {
	if (!bytes) return null;
	try {
		const r = JSON.parse(new TextDecoder().decode(bytes)) as Partial<TorrentRecord> | null;
		if (!r || r.v !== 1 || typeof r.name !== "string" || typeof r.magnet !== "string") return null;
		if (!Number.isInteger(r.pieceLength) || r.pieceLength! <= 0 || !Array.isArray(r.files)) return null;
		if (r.totalLength !== undefined && (!Number.isInteger(r.totalLength) || r.totalLength < 0)) return null;
		const files = r.files.filter(
			(f): f is SavedFileRecord =>
				!!f &&
				Number.isInteger(f.index) &&
				f.index >= 0 &&
				typeof f.path === "string" &&
				Number.isInteger(f.offset) &&
				f.offset >= 0 &&
				Number.isInteger(f.size) &&
				f.size >= 0 &&
				typeof f.openedAt === "number",
		);
		return {
			v: 1,
			name: r.name,
			magnet: r.magnet,
			pieceLength: r.pieceLength!,
			totalLength: r.totalLength,
			files,
			...(r.ephemeral === true ? { ephemeral: true as const } : {}),
		};
	} catch {
		return null;
	}
}

async function readRecord(dir: DirHandleLike, infoHash: string): Promise<TorrentRecord | null> {
	return parseRecord(await readBytes(await fileOrNull(dir, storeNames(infoHash).record)));
}

async function writeRecord(dir: DirHandleLike, infoHash: string, record: TorrentRecord): Promise<void> {
	await writeWhole(dir, storeNames(infoHash).record, new TextEncoder().encode(JSON.stringify(record)));
}

/** Verified pieces of a torrent, from its map (empty when nothing is saved). */
export async function storedPieces(root: DirHandleLike, infoHash: string): Promise<Set<number>> {
	const dir = await piecesDir(root, false);
	if (!dir) return new Set();
	const bits = await readBytes(await fileOrNull(dir, storeNames(infoHash).map));
	return new Set(bits ? bitsToPieces(bits) : []);
}

/**
 * Record that a file of this torrent is being recovered (and when).
 * `ephemeral`: the video is opened with "Save partial video chunks" off. The
 * torrent then stays (or becomes) ephemeral unless it is saved already: a
 * record without the flag, or pieces without a record (saved before files
 * were recorded). Opened with the option on, an ephemeral torrent becomes
 * saved. Returns what the torrent is now.
 */
export async function rememberFile(
	root: DirHandleLike,
	infoHash: string,
	torrent: { name: string; magnet: string; pieceLength: number; totalLength: number },
	file: Omit<SavedFileRecord, "openedAt">,
	opts: { now?: number; ephemeral?: boolean } = {},
): Promise<{ ephemeral: boolean }> {
	const dir = (await piecesDir(root, true))!;
	const previous = await readRecord(dir, infoHash);
	const ephemeral = opts.ephemeral === true && (previous ? previous.ephemeral === true : (await storedPieces(root, infoHash)).size === 0);
	await writeRecord(dir, infoHash, {
		v: 1,
		...torrent,
		files: [...(previous?.files.filter((f) => f.index !== file.index) ?? []), { ...file, openedAt: opts.now ?? Date.now() }],
		...(ephemeral ? { ephemeral: true as const } : {}),
	});
	return { ephemeral };
}

/**
 * The part of the session memory (memory-db.ts) kept in step with the
 * records. `isSaved` rejects when the memory can't be read: the torrent is
 * then taken for saved (never deleted, never hidden).
 */
export interface SavedMarks {
	isSaved(infoHash: string): Promise<boolean>;
	markSaved(infoHash: string): Promise<void>;
}

/**
 * Runs `fn` while no other tab reads and rewrites the torrent's record
 * (an exclusive Web Lock, recordLockName; noRecordLock without Web Locks).
 */
export type RecordLock = <T>(infoHash: string, fn: () => Promise<T>) => Promise<T>;

/** No lock: the record is read and rewritten as is (tests; browsers without Web Locks). */
export const noRecordLock: RecordLock = (_infoHash, fn) => fn();

/**
 * A video was opened: its record (rememberFile) and the session memory. A
 * saved torrent is marked saved there (its metadata, notes and positions
 * stay until the user deletes it); an ephemeral one is not, so they follow
 * the cache of torrents only looked up (M3-04). Asked for scratch space,
 * a torrent the memory calls saved (or whose memory can't be read) stays
 * saved. Pass `ephemeral` only where Web Locks exist (nothing else can tell
 * a video open in another tab from a leftover). `recordLock`: the record's
 * read and rewrite never interleave with another tab's (two tabs opening
 * the torrent at once, one with the option on, would otherwise lose a
 * file or the saved state).
 */
export async function rememberOpened(
	root: DirHandleLike,
	infoHash: string,
	torrent: { name: string; magnet: string; pieceLength: number; totalLength: number },
	file: Omit<SavedFileRecord, "openedAt">,
	opts: { ephemeral: boolean; memory?: SavedMarks | null; now?: number; recordLock?: RecordLock },
): Promise<{ ephemeral: boolean }> {
	const memory = opts.memory ?? null;
	return (opts.recordLock ?? noRecordLock)(infoHash, async () => {
		// Saved: marked first (as before), so a record never says ephemeral for a torrent the memory calls saved.
		if (!opts.ephemeral) await memory?.markSaved(infoHash).catch(() => {});
		const saved = opts.ephemeral && (await (memory?.isSaved(infoHash) ?? Promise.resolve(false)).catch(() => true));
		const result = await rememberFile(root, infoHash, torrent, file, { now: opts.now, ephemeral: opts.ephemeral && !saved });
		if (opts.ephemeral && !result.ephemeral) await memory?.markSaved(infoHash).catch(() => {});
		return result;
	});
}

/** Info-hashes with any file in the pieces directory. */
async function torrents(dir: DirHandleLike): Promise<Set<string>> {
	const out = new Set<string>();
	for await (const name of dir.keys()) {
		const m = /^([0-9a-f]{40})\.(data|map|json)$/.exec(name);
		if (m) out.add(m[1]);
	}
	return out;
}

/** Info-hashes with anything saved (pieces, map or record). */
export async function savedTorrents(root: DirHandleLike): Promise<Set<string>> {
	const dir = await piecesDir(root, false);
	return dir ? torrents(dir) : new Set();
}

export async function listSaved(root: DirHandleLike): Promise<SavedLibrary> {
	const library: SavedLibrary = { files: [], unnamed: [] };
	const dir = await piecesDir(root, false);
	if (!dir) return library;
	for (const infoHash of await torrents(dir)) {
		const [record, stored] = await Promise.all([readRecord(dir, infoHash), storedPieces(root, infoHash)]);
		if (!record) {
			if (stored.size > 0) library.unnamed.push({ infoHash, pieces: stored.size });
			continue;
		}
		// Scratch space of a video open (or of a tab killed): not saved.
		if (record.ephemeral) continue;
		for (const file of record.files) {
			const progress = fileProgress(file, record.pieceLength, stored);
			if (progress.savedBytes === 0) continue;
			library.files.push({ ...file, ...progress, infoHash, torrentName: record.name, magnet: record.magnet });
		}
	}
	library.files.sort((a, b) => b.openedAt - a.openedAt);
	return library;
}

/** How much of each recorded file of one torrent is saved, by file index. */
export async function savedProgress(root: DirHandleLike, infoHash: string): Promise<Map<number, SavedProgress>> {
	const progress = new Map<number, SavedProgress>();
	const dir = await piecesDir(root, false);
	if (!dir) return progress;
	const [record, stored] = await Promise.all([readRecord(dir, infoHash), storedPieces(root, infoHash)]);
	if (record?.ephemeral) return progress;
	for (const file of record?.files ?? []) {
		const p = fileProgress(file, record!.pieceLength, stored);
		if (p.savedBytes > 0) progress.set(file.index, p);
	}
	return progress;
}

/** Where a saved file's bytes are: the data file, the range, and whether every piece is there. */
export async function savedFile(root: DirHandleLike, infoHash: string, index: number): Promise<{ file: SavedFileRecord; pieceLength: number; complete: boolean }> {
	const dir = await piecesDir(root, false);
	const record = dir ? await readRecord(dir, infoHash) : null;
	const file = record?.files.find((f) => f.index === index);
	if (!record || !file) throw new StoreError("range", "This video isn't saved anymore");
	const stored = await storedPieces(root, infoHash);
	return { file, pieceLength: record.pieceLength, complete: fileProgress(file, record.pieceLength, stored).complete };
}

/**
 * Bytes [start, end) of a torrent's data file, if every piece they touch
 * is verified (a download of a saved file). Read with getFile(): works
 * while the engine worker has the file open.
 */
export async function readSaved(root: DirHandleLike, infoHash: string, start: number, end: number, pieceLength: number): Promise<Uint8Array> {
	const dir = await piecesDir(root, false);
	const names = storeNames(infoHash);
	const [data, bits] = dir ? [await fileOrNull(dir, names.data), await readBytes(await fileOrNull(dir, names.map))] : [null, null];
	if (!data || !bits) throw new StoreError("unverified", "This video isn't saved anymore");
	for (let p = Math.floor(start / pieceLength); p * pieceLength < end; p++) {
		if (!hasBit(bits, p)) throw new StoreError("unverified", `Piece ${p} is missing: open the video to recover it again`);
	}
	try {
		return new Uint8Array(await (await data.getFile()).slice(start, end).arrayBuffer());
	} catch (e) {
		throw toStoreError(e);
	}
}

// --- deletion ------------------------------------------------------------------

async function removeIfPresent(dir: DirHandleLike, name: string): Promise<void> {
	try {
		await dir.removeEntry(name);
	} catch (e) {
		if ((e as { name?: string }).name === "NotFoundError") return;
		throw toStoreError(e);
	}
}

/**
 * Remove a torrent's files. The map goes first: a data file without its map
 * is harmless (nothing in it reads as verified), a map left over a data file
 * removed (and later created again, empty) would call zero bytes verified.
 * The engine worker opens and closes the two together, so when they're in
 * use the map is refused and nothing is removed. The record goes last: what
 * an interrupted delete leaves is still found by it.
 */
export async function deleteSavedTorrent(root: DirHandleLike, infoHash: string): Promise<void> {
	const dir = await piecesDir(root, false);
	if (!dir) return;
	const names = storeNames(infoHash);
	await removeIfPresent(dir, names.map);
	await removeIfPresent(dir, names.data);
	await removeIfPresent(dir, names.record);
}

/**
 * Delete one file's pieces, keeping those another saved file still covers.
 * Returns true when that was the torrent's last saved file and the whole
 * torrent went (its session memory goes with it, M3-04).
 */
export async function deleteSavedFile(root: DirHandleLike, infoHash: string, index: number): Promise<boolean> {
	const dir = await piecesDir(root, false);
	if (!dir) return true;
	const record = await readRecord(dir, infoHash);
	const target = record?.files.find((f) => f.index === index);
	if (!record) return !(await fileOrNull(dir, storeNames(infoHash).map));
	if (!target) return false;
	const others = record.files.filter((f) => f !== target);
	const stored = await storedPieces(root, infoHash);
	if (others.every((f) => fileProgress(f, record.pieceLength, stored).savedBytes === 0)) {
		await deleteSavedTorrent(root, infoHash);
		return true;
	}
	const doomed = exclusivePieces(target, others, record.pieceLength).filter((p) => stored.has(p));
	const names = storeNames(infoHash);
	const [dataHandle, mapHandle] = [await dir.getFileHandle(names.data, { create: true }), await dir.getFileHandle(names.map, { create: true })];
	let data: SyncFile | undefined;
	let map: SyncFile | undefined;
	try {
		// The map first, as the engine worker does (opfs-store.ts).
		map = await mapHandle.createSyncAccessHandle();
		data = await dataHandle.createSyncAccessHandle();
	} catch (e) {
		map?.close();
		throw toStoreError(e);
	}
	const pieceCount = Math.max(Math.ceil((record.totalLength ?? 0) / record.pieceLength), map.getSize() * 8, 1);
	const layout: PieceLayout = {
		pieceLength: record.pieceLength,
		pieceCount,
		pieceSize: (p) => (record.totalLength ? Math.min(record.pieceLength, record.totalLength - p * record.pieceLength) : record.pieceLength),
	};
	const file = new PieceFile(data, map, layout);
	try {
		// Forget the file first: an interrupted delete leaves orphan pieces, not
		// a listed file with holes in it.
		await writeRecord(dir, infoHash, { ...record, files: others });
		file.clear(doomed);
	} finally {
		file.close();
	}
	return false;
}

/**
 * Everything saved: the pieces directory (and Cache Storage left by older
 * versions). Ephemeral torrents aren't saved: they go when their videos
 * close, or at the next start (another tab may have them open).
 */
export async function deleteAllSaved(root: DirHandleLike, legacy?: CacheStorage): Promise<void> {
	const dir = await piecesDir(root, false);
	let busy: StoreError | undefined;
	if (dir) {
		for (const infoHash of await torrents(dir)) {
			try {
				if ((await readRecord(dir, infoHash).catch(() => null))?.ephemeral) continue;
				await deleteSavedTorrent(root, infoHash);
			} catch (e) {
				busy = toStoreError(e);
			}
		}
	}
	if (legacy) for (const name of (await legacy.keys()).filter((n) => n.startsWith(LEGACY_PREFIX))) await legacy.delete(name);
	if (busy) throw busy;
}

// --- ephemeral torrents (OQ-13 revised) ---------------------------------------

/** Prefix of a torrent's Web Lock name. */
export const LOCK_PREFIX = "mw-torrent-";

/**
 * The name of a torrent's Web Lock: a tab holds it (shared) while a video
 * of the torrent is open. Derived from the info-hash without showing it
 * (lock names are listed by `navigator.locks.query()` and DevTools).
 */
export async function torrentLockName(infoHash: string): Promise<string> {
	storeNames(infoHash);
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`magnet-stream:${infoHash}`)));
	return LOCK_PREFIX + Array.from(digest.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The name of the lock that serialises a torrent's record across tabs (exclusive, held for a read and rewrite). */
export async function recordLockName(infoHash: string): Promise<string> {
	return `${await torrentLockName(infoHash)}-record`;
}

/** RecordLock over the Web Locks API. */
export function webRecordLock(manager: Pick<LockManager, "request">): RecordLock {
	return async <T>(infoHash: string, fn: () => Promise<T>): Promise<T> => {
		const name = await recordLockName(infoHash);
		return (await manager.request(name, { mode: "exclusive" }, fn)) as T;
	};
}

/** Whether a torrent is open in some tab (Web Locks in the browser; a fake in tests). */
export interface TorrentLocks {
	/**
	 * Run `fn` holding the torrent's lock exclusively if nobody holds it, and
	 * return true; return false, without running `fn`, when it is held (a
	 * video of it is open somewhere).
	 */
	ifFree(infoHash: string, fn: () => Promise<void>): Promise<boolean>;
}

/** TorrentLocks over the Web Locks API (`navigator.locks`, page or worker). */
export function webTorrentLocks(manager: Pick<LockManager, "request">): TorrentLocks {
	return {
		async ifFree(infoHash, fn) {
			const name = await torrentLockName(infoHash);
			return manager.request(name, { mode: "exclusive", ifAvailable: true }, async (lock) => {
				if (!lock) return false;
				await fn();
				return true;
			});
		},
	};
}

/**
 * What a discard did: `deleted`; `saved` (not ephemeral, or saved in the
 * session memory: kept); `held` (open in a tab: kept); `busy` (the engine
 * worker still has the files open: kept, the next start tries again);
 * `absent` (nothing there).
 */
export type DiscardResult = "deleted" | "saved" | "held" | "busy" | "absent";

export interface DiscardOptions {
	/** Absent (no Web Locks): nothing can be known to be closed everywhere, so nothing is deleted. */
	locks?: TorrentLocks;
	/** The session memory says a video of the torrent is saved, or can't be read: never delete it then. */
	isSaved?: (infoHash: string) => Promise<boolean>;
	/** The record is read and changed while no other tab does (see RecordLock). */
	recordLock?: RecordLock;
	/** Waits (ms) before trying again while the files are in use, or the lock is held. */
	retries?: readonly number[];
	/**
	 * A held lock ends it at once (the sweep: another tab has the video open).
	 * Otherwise it is tried again: the page closing the video may not have
	 * let go of its own lock yet (it is leaving: pagehide).
	 */
	heldIsFinal?: boolean;
	sleep?: (ms: number) => Promise<void>;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Delete an ephemeral torrent's files, its last video closed. Only while no
 * tab holds its lock, and only if its record still says ephemeral and the
 * session memory doesn't say saved (a record that says ephemeral although
 * the memory says saved is corrected). A torrent without a record (saved
 * before files were recorded) is never deleted here. The data file goes
 * first: refused because the engine worker still has it open, nothing is
 * removed and it is tried again after each of `retries`.
 */
export async function discardEphemeral(root: DirHandleLike, infoHash: string, opts: DiscardOptions = {}): Promise<DiscardResult> {
	storeNames(infoHash);
	const delays = opts.retries ?? [];
	for (let attempt = 0; ; attempt++) {
		const result = await discardOnce(root, infoHash, opts);
		if (result === "deleted" || result === "saved" || result === "absent") return result;
		if ((result === "held" && (opts.heldIsFinal || !opts.locks)) || attempt >= delays.length) return result;
		await (opts.sleep ?? pause)(delays[attempt]);
	}
}

async function discardOnce(root: DirHandleLike, infoHash: string, opts: DiscardOptions): Promise<DiscardResult> {
	const dir = await piecesDir(root, false);
	if (!dir || !(await torrents(dir)).has(infoHash)) return "absent";
	if (!opts.locks) return "held";
	let result: DiscardResult = "held";
	await opts.locks.ifFree(infoHash, () =>
		(opts.recordLock ?? noRecordLock)(infoHash, async () => {
			const record = await readRecord(dir, infoHash);
			if (!record?.ephemeral) {
				result = "saved";
				return;
			}
			// Memory that can't be read counts as saved: never delete what may be kept.
			const memory = await (opts.isSaved?.(infoHash) ?? Promise.resolve(false)).then(
				(saved) => (saved ? "saved" : "not saved"),
				() => "unreadable",
			);
			if (memory === "saved") {
				const saved: TorrentRecord = { ...record };
				delete saved.ephemeral;
				await writeRecord(dir, infoHash, saved).catch(() => {});
			}
			if (memory !== "not saved") {
				result = "saved";
				return;
			}
			try {
				await deleteSavedTorrent(root, infoHash);
				result = "deleted";
			} catch (e) {
				if (toStoreError(e).code !== "busy") throw e;
				result = "busy";
			}
		}),
	);
	return result;
}

/**
 * At start: discard the ephemeral torrents no tab holds (left by a killed
 * tab, a crash, a page that went away before its delete finished). Held
 * ones are open in another tab and stay. Returns how many went and how
 * many stayed.
 */
export async function sweepEphemeral(root: DirHandleLike, opts: DiscardOptions = {}): Promise<{ deleted: number; kept: number }> {
	const out = { deleted: 0, kept: 0 };
	const dir = await piecesDir(root, false);
	if (!dir) return out;
	for (const infoHash of await torrents(dir)) {
		if (!(await readRecord(dir, infoHash).catch(() => null))?.ephemeral) continue;
		const result = await discardEphemeral(root, infoHash, { ...opts, heldIsFinal: true }).catch(() => "busy" as const);
		if (result === "deleted") out.deleted++;
		else if (result !== "absent") out.kept++;
	}
	return out;
}

// --- helpers on piece ranges ---------------------------------------------------

/** First and last piece holding bytes of a file. */
export function pieceSpan(file: { offset: number; size: number }, pieceLength: number): [number, number] {
	const first = Math.floor(file.offset / pieceLength);
	return [first, Math.max(first, Math.floor((file.offset + Math.max(file.size, 1) - 1) / pieceLength))];
}

export function fileProgress(file: { offset: number; size: number }, pieceLength: number, stored: Set<number>): SavedProgress {
	const [first, last] = pieceSpan(file, pieceLength);
	const end = file.offset + file.size;
	let savedBytes = 0;
	let complete = true;
	for (let p = first; p <= last; p++) {
		if (!stored.has(p)) {
			complete = false;
			continue;
		}
		savedBytes += Math.min((p + 1) * pieceLength, end) - Math.max(p * pieceLength, file.offset);
	}
	return { savedBytes: Math.max(0, savedBytes), size: file.size, complete };
}

/** A file's pieces that none of the other files overlaps. */
export function exclusivePieces(target: { offset: number; size: number }, others: { offset: number; size: number }[], pieceLength: number): number[] {
	const spans = others.map((f) => pieceSpan(f, pieceLength));
	const [first, last] = pieceSpan(target, pieceLength);
	const pieces: number[] = [];
	for (let p = first; p <= last; p++) if (!spans.some(([a, b]) => p >= a && p <= b)) pieces.push(p);
	return pieces;
}

// --- migration from Cache Storage (versions up to M3-01) -----------------------

/** Caches of the previous store: one per torrent, one entry per piece, plus a `files` record. */
export const LEGACY_PREFIX = "mw-pieces-";

/**
 * Move the pieces of the previous Cache Storage store into OPFS, once.
 * A torrent with a record of its files is copied (piece p at p × piece
 * length) and its cache deleted; a cache without a record cannot be placed
 * (its piece length is unknown) and is deleted. A torrent that fails (the
 * quota, say) keeps its cache and is tried again at the next start; its
 * partial copy is removed. Returns the torrents moved.
 */
export async function migrateLegacy(root: DirHandleLike, legacy: CacheStorage): Promise<number> {
	let moved = 0;
	for (const name of await legacy.keys()) {
		if (!name.startsWith(LEGACY_PREFIX)) continue;
		const infoHash = name.slice(LEGACY_PREFIX.length);
		if (!/^[0-9a-f]{40}$/.test(infoHash)) {
			await legacy.delete(name);
			continue;
		}
		const cache = await legacy.open(name);
		const recordRes = await cache.match(`https://magnet-watcher.pieces/${infoHash}/files`);
		const record = recordRes ? parseRecord(new Uint8Array(await recordRes.arrayBuffer())) : null;
		const dir = (await piecesDir(root, true))!;
		const names = storeNames(infoHash);
		if (!record || (await fileOrNull(dir, names.data))) {
			// Unplaceable, or already in OPFS (that copy wins).
			await legacy.delete(name);
			continue;
		}
		try {
			await copyPieces(dir, names, cache, record.pieceLength);
			await writeRecord(dir, infoHash, record);
		} catch {
			await deleteSavedTorrent(root, infoHash).catch(() => {});
			continue;
		}
		await legacy.delete(name);
		moved++;
	}
	return moved;
}

async function copyPieces(dir: DirHandleLike, names: { data: string; map: string }, cache: Cache, pieceLength: number): Promise<void> {
	const data = await (await dir.getFileHandle(names.data, { create: true })).createSyncAccessHandle();
	let map: SyncFile | undefined;
	try {
		map = await (await dir.getFileHandle(names.map, { create: true })).createSyncAccessHandle();
		let bits: Uint8Array = new Uint8Array(0);
		for (const req of await cache.keys()) {
			const tail = req.url.slice(req.url.lastIndexOf("/") + 1);
			if (!/^\d+$/.test(tail)) continue;
			const piece = Number(tail);
			const res = await cache.match(req.url);
			if (!res) continue;
			const bytes = new Uint8Array(await res.arrayBuffer());
			if (bytes.length === 0 || bytes.length > pieceLength) continue;
			if (data.write(bytes, { at: piece * pieceLength }) !== bytes.length) throw new StoreError("quota", "short write");
			if (bits.length <= piece >> 3) bits = grow(bits, (piece >> 3) + 1);
			bits[piece >> 3] |= 0x80 >> (piece & 7);
		}
		data.flush();
		// The map last: a copy cut short leaves no piece marked verified.
		if (map.write(bits, { at: 0 }) !== bits.length) throw new StoreError("quota", "short write");
		map.flush();
	} catch (e) {
		throw toStoreError(e);
	} finally {
		data.close();
		map?.close();
	}
}

function grow(bits: Uint8Array, size: number): Uint8Array {
	const out = new Uint8Array(Math.max(size, bits.length * 2));
	out.set(bits);
	return out;
}
