// History of looked-up magnets in IndexedDB (UX round, decision UX-01,
// docs/storage.md › History): one entry per info-hash with the magnet, the
// torrent's name, when it was last opened and the file last opened. At most
// HISTORY_CAP entries, the least recently opened leaving first.
//
// The database is separate from the session memory (memory-db.ts): it holds
// what the user did, not what a session needs. This store is pure storage:
// whether to write at all (Incognito) is decided by the caller
// (history-recorder.ts). Everything read back is untrusted: a row that is
// not exactly what `record` writes (shape, record version, info-hash, magnet
// that re-parses to the same info-hash, name length) reads as missing.
// Nothing here leaves the browser, and nothing is logged. Usable from the
// page and from workers.

import { decodeBtih, parseMagnet } from "@magnet-stream/engine/magnet";

export const DB_NAME = "magnet-stream-history";
/** Schema version: one migration step per version (see MIGRATIONS). */
export const DB_VERSION = 1;
/** Entries kept at most. */
export const HISTORY_CAP = 500;
/** Longest torrent name kept (characters; longer names are cut when written, rows with a longer one read as missing). */
export const MAX_NAME_LENGTH = 512;
/** Highest file index accepted. */
export const MAX_FILE_INDEX = 1_000_000;
/** Longest search query used (characters). */
export const MAX_QUERY_LENGTH = 200;

const STORE = "history";
const RECENT = "recent";
const RECORD_V = 1;
const HEX = /^[0-9a-f]{40}$/;

export interface HistoryEntry {
	/** Lowercase hex of the 20-byte info-hash the magnet names on the wire. */
	infoHash: string;
	/** A magnet link that reopens the torrent (a .torrent file's included: its own magnet). */
	magnet: string;
	/** The torrent's name (untrusted text, at most MAX_NAME_LENGTH characters; may be empty). */
	name: string;
	/** When it was last opened (ms since the epoch). */
	lastOpenedAt: number;
	/** The file last opened, or null. */
	lastFile: number | null;
}

export interface HistoryInput {
	/**
	 * Not used as the key: the entry is keyed by the info-hash the magnet
	 * names on the wire. They differ for a hybrid torrent opened from a magnet
	 * with only its v2 hash (the session's info-hash is then the v1 one).
	 */
	infoHash?: string;
	/** Must parse; its wire info-hash keys the entry. */
	magnet: string;
	name: string;
	/** The file opened. Absent or null: keep the file already known for this torrent. */
	file?: number | null;
}

interface Row extends HistoryEntry {
	v: number;
	/** Breaks ties between rows of the same millisecond: higher is more recent. */
	seq: number;
}

/**
 * Schema steps: MIGRATIONS[n] takes a database from version n to n + 1.
 * A database at an older version runs the steps it misses, in order.
 */
export const MIGRATIONS: ReadonlyArray<(db: IDBDatabase, tx: IDBTransaction) => void> = [
	(db) => {
		const store = db.createObjectStore(STORE, { keyPath: "infoHash" });
		// Most recent last: by time, then by sequence for the same millisecond.
		store.createIndex(RECENT, ["lastOpenedAt", "seq"]);
	},
];

type MagnetModule = { parseMagnet: typeof parseMagnet; decodeBtih: typeof decodeBtih };
const MAGNET: MagnetModule = { parseMagnet, decodeBtih };

/** The engine's magnet parser (its own small module, not the engine). */
function magnets(): Promise<MagnetModule> {
	return Promise.resolve(MAGNET);
}

function request<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

function done(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error);
		tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
	});
}

function count(x: unknown): x is number {
	return typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
}

/** An info-hash as given (40 hex or 32 base32, any case) as lowercase hex; throws on anything else. */
function normalizeHash(infoHash: unknown, m: MagnetModule): string {
	const hex = typeof infoHash === "string" ? m.decodeBtih(infoHash) : undefined;
	if (!hex) throw new Error("bad info-hash");
	return hex;
}

/** The info-hash a magnet names on the wire (lowercase hex); throws if it doesn't parse. */
function wireHash(magnet: unknown, m: MagnetModule): string {
	if (typeof magnet !== "string") throw new Error("bad magnet");
	try {
		return m.parseMagnet(magnet).infoHashHex;
	} catch {
		throw new Error("bad magnet");
	}
}

