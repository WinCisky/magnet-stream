import { decodeBtih, parseMagnet } from "@magnet-stream/engine/magnet";

export const DB_NAME = "magnet-stream-history";
export const DB_VERSION = 1;
export const HISTORY_CAP = 500;
export const MAX_NAME_LENGTH = 512;
export const MAX_FILE_INDEX = 1_000_000;
export const MAX_QUERY_LENGTH = 200;

const STORE = "history";
const RECENT = "recent";
const RECORD_V = 1;
const HEX = /^[0-9a-f]{40}$/;

export interface HistoryEntry {
	infoHash: string;
	magnet: string;
	name: string;
	lastOpenedAt: number;
	lastFile: number | null;
}

export interface HistoryInput {
	infoHash?: string;
	magnet: string;
	name: string;
	file?: number | null;
}

interface Row extends HistoryEntry {
	v: number;
	seq: number;
}

export const MIGRATIONS: ReadonlyArray<(db: IDBDatabase, tx: IDBTransaction) => void> = [
	(db) => {
		const store = db.createObjectStore(STORE, { keyPath: "infoHash" });
		store.createIndex(RECENT, ["lastOpenedAt", "seq"]);
	},
];

type MagnetModule = { parseMagnet: typeof parseMagnet; decodeBtih: typeof decodeBtih };
const MAGNET: MagnetModule = { parseMagnet, decodeBtih };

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

function normalizeHash(infoHash: unknown, m: MagnetModule): string {
	const hex = typeof infoHash === "string" ? m.decodeBtih(infoHash) : undefined;
	if (!hex) throw new Error("bad info-hash");
	return hex;
}

function wireHash(magnet: unknown, m: MagnetModule): string {
	if (typeof magnet !== "string") throw new Error("bad magnet");
	try {
		return m.parseMagnet(magnet).infoHashHex;
	} catch {
		throw new Error("bad magnet");
	}
}

function magnetNames(magnet: unknown, infoHash: string, m: MagnetModule): magnet is string {
	if (typeof magnet !== "string") return false;
	try {
		return m.parseMagnet(magnet).infoHashHex === infoHash;
	} catch {
		return false;
	}
}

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

function byRecency(a: Row, b: Row): number {
	return b.lastOpenedAt - a.lastOpenedAt || b.seq - a.seq;
}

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
			db.onversionchange = () => {
				db.close();
				closedDbs.add(db);
			};
			resolve(db);
		};
		req.onerror = () => reject(req.error);
	});
}

let shared: Promise<HistoryStore | null> | undefined;
const closedDbs = new WeakSet<IDBDatabase>();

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

	get closed(): boolean {
		return closedDbs.has(this.db);
	}

	close(): void {
		this.db.close();
		closedDbs.add(this.db);
	}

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

	async list(): Promise<HistoryEntry[]> {
		const m = await magnets();
		const tx = this.db.transaction(STORE, "readonly");
		const rows = (await request(tx.objectStore(STORE).getAll())) as unknown[];
		await done(tx);
		return this.valid(rows, m).map(entry);
	}

	async search(query: string): Promise<HistoryEntry[]> {
		const needle = String(query ?? "").trim().toLowerCase().slice(0, MAX_QUERY_LENGTH);
		const all = await this.list();
		if (needle === "") return all;
		return all.filter((e) => e.name.toLowerCase().includes(needle) || e.infoHash.includes(needle));
	}

	async remove(infoHash: string): Promise<void> {
		const m = await magnets();
		const key = normalizeHash(infoHash, m);
		const tx = this.db.transaction(STORE, "readwrite");
		tx.objectStore(STORE).delete(key);
		await done(tx);
	}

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
