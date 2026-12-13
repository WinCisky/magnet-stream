// History store (U2-03, UX-01): schema and versions, record/list/search/
// remove/clear, the cap and its eviction order, rows read back as untrusted,
// and the recorder's Incognito check.

import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { DB_NAME, DB_VERSION, HISTORY_CAP, MAX_NAME_LENGTH, MIGRATIONS, HistoryStore, openHistory } from "./history-db";
import { createHistoryRecorder } from "./history-recorder";

const hash = (n: number) => n.toString(16).padStart(40, "0");
const magnet = (n: number, extra = "") => `magnet:?xt=urn:btih:${hash(n)}${extra}`;
const A = hash(0xa);
const B = hash(0xb);

async function fresh(now?: () => number): Promise<{ factory: IDBFactory; store: HistoryStore }> {
	const factory = new IDBFactory();
	const opened = await openHistory(factory);
	if (!opened) throw new Error("no history");
	// A store with a test clock on the same database.
	const store = now ? new HistoryStore(await rawDb(factory), now) : opened;
	if (now) opened.close();
	return { factory, store };
}

function rawDb(factory: IDBFactory): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const req = factory.open(DB_NAME);
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

/** Write rows as they are, around the store's validation. */
async function putRaw(factory: IDBFactory, ...rows: unknown[]): Promise<void> {
	const db = await rawDb(factory);
	const tx = db.transaction("history", "readwrite");
	for (const row of rows) tx.objectStore("history").put(row);
	await new Promise<void>((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error);
	});
	db.close();
}

const good = (n: number, over: Record<string, unknown> = {}) => ({
	v: 1,
	infoHash: hash(n),
	magnet: magnet(n),
	name: `n${n}`,
	lastOpenedAt: 1000 + n,
	lastFile: null,
	seq: 0,
	...over,
});

