export const DB_NAME = "magnet-stream-memory";
export const DB_VERSION = 1;
export const SEARCH_CACHE_ENTRIES = 50;
export const SEARCH_CACHE_BYTES = 32 * 1024 * 1024;
export const MAX_INFO_BYTES = 16 * 1024 * 1024;
export const MAX_NOTES = 200;

const TORRENTS = "torrents";
const PEERS = "peers";
const POSITIONS = "positions";
const STORES = [TORRENTS, PEERS, POSITIONS];
const RECORD_V = 1;
const HEX = /^[0-9a-f]{40}$/;

interface TorrentRow {
	infoHash: string;
	v: number;
	info: Uint8Array | null;
	saved: boolean;
	usedAt: number;
}

interface PeersRow {
	infoHash: string;
	v: number;
	notes: unknown[];
	at: number;
}

interface PositionRow {
	infoHash: string;
	index: number;
	v: number;
	ms: number;
	durationMs: number;
	at: number;
}

export interface PlaybackPosition {
	ms: number;
	durationMs: number;
}

export const MIGRATIONS: ReadonlyArray<(db: IDBDatabase, tx: IDBTransaction) => void> = [
	(db) => {
		const torrents = db.createObjectStore(TORRENTS, { keyPath: "infoHash" });
		torrents.createIndex("usedAt", "usedAt");
		db.createObjectStore(PEERS, { keyPath: "infoHash" });
		db.createObjectStore(POSITIONS, { keyPath: ["infoHash", "index"] });
	},
];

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

function checkHash(infoHash: string): void {
	if (typeof infoHash !== "string" || !HEX.test(infoHash)) throw new Error("bad info-hash");
}

function checkIndex(index: number): void {
	if (!Number.isSafeInteger(index) || index < 0) throw new Error("bad file index");
}

function finite(x: unknown): x is number {
	return typeof x === "number" && Number.isFinite(x) && x >= 0;
}

function torrentRow(value: unknown, infoHash: string): TorrentRow | null {
	if (!value || typeof value !== "object") return null;
	const r = value as Partial<TorrentRow>;
	if (r.infoHash !== infoHash || r.v !== RECORD_V || typeof r.saved !== "boolean" || !finite(r.usedAt)) return null;
	if (r.info !== null && !(r.info instanceof Uint8Array && r.info.length > 0 && r.info.length <= MAX_INFO_BYTES)) return null;
	return r as TorrentRow;
}

function weight(value: unknown): number {
	const info = (value as Partial<TorrentRow> | null)?.info;
	return info instanceof Uint8Array ? info.length : 0;
}

export async function openMemory(factory: IDBFactory | undefined = globalThis.indexedDB, name = DB_NAME): Promise<SessionMemory | null> {
	if (!factory) return null;
	try {
		const db = await openDb(factory, name);
		if (STORES.every((store) => db.objectStoreNames.contains(store))) return new SessionMemory(db);
		db.close();
		await request(factory.deleteDatabase(name) as IDBRequest<unknown>);
		return new SessionMemory(await openDb(factory, name));
	} catch (e) {
		if ((e as { name?: string } | null)?.name !== "VersionError") return null;
		try {
			await request(factory.deleteDatabase(name) as IDBRequest<unknown>);
			return new SessionMemory(await openDb(factory, name));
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
			db.onversionchange = () => db.close();
			resolve(db);
		};
		req.onerror = () => reject(req.error);
		req.onblocked = () => reject(new Error("blocked"));
	});
}

let shared: Promise<SessionMemory | null> | undefined;

export function sessionMemory(): Promise<SessionMemory | null> {
	shared ??= openMemory().catch(() => null);
	return shared;
}

export class SessionMemory {
	private readonly db: IDBDatabase;
	private readonly now: () => number;

	constructor(db: IDBDatabase, now: () => number = Date.now) {
		this.db = db;
		this.now = now;
	}

	close(): void {
		this.db.close();
	}

	async metadata(infoHash: string): Promise<Uint8Array | null> {
		checkHash(infoHash);
		const tx = this.db.transaction(TORRENTS, "readwrite");
		const store = tx.objectStore(TORRENTS);
		const row = torrentRow(await request(store.get(infoHash)), infoHash);
		if (row?.info) store.put({ ...row, usedAt: this.now() });
		await done(tx);
		return row?.info ? row.info.slice() : null;
	}

	async rememberMetadata(infoHash: string, info: Uint8Array): Promise<void> {
		checkHash(infoHash);
		if (!(info instanceof Uint8Array) || info.length === 0 || info.length > MAX_INFO_BYTES) return;
		const tx = this.db.transaction([TORRENTS, PEERS, POSITIONS], "readwrite");
		const store = tx.objectStore(TORRENTS);
		const previous = torrentRow(await request(store.get(infoHash)), infoHash);
		const row: TorrentRow = { infoHash, v: RECORD_V, info: info.slice(), saved: previous?.saved ?? false, usedAt: this.now() };
		store.put(row);
		await this.evict(tx, infoHash);
		await done(tx);
	}

	async markSaved(infoHash: string): Promise<void> {
		checkHash(infoHash);
		const tx = this.db.transaction(TORRENTS, "readwrite");
		const store = tx.objectStore(TORRENTS);
		const previous = torrentRow(await request(store.get(infoHash)), infoHash);
		store.put({ infoHash, v: RECORD_V, info: previous?.info ?? null, saved: true, usedAt: this.now() } satisfies TorrentRow);
		await done(tx);
	}