/** The magnet as given, if it parses and names `infoHash` on the wire. */
function magnetNames(magnet: unknown, infoHash: string, m: MagnetModule): magnet is string {
	if (typeof magnet !== "string") return false;
	try {
		return m.parseMagnet(magnet).infoHashHex === infoHash;
	} catch {
		return false;
	}
}

/** A row read back, validated; null if it is not exactly what `record` writes. */
function validRow(value: unknown, m: MagnetModule): Row | null {
	if (!value || typeof value !== "object") return null;
	const r = value as Partial<Row>;
	if (r.v !== RECORD_V || typeof r.infoHash !== "string" || !HEX.test(r.infoHash)) return null;
	if (typeof r.name !== "string" || r.name.length > MAX_NAME_LENGTH) return null;
	if (!count(r.lastOpenedAt) || !count(r.seq)) return null;
	if (r.lastFile !== null && !(count(r.lastFile) && r.lastFile <= MAX_FILE_INDEX)) return null;
	if (!magnetNames(r.magnet, r.infoHash, m)) return null;
	return r as Row;
}

function entry(row: Row): HistoryEntry {
	return { infoHash: row.infoHash, magnet: row.magnet, name: row.name, lastOpenedAt: row.lastOpenedAt, lastFile: row.lastFile };
}

/** Rows from most to least recently opened. */
function byRecency(a: Row, b: Row): number {
	return b.lastOpenedAt - a.lastOpenedAt || b.seq - a.seq;
}

/**
 * Open (and create or migrate) the database; null where IndexedDB is
 * unavailable or refuses. A database from another schema version of the
 * site (newer than this code, or without the expected store) is deleted
 * and created again.
 */
export async function openHistory(factory: IDBFactory | undefined = globalThis.indexedDB, name = DB_NAME): Promise<HistoryStore | null> {
	if (!factory) return null;
	try {
		const db = await openDb(factory, name);
		if (db.objectStoreNames.contains(STORE) && db.transaction(STORE).objectStore(STORE).indexNames.contains(RECENT)) return new HistoryStore(db);
		db.close();
		await request(factory.deleteDatabase(name) as IDBRequest<unknown>);
		return new HistoryStore(await openDb(factory, name));
	} catch (e) {
		if ((e as { name?: string } | null)?.name !== "VersionError") return null;
		try {
			await request(factory.deleteDatabase(name) as IDBRequest<unknown>);
			return new HistoryStore(await openDb(factory, name));
		} catch {
			return null;
		}
	}
}

function openDb(factory: IDBFactory, name: string): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const req = factory.open(name, DB_VERSION);
		req.onupgradeneeded = (event) => {
			const db = req.result;
			const tx = req.transaction!;
			for (let v = event.oldVersion; v < DB_VERSION; v++) MIGRATIONS[v](db, tx);
		};
		req.onsuccess = () => {
			const db = req.result;
			// Another tab upgrades: let it (the store reads as closed and is opened again).
			db.onversionchange = () => {
				db.close();
				closedDbs.add(db);
			};
			resolve(db);
		};
		req.onerror = () => reject(req.error);
		// Blocked: another tab's older connection closes on `versionchange`; wait for it.
	});
}

let shared: Promise<HistoryStore | null> | undefined;
/** Connections closed for another tab's upgrade. */
const closedDbs = new WeakSet<IDBDatabase>();

/**
 * This context's handle on the history. Opened again after a failure, or
 * after another tab's upgrade closed it.
 */
export function historyStore(): Promise<HistoryStore | null> {
	const current = shared;
	if (current) {
		return current.then((store) => {
			if (store && !store.closed) return store;
			if (shared === current) shared = undefined;
			return historyStore();
		});
	}
	const opening = openHistory()
		.catch(() => null)
		.then((store) => {
			if (!store && shared === opening) shared = undefined;
			return store;
		});
	shared = opening;
	return opening;
}

export class HistoryStore {
	private readonly db: IDBDatabase;
	private readonly now: () => number;

	constructor(db: IDBDatabase, now: () => number = Date.now) {
		this.db = db;
		this.now = now;
	}

	/** Closed by `close()` or for another tab's upgrade: open it again. */
	get closed(): boolean {
		return closedDbs.has(this.db);
	}