describe("history schema", () => {
	it("creates the store and its index at the current version", async () => {
		const { factory, store } = await fresh();
		store.close();
		expect(MIGRATIONS).toHaveLength(DB_VERSION);
		const db = await rawDb(factory);
		expect([...db.objectStoreNames]).toEqual(["history"]);
		expect(db.version).toBe(DB_VERSION);
		expect([...db.transaction("history").objectStore("history").indexNames]).toEqual(["recent"]);
		db.close();
	});

	it("recreates a database from an unknown (newer) schema version", async () => {
		const factory = new IDBFactory();
		await new Promise<void>((resolve, reject) => {
			const req = factory.open(DB_NAME, DB_VERSION + 4);
			req.onupgradeneeded = () => req.result.createObjectStore("future");
			req.onsuccess = () => {
				req.result.close();
				resolve();
			};
			req.onerror = () => reject(req.error);
		});
		const store = await openHistory(factory);
		expect(store).not.toBeNull();
		await store!.record({ infoHash: A, magnet: magnet(0xa), name: "x" });
		expect(await store!.list()).toHaveLength(1);
		store!.close();
		const db = await rawDb(factory);
		expect([...db.objectStoreNames]).toEqual(["history"]);
		expect(db.version).toBe(DB_VERSION);
		db.close();
	});

	it("recreates a database at this version without its store", async () => {
		const factory = new IDBFactory();
		await new Promise<void>((resolve, reject) => {
			const req = factory.open(DB_NAME, DB_VERSION);
			req.onupgradeneeded = () => req.result.createObjectStore("other");
			req.onsuccess = () => {
				req.result.close();
				resolve();
			};
			req.onerror = () => reject(req.error);
		});
		const store = await openHistory(factory);
		expect(await store!.list()).toEqual([]);
		store!.close();
	});

	it("is unavailable without IndexedDB", async () => {
		vi.stubGlobal("indexedDB", undefined);
		try {
			expect(await openHistory()).toBeNull();
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("record, list, search, remove, clear", () => {
	it("records an entry and lists it", async () => {
		const { store } = await fresh(() => 5000);
		await store.record({ infoHash: A, magnet: magnet(0xa, "&dn=Movie"), name: "Movie", file: 2 });
		expect(await store.list()).toEqual([{ infoHash: A, magnet: magnet(0xa, "&dn=Movie"), name: "Movie", lastOpenedAt: 5000, lastFile: 2 }]);
	});

	it("keeps one entry per info-hash, with the new magnet, name and time", async () => {
		let t = 100;
		const { store } = await fresh(() => t);
		await store.record({ infoHash: A, magnet: magnet(0xa), name: "old", file: 1 });
		t = 200;
		await store.record({ infoHash: A.toUpperCase(), magnet: magnet(0xa, "&tr=udp%3A%2F%2Ft.example%3A1"), name: "new", file: 3 });
		const [only, ...rest] = await store.list();
		expect(rest).toEqual([]);
		expect(only).toMatchObject({ infoHash: A, name: "new", lastOpenedAt: 200, lastFile: 3 });
		expect(only.magnet).toContain("tr=");
	});

	it("a record without a file keeps the known lastFile, but still counts as an open", async () => {
		let t = 100;
		const { store } = await fresh(() => t);
		await store.record({ infoHash: A, magnet: magnet(0xa), name: "m", file: 4 });
		t = 300;
		await store.record({ infoHash: A, magnet: magnet(0xa), name: "m" });
		await store.record({ infoHash: A, magnet: magnet(0xa), name: "m", file: null });
		expect(await store.list()).toMatchObject([{ lastFile: 4, lastOpenedAt: 300 }]);
		await store.record({ infoHash: A, magnet: magnet(0xa), name: "m", file: 0 });
		expect(await store.list()).toMatchObject([{ lastFile: 0 }]);
	});

	it("accepts a base32 info-hash and stores it as hex", async () => {
		const { store } = await fresh();
		// base32 of 20 zero bytes with a trailing 0x0a: 32 characters.
		const bytes = new Uint8Array(20);
		bytes[19] = 0xa;
		const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
		let bits = 0;
		let value = 0;
		let b32 = "";
		for (const byte of bytes) {
			value = (value << 8) | byte;
			bits += 8;
			while (bits >= 5) {
				b32 += alphabet[(value >>> (bits - 5)) & 31];
				bits -= 5;
			}
		}
		expect(b32).toHaveLength(32);
		await store.record({ infoHash: b32, magnet: `magnet:?xt=urn:btih:${b32}`, name: "b" });
		expect((await store.list())[0].infoHash).toBe(A);
	});

	it("lists most recent first, and equal times in the order of the calls", async () => {
		const { store } = await fresh(() => 1000);
		for (const n of [1, 2, 3]) await store.record({ infoHash: hash(n), magnet: magnet(n), name: `n${n}` });
		expect((await store.list()).map((e) => e.name)).toEqual(["n3", "n2", "n1"]);
		await store.record({ infoHash: hash(1), magnet: magnet(1), name: "n1" });
		expect((await store.list()).map((e) => e.name)).toEqual(["n1", "n3", "n2"]);
	});

	it("never orders behind an earlier call when the clock steps back", async () => {
		let t = 5000;
		const { store } = await fresh(() => t);
		await store.record({ infoHash: A, magnet: magnet(0xa), name: "a" });
		t = 10;
		await store.record({ infoHash: B, magnet: magnet(0xb), name: "b" });
		expect((await store.list()).map((e) => e.name)).toEqual(["b", "a"]);
	});

	it("searches names and info-hashes, case-insensitively, most recent first", async () => {
		let t = 1;
		const { store } = await fresh(() => t++);
		await store.record({ infoHash: hash(0xabc), magnet: magnet(0xabc), name: "Big Buck Bunny" });
		await store.record({ infoHash: hash(0xdef), magnet: magnet(0xdef), name: "Sintel" });
		await store.record({ infoHash: hash(0x123), magnet: magnet(0x123), name: "Another BUNNY" });
		expect((await store.search("bunny")).map((e) => e.name)).toEqual(["Another BUNNY", "Big Buck Bunny"]);
		expect((await store.search("  SINT ")).map((e) => e.name)).toEqual(["Sintel"]);
		expect((await store.search("ABC")).map((e) => e.name)).toEqual(["Big Buck Bunny"]);
		expect(await store.search("zzz")).toEqual([]);
		expect(await store.search("")).toHaveLength(3);
	});

	it("removes one entry and clears all", async () => {
		const { store } = await fresh();
		await store.record({ infoHash: A, magnet: magnet(0xa), name: "a" });
		await store.record({ infoHash: B, magnet: magnet(0xb), name: "b" });
		await store.remove(A.toUpperCase());
		await store.remove(hash(0xc)); // unknown: ignored
		expect((await store.list()).map((e) => e.infoHash)).toEqual([B]);
		await store.clear();
		expect(await store.list()).toEqual([]);
	});

	it("refuses bad input", async () => {
		const { store } = await fresh();
		const ok = { infoHash: A, magnet: magnet(0xa), name: "a" };
		await expect(store.record({ ...ok, magnet: "https://example.com" })).rejects.toThrow();
		await expect(store.record({ ...ok, magnet: "magnet:?xt=urn:btih:nope" })).rejects.toThrow();
		await expect(store.record({ ...ok, file: -1 })).rejects.toThrow();
		await expect(store.record({ ...ok, file: 1.5 })).rejects.toThrow();
		await expect(store.record({ ...ok, file: Number.NaN })).rejects.toThrow();
		await expect(store.remove("x")).rejects.toThrow();
		expect(await store.list()).toEqual([]);
	});

	it("keys an entry by the info-hash its magnet names on the wire", async () => {
		const { store } = await fresh();
		// A hybrid torrent opened from a magnet with only its v2 hash: the
		// session's info-hash is the v1 one, the magnet's wire hash the v2 one cut to 20 bytes.
		const v2 = "ab".repeat(32);
		const onlyV2 = `magnet:?xt=urn:btmh:1220${v2}`;
		await store.record({ infoHash: hash(0x77), magnet: onlyV2, name: "hybrid" });
		await store.record({ infoHash: "nope", magnet: magnet(0xb), name: "b" });
		expect((await store.list()).map((e) => [e.infoHash, e.name])).toEqual([
			[B, "b"],
			[v2.slice(0, 40), "hybrid"],
		]);
		store.close();
		expect(store.closed).toBe(true);
	});

	it("cuts a long name", async () => {
		const { store } = await fresh();
		await store.record({ infoHash: A, magnet: magnet(0xa), name: "x".repeat(MAX_NAME_LENGTH + 100) });
		expect((await store.list())[0].name).toHaveLength(MAX_NAME_LENGTH);
	});
});

describe("cap and eviction", () => {
	it("keeps at most HISTORY_CAP entries, the least recently opened leaving first", async () => {
		let t = 1;
		const { store } = await fresh(() => t++);
		for (let n = 1; n <= HISTORY_CAP; n++) await store.record({ infoHash: hash(n), magnet: magnet(n), name: `n${n}` });
		expect(await store.list()).toHaveLength(HISTORY_CAP);
		// Opening the oldest again protects it: the next oldest leaves.
		await store.record({ infoHash: hash(1), magnet: magnet(1), name: "n1" });
		await store.record({ infoHash: hash(HISTORY_CAP + 1), magnet: magnet(HISTORY_CAP + 1), name: "new" });
		const list = await store.list();
		expect(list).toHaveLength(HISTORY_CAP);
		expect(list[0].name).toBe("new");
		expect(list[1].infoHash).toBe(hash(1));
		expect(list.some((e) => e.infoHash === hash(2))).toBe(false);
		expect(list.some((e) => e.infoHash === hash(3))).toBe(true);
	}, 60_000);

	it("with equal times, the earlier call leaves first", async () => {
		const { store } = await fresh(() => 7);
		for (let n = 1; n <= HISTORY_CAP + 2; n++) await store.record({ infoHash: hash(n), magnet: magnet(n), name: `n${n}` });
		const names = (await store.list()).map((e) => e.name);
		expect(names).toHaveLength(HISTORY_CAP);
		expect(names[0]).toBe(`n${HISTORY_CAP + 2}`);
		expect(names).not.toContain("n1");
		expect(names).not.toContain("n2");
		expect(names).toContain("n3");
	}, 60_000);

	it("drops unreadable rows before readable ones when over the cap", async () => {
		const { factory, store } = await fresh(() => 99_999);
		const rows = [];
		for (let n = 1; n < HISTORY_CAP; n++) rows.push(good(n));
		rows.push({ infoHash: hash(0xfff), junk: true }, { infoHash: hash(0xffe), v: 9 });
		await putRaw(factory, ...rows);
		await store.record({ infoHash: hash(0xaaa), magnet: magnet(0xaaa), name: "a" });
		const list = await store.list();
		expect(list).toHaveLength(HISTORY_CAP);
		expect(list.some((e) => e.infoHash === hash(1))).toBe(true);
		// The two unreadable rows are gone from the database itself.
		const db = await rawDb(factory);
		const count = await new Promise((resolve) => {
			const req = db.transaction("history").objectStore("history").count();
			req.onsuccess = () => resolve(req.result);
		});
		db.close();
		expect(count).toBe(HISTORY_CAP);
	}, 60_000);
});

describe("rows read back are untrusted", () => {
	it("reads bad rows as missing", async () => {
		const { factory, store } = await fresh();
		const ok = good(1);
		await putRaw(
			factory,
			ok,
			good(2, { v: 2 }),
			good(3, { v: undefined }),
			good(4, { magnet: "magnet:?dn=no-hash" }),
			good(5, { magnet: magnet(6) }), // another torrent's magnet
			good(6, { magnet: 42 }),
			good(7, { name: "x".repeat(MAX_NAME_LENGTH + 1) }),
			good(8, { name: { not: "a string" } }),
			good(9, { lastFile: -1 }),
			good(10, { lastFile: "3" }),
			good(11, { lastFile: 1.5 }),
			good(12, { lastOpenedAt: "yesterday" }),
			good(13, { lastOpenedAt: Number.NaN }),
			good(14, { seq: null }),
			good(15, { infoHash: "ABCDEF".padEnd(40, "0"), magnet: `magnet:?xt=urn:btih:${"ABCDEF".padEnd(40, "0")}` }), // not canonical lowercase
			{ infoHash: hash(16), v: 1 },
			{ infoHash: hash(17) },
		);
		expect(await store.list()).toEqual([{ infoHash: ok.infoHash, magnet: ok.magnet, name: ok.name, lastOpenedAt: ok.lastOpenedAt, lastFile: null }]);
		expect(await store.search("n1")).toHaveLength(1);
	});

	it("a bad row doesn't stop a record of its info-hash", async () => {
		const { factory, store } = await fresh(() => 50);
		await putRaw(factory, good(1, { v: 7, lastFile: 9 }));
		await store.record({ infoHash: hash(1), magnet: magnet(1), name: "fresh" });
		expect(await store.list()).toMatchObject([{ name: "fresh", lastFile: null }]);
	});

	it("a bad row with the newest time doesn't set the order", async () => {
		const { factory, store } = await fresh(() => 100);
		await putRaw(factory, good(2, { v: 5, lastOpenedAt: 9_999_999 }));
		await store.record({ infoHash: A, magnet: magnet(0xa), name: "a" });
		expect(await store.list()).toMatchObject([{ infoHash: A, lastOpenedAt: 100 }]);
	});
});

describe("history recorder and Incognito", () => {
	const entry = { infoHash: A, magnet: magnet(0xa), name: "a", file: 1 };

	it("writes nothing, and opens nothing, while Incognito is on", async () => {
		const record = vi.fn(async () => {});
		const open = vi.fn(async () => ({ record }));
		const recorder = createHistoryRecorder({ incognito: () => true, store: open });
		expect(await recorder.record(entry)).toBe(false);
		expect(open).not.toHaveBeenCalled();
		expect(record).not.toHaveBeenCalled();
	});

	it("doesn't even update an existing entry while Incognito is on, and reads the switch at every call", async () => {
		const { store } = await fresh(() => 1);
		let incognito = false;
		const recorder = createHistoryRecorder({ incognito: () => incognito, store: async () => store });
		expect(await recorder.record(entry)).toBe(true);
		incognito = true;
		expect(await recorder.record({ ...entry, name: "renamed", file: 9 })).toBe(false);
		expect(await store.list()).toMatchObject([{ name: "a", lastFile: 1 }]);
		incognito = false;
		expect(await recorder.record({ ...entry, name: "renamed", file: 9 })).toBe(true);
		expect(await store.list()).toMatchObject([{ name: "renamed", lastFile: 9 }]);
	});

	it("reads the incognito preference from storage by default", async () => {
		const { store } = await fresh();
		const values = new Map<string, string>();
		vi.stubGlobal("localStorage", { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, v) });
		try {
			const recorder = createHistoryRecorder({ store: async () => store });
			values.set("mw-incognito", "on");
			expect(await recorder.record(entry)).toBe(false);
			expect(await store.list()).toEqual([]);
			values.set("mw-incognito", "off");
			expect(await recorder.record(entry)).toBe(true);
			expect(await store.list()).toHaveLength(1);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("swallows every failure", async () => {
		const failing = createHistoryRecorder({ incognito: () => false, store: async () => ({ record: async () => Promise.reject(new Error("full")) }) });
		expect(await failing.record(entry)).toBe(false);
		const throwing = createHistoryRecorder({ incognito: () => false, store: () => Promise.reject(new Error("no idb")) });
		expect(await throwing.record(entry)).toBe(false);
		const unavailable = createHistoryRecorder({ incognito: () => false, store: async () => null });
		expect(await unavailable.record(entry)).toBe(false);
		const badIncognito = createHistoryRecorder({
			incognito: () => {
				throw new Error("storage");
			},
			store: async () => null,
		});
		expect(await badIncognito.record(entry)).toBe(false);
		const { store } = await fresh();
		const invalid = createHistoryRecorder({ incognito: () => false, store: async () => store });
		expect(await invalid.record({ ...entry, magnet: "nope" })).toBe(false);
		expect(await store.list()).toEqual([]);
	});
});
