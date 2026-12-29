import { describe, expect, it } from "vitest";
import { PLUGIN_SCHEMA } from "@magnet-stream/search-plugin";
import { PluginStore, STORAGE_KEY } from "./plugin-store";
import { plugin } from "./test-helpers";

function memory(initial?: string) {
	const data = new Map<string, string>(initial === undefined ? [] : [[STORAGE_KEY, initial]]);
	return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), data };
}
const on = (storage: ReturnType<typeof memory>, tabs?: EventTarget) => new PluginStore(() => storage, tabs);
const stored = (records: unknown, v: unknown = 1) => on(memory(JSON.stringify({ v, plugins: records }))).list();
const A = plugin("A", { description: "Films." });
const B = plugin("B", { resolve: undefined });
const record = (fields: Record<string, unknown> = {}) => ({ schema: PLUGIN_SCHEMA, ...A, on: true, ...fields });

describe("the plugin store", () => {
	it("keeps plugins in the order they were added, on at once, across visits", () => {
		const storage = memory();
		const store = on(storage);
		expect([store.list(), store.kept]).toEqual([[], true]);
		expect(store.add(A)).toBeNull();
		expect(store.add(B)).toBeNull();
		expect(store.setOn(A.address, false)).toBeNull();
		const { resolve: _, ...b } = B;
		expect(on(storage).list()).toEqual([
			{ ...A, on: false },
			{ ...b, on: true },
		]);
		store.setOn(B.address, false);
		expect(store.list().some((p) => p.on)).toBe(false);
		store.remove(A.address);
		expect(on(storage).list().map((p) => p.name)).toEqual(["B"]);
	});

	it("updates a plugin that is added again, in its place", () => {
		const store = on(memory());
		store.add(A);
		store.add(B);
		store.setOn(A.address, false);
		store.add({ ...A, version: "2.0.0" });
		expect(store.list().map((p) => [p.name, p.version, p.on])).toEqual([
			["A", "2.0.0", true],
			["B", "1.0.0", true],
		]);
	});

	it("remembers where a redirected plugin was asked for", () => {
		const storage = memory();
		const store = on(storage);
		const asked = "https://list.example.org/a.json";
		store.add(A, asked);
		store.add(B, B.address);
		expect(on(storage).list().map((p) => p.askedAt)).toEqual([asked, undefined]);
		// Added again by its own address, it is still known by the other.
		store.add({ ...A, version: "2" });
		expect(on(storage).list()[0]).toMatchObject({ version: "2", askedAt: asked });
		expect(stored([record({ askedAt: "not an address" })])[0]).not.toHaveProperty("askedAt");
		expect(stored([record({ askedAt: 3 })])[0]).not.toHaveProperty("askedAt");
	});

	it("keeps apart two plugins with the same id and name: only the address tells one", () => {
		const store = on(memory());
		store.add(A);
		store.add({ ...B, id: A.id, name: A.name });
		store.setOn(B.address, false);
		expect(store.list().map((p) => [p.address, p.on])).toEqual([[A.address, true], [B.address, false]]);
	});

	it("takes 20 plugins", () => {
		const store = on(memory());
		for (let i = 0; i < 20; i++) expect(store.add(plugin(`P${i}`))).toBeNull();
		expect(store.add(A)).toEqual({ code: "too_many" });
		expect(store.add(plugin("P3", { version: "2" }))).toBeNull();
		expect(store.list()).toHaveLength(20);
	});

	it("reports what it couldn't write, and changes nothing", () => {
		const storage = memory();
		const store = on(storage);
		store.add(A);
		let calls = 0;
		store.onChange(() => calls++);
		storage.setItem = () => {
			throw new DOMException("full", "QuotaExceededError");
		};
		expect(store.add(B)).toEqual({ code: "storage_full" });
		expect(store.setOn(A.address, false)).toEqual({ code: "storage_full" });
		expect(store.list()).toEqual([{ ...A, on: true }]);
		expect(calls).toBe(0);
	});

	it("works for the visit when the browser keeps nothing", () => {
		for (const storage of [
			() => undefined,
			() => {
				throw new DOMException("denied", "SecurityError");
			},
		]) {
			const store = new PluginStore(storage);
			expect(store.kept).toBe(false);
			expect(store.add(A)).toBeNull();
			expect(store.list()).toEqual([{ ...A, on: true }]);
		}
	});

	it("reads anything it didn't write as no plugins", () => {
		for (const text of ["", "{", "null", "1", '"x"', "[]", "{}", '{"v":1}', '{"v":1,"plugins":{}}', '{"v":1,"plugins":[null,1,"x",[]]}']) {
			expect(on(memory(text)).list(), text).toEqual([]);
		}
		expect(stored([record()])).toHaveLength(1);
		expect(stored([record()], 2)).toEqual([]);
		expect(stored([record()], "1")).toEqual([]);
		expect(on(memory(JSON.stringify({ v: 1, plugins: [record()], x: "x".repeat(3_000_000) }))).list()).toEqual([]);
	});

	it("skips the records that break a rule, and keeps the others", () => {
		const good = record({ address: B.address, search: "https://b.example.org/search", resolve: undefined });
		for (const bad of [
			{ schema: "magnet-stream.search-plugin/2" },
			{ schema: undefined },
			{ address: undefined },
			{ address: "http://a.example.org/manifest.json" },
			{ address: "https://192.168.1.1/manifest.json", search: "https://192.168.1.1/search", resolve: undefined },
			{ search: "https://evil.example.org/search" },
			{ resolve: "https://evil.example.org/resolve" },
			{ name: "" },
			{ id: "../x" },
			{ on: undefined },
			{ on: "yes" },
		]) expect(stored([record(bad), good]).map((p) => p.address), JSON.stringify(bad)).toEqual([B.address]);
		expect(stored([record(), record({ on: false })])).toEqual([{ ...A, on: true }]);
		const many = Array.from({ length: 30 }, (_, i) => ({ schema: PLUGIN_SCHEMA, ...plugin(`P${i}`), on: true }));
		expect(stored(many)).toHaveLength(20);
	});

	it("tells its listeners, for its own changes and for another tab's", () => {
		const tabs = new EventTarget();
		const store = on(memory(), tabs);
		const seen: string[] = [];
		const offBad = store.onChange(() => {
			throw new Error("listener");
		});
		const off = store.onChange(() => seen.push("changed"));
		const otherTab = (key: string | null) => tabs.dispatchEvent(Object.assign(new Event("storage"), { key }));
		store.add(A);
		expect(seen).toHaveLength(1);
		otherTab(STORAGE_KEY);
		otherTab(null);
		expect(seen).toHaveLength(3);
		otherTab("mw-incognito");
		expect(seen).toHaveLength(3);
		off();
		offBad();
		otherTab(STORAGE_KEY);
		store.remove(A.address);
		expect(seen).toHaveLength(3);
	});
});