	async isSaved(infoHash: string): Promise<boolean> {
		checkHash(infoHash);
		const tx = this.db.transaction(TORRENTS, "readonly");
		const row = torrentRow(await request(tx.objectStore(TORRENTS).get(infoHash)), infoHash);
		await done(tx);
		return row?.saved === true;
	}

	async peerNotes(infoHash: string): Promise<unknown[]> {
		checkHash(infoHash);
		const tx = this.db.transaction(PEERS, "readonly");
		const row = (await request(tx.objectStore(PEERS).get(infoHash))) as Partial<PeersRow> | undefined;
		await done(tx);
		if (!row || row.infoHash !== infoHash || row.v !== RECORD_V || !Array.isArray(row.notes)) return [];
		return row.notes.slice(0, MAX_NOTES);
	}

	async rememberPeers(infoHash: string, notes: readonly unknown[]): Promise<boolean> {
		checkHash(infoHash);
		const tx = this.db.transaction([TORRENTS, PEERS], "readwrite");
		const known = torrentRow(await request(tx.objectStore(TORRENTS).get(infoHash)), infoHash);
		if (known) tx.objectStore(PEERS).put({ infoHash, v: RECORD_V, notes: notes.slice(0, MAX_NOTES), at: this.now() } satisfies PeersRow);
		await done(tx);
		return known !== null;
	}

	async position(infoHash: string, index: number): Promise<PlaybackPosition | null> {
		checkHash(infoHash);
		checkIndex(index);
		const tx = this.db.transaction(POSITIONS, "readonly");
		const row = (await request(tx.objectStore(POSITIONS).get([infoHash, index]))) as Partial<PositionRow> | undefined;
		await done(tx);
		if (!row || row.infoHash !== infoHash || row.index !== index || row.v !== RECORD_V || !finite(row.ms) || !finite(row.durationMs)) return null;
		return { ms: row.ms, durationMs: row.durationMs };
	}

	async rememberPosition(infoHash: string, index: number, ms: number, durationMs: number): Promise<boolean> {
		checkHash(infoHash);
		checkIndex(index);
		if (!finite(ms) || !finite(durationMs)) return false;
		const tx = this.db.transaction([TORRENTS, POSITIONS], "readwrite");
		const known = torrentRow(await request(tx.objectStore(TORRENTS).get(infoHash)), infoHash);
		const keep = known?.saved === true;
		if (keep) tx.objectStore(POSITIONS).put({ infoHash, index, v: RECORD_V, ms: Math.round(ms), durationMs: Math.round(durationMs), at: this.now() } satisfies PositionRow);
		await done(tx);
		return keep;
	}

	async forgetFile(infoHash: string, index: number): Promise<void> {
		checkHash(infoHash);
		checkIndex(index);
		const tx = this.db.transaction(POSITIONS, "readwrite");
		tx.objectStore(POSITIONS).delete([infoHash, index]);
		await done(tx);
	}

	async forgetTorrent(infoHash: string): Promise<void> {
		checkHash(infoHash);
		const tx = this.db.transaction([TORRENTS, PEERS, POSITIONS], "readwrite");
		this.drop(tx, infoHash);
		await done(tx);
	}

	async forgetAll(keep?: ReadonlySet<string>): Promise<void> {
		const tx = this.db.transaction([TORRENTS, PEERS, POSITIONS], "readwrite");
		if (!keep || keep.size === 0) {
			for (const name of [TORRENTS, PEERS, POSITIONS]) tx.objectStore(name).clear();
		} else {
			for (const name of [TORRENTS, PEERS, POSITIONS]) {
				const store = tx.objectStore(name);
				for (const key of await request(store.getAllKeys())) {
					const infoHash = Array.isArray(key) ? key[0] : key;
					if (typeof infoHash === "string" && keep.has(infoHash)) continue;
					store.delete(key);
				}
			}
		}
		await done(tx);
	}

	async counts(): Promise<{ saved: number; cached: number; cachedBytes: number }> {
		const tx = this.db.transaction(TORRENTS, "readonly");
		const rows = (await request(tx.objectStore(TORRENTS).getAll())) as unknown[];
		await done(tx);
		const out = { saved: 0, cached: 0, cachedBytes: 0 };
		for (const row of rows) {
			if ((row as Partial<TorrentRow>).saved === true) out.saved++;
			else {
				out.cached++;
				out.cachedBytes += weight(row);
			}
		}
		return out;
	}

	private drop(tx: IDBTransaction, infoHash: string): void {
		tx.objectStore(TORRENTS).delete(infoHash);
		tx.objectStore(PEERS).delete(infoHash);
		tx.objectStore(POSITIONS).delete(IDBKeyRange.bound([infoHash, 0], [infoHash, Number.MAX_SAFE_INTEGER]));
	}

	private async evict(tx: IDBTransaction, keep: string): Promise<void> {
		const rows = (await request(tx.objectStore(TORRENTS).index("usedAt").getAll())) as unknown[];
		const cached = rows.filter((r) => (r as Partial<TorrentRow>).saved !== true);
		let count = cached.length;
		let bytes = cached.reduce<number>((n, r) => n + weight(r), 0);
		for (const row of cached) {
			if (count <= SEARCH_CACHE_ENTRIES && bytes <= SEARCH_CACHE_BYTES) break;
			const infoHash = (row as Partial<TorrentRow>).infoHash;
			if (typeof infoHash !== "string" || infoHash === keep) continue;
			this.drop(tx, infoHash);
			count--;
			bytes -= weight(row);
		}
	}
}