	close(): void {
		this.db.close();
		closedDbs.add(this.db);
	}

	/**
	 * Add or update the entry of this info-hash: its magnet, name and
	 * `lastOpenedAt` become the new ones; `lastFile` becomes `file` if one
	 * is given, else stays what it was. Beyond HISTORY_CAP entries the least
	 * recently opened leave. The entry is keyed by the info-hash the magnet
	 * names on the wire. Throws on a bad magnet or file index.
	 */
	async record(input: HistoryInput): Promise<void> {
		const m = await magnets();
		const infoHash = wireHash(input?.magnet, m);
		const file = input.file ?? null;
		if (file !== null && !(count(file) && file <= MAX_FILE_INDEX)) throw new Error("bad file index");
		const name = typeof input.name === "string" ? input.name.slice(0, MAX_NAME_LENGTH) : "";

		const tx = this.db.transaction(STORE, "readwrite");
		const store = tx.objectStore(STORE);
		const previous = validRow(await request(store.get(infoHash)), m);
		const newest = await this.newest(store, m);
		// Never behind the newest row, so the order is that of the calls even if the clock stands still or steps back.
		const at = Math.max(this.now(), newest?.lastOpenedAt ?? 0);
		const seq = newest && newest.lastOpenedAt >= at ? newest.seq + 1 : 0;
		store.put({
			v: RECORD_V,
			infoHash,
			magnet: input.magnet,
			name,
			lastOpenedAt: at,
			lastFile: file ?? previous?.lastFile ?? null,
			seq,
		} satisfies Row);
		await this.evict(store, m);
		await done(tx);
	}

	/** Entries from most to least recently opened (equal times: the later call first). */
	async list(): Promise<HistoryEntry[]> {
		const m = await magnets();
		const tx = this.db.transaction(STORE, "readonly");
		const rows = (await request(tx.objectStore(STORE).getAll())) as unknown[];
		await done(tx);
		return this.valid(rows, m).map(entry);
	}

	/** Entries whose name or info-hash contains `query` (case-insensitive), most recent first. An empty query lists everything. */
	async search(query: string): Promise<HistoryEntry[]> {
		const needle = String(query ?? "").trim().toLowerCase().slice(0, MAX_QUERY_LENGTH);
		const all = await this.list();
		if (needle === "") return all;
		return all.filter((e) => e.name.toLowerCase().includes(needle) || e.infoHash.includes(needle));
	}

	/** Forget one torrent (any spelling of its info-hash; unknown ones are ignored). */
	async remove(infoHash: string): Promise<void> {
		const m = await magnets();
		const key = normalizeHash(infoHash, m);
		const tx = this.db.transaction(STORE, "readwrite");
		tx.objectStore(STORE).delete(key);
		await done(tx);
	}

	/** Forget everything. */
	async clear(): Promise<void> {
		const tx = this.db.transaction(STORE, "readwrite");
		tx.objectStore(STORE).clear();
		await done(tx);
	}

	private valid(rows: unknown[], m: MagnetModule): Row[] {
		const out: Row[] = [];
		for (const value of rows) {
			const row = validRow(value, m);
			if (row) out.push(row);
		}
		return out.sort(byRecency);
	}

	/** The most recent valid row (rows that fail validation are skipped). */
	private async newest(store: IDBObjectStore, m: MagnetModule): Promise<Row | null> {
		const req = store.index(RECENT).openCursor(null, "prev");
		for (;;) {
			const cursor = await request(req);
			if (!cursor) return null;
			const row = validRow(cursor.value, m);
			if (row) return row;
			cursor.continue();
		}
	}

	/** Keep at most HISTORY_CAP rows: unreadable ones go first, then the least recently opened. */
	private async evict(store: IDBObjectStore, m: MagnetModule): Promise<void> {
		if ((await request(store.count())) <= HISTORY_CAP) return;
		const rows = (await request(store.getAll())) as unknown[];
		const valid = this.valid(rows, m);
		const keep = new Set(valid.slice(0, HISTORY_CAP).map((r) => r.infoHash));
		for (const value of rows) {
			const key = (value as { infoHash?: unknown } | null)?.infoHash;
			if (typeof key === "string" && !keep.has(key)) store.delete(key);
		}
	}
}
