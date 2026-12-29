import { afterEach, describe, expect, it, vi } from "vitest";
import type { ListEntry, Outcome, Plugin, PluginDocument } from "@magnet-stream/search-plugin";
import { AddPlugin, MOVED_GUARD_MS, foundRows, hostOf, type AddState, type Found } from "./add-plugin";
import type { AddressFailure } from "./plugin-client";
import { PluginStore } from "./plugin-store";
import { plugin } from "./test-helpers";

type Answer = Outcome<PluginDocument, AddressFailure>;

interface Call {
	address: string;
	signal: AbortSignal;
	answer(answer: Answer): Promise<void>;
}

const A = plugin("A");
const B = plugin("B");
const found = (p: Plugin): Answer => ({ ok: true, value: { kind: "plugin", plugin: p } });
const listed = (entries: ListEntry[], unreadable = 0): Answer => ({ ok: true, value: { kind: "list", list: { name: "Examples", entries, unreadable } } });
const failed = (failure: AddressFailure): Answer => ({ ok: false, failure });
const entry = (p: Plugin): ListEntry => ({ name: p.name, address: p.address });

/** A fetch that answers when the test says, and pays no attention to the signal. */
function harness() {
	const data = new Map<string, string>();
	let full = false;
	const store = new PluginStore(
		() => ({
			getItem: (k) => data.get(k) ?? null,
			setItem: (k, v) => {
				if (full) throw new Error("quota");
				data.set(k, v);
			},
		}),
		undefined,
	);
	const calls: Call[] = [];
	const states: AddState[] = [];
	const add = new AddPlugin({
		store,
		onChange: (s) => states.push(s),
		fetch: (address, signal) =>
			new Promise<Answer>((resolve) => {
				calls.push({
					address,
					signal: signal!,
					answer: async (answer) => {
						resolve(answer);
						await new Promise((r) => setTimeout(r, 0));
					},
				});
			}),
	});
	const names = () => store.list().map((p) => p.name);
	const entries = () => (add.state.found?.kind === "list" ? add.state.found.entries : []);
	return { add, store, calls, states, names, entries, fill: () => (full = true) };
}

describe("finding", () => {
	it("starts with nothing, and contacts nothing before it is asked", () => {
		const { add, calls } = harness();
		expect(add.state).toEqual({ asked: false });
		void add.find("   ");
		expect([add.state, calls.length]).toEqual([{ asked: false }, 0]);
	});

	it("shows one plugin without adding it", async () => {
		const { add, calls, names } = harness();
		void add.find("a.example.org/manifest.json");
		expect(add.state).toEqual({ asked: true, loading: { ownComputer: false } });
		await calls[0].answer(found(A));
		expect(add.state).toEqual({ asked: true, found: { kind: "plugin", plugin: A, askedAt: A.address } });
		expect(names()).toEqual([]);
	});

	it("says when the address is this computer's", () => {
		const { add } = harness();
		void add.find("localhost:8787/manifest.json");
		expect(add.state.loading).toEqual({ ownComputer: true });
	});

	it("does nothing on a second press while loading", async () => {
		const { add, calls } = harness();
		void add.find(A.address);
		void add.find(B.address);
		expect(calls.map((c) => c.address)).toEqual([A.address]);
		await calls[0].answer(found(A));
		expect(add.state.found).toMatchObject({ plugin: A });
	});

	it("keeps the failure until the field is typed in or another Find", async () => {
		const { add, calls } = harness();
		void add.find(A.address);
		await calls[0].answer(failed({ code: "http", status: 404 }));
		expect(add.state).toEqual({ asked: true, failure: { code: "http", status: 404 } });
		add.edited();
		expect(add.state).toEqual({ asked: true, failure: undefined });
	});

	it("changes nothing with an answer that comes after the page was left", async () => {
		const { add, calls, states } = harness();
		void add.find(A.address);
		add.destroy();
		expect(calls[0].signal.aborted).toBe(true);
		const before = states.length;
		await calls[0].answer(found(A));
		expect(states.length).toBe(before);
		expect(add.state.found).toBeUndefined();
	});
});

describe("adding a single plugin", () => {
	it("adds it on the press, and closes what was found", async () => {
		const { add, calls, store } = harness();
		void add.find(A.address);
		await calls[0].answer(found(A));
		expect(add.addFound()).toEqual(A);
		expect(store.list()).toEqual([{ ...A, on: true }]);
		expect(add.state).toEqual({ asked: true });
		expect(add.addFound()).toBeUndefined();
	});

	it("remembers the address typed when it redirected", async () => {
		const { add, calls, store } = harness();
		void add.find("old.example.org/manifest.json");
		await calls[0].answer(found(A));
		add.addFound();
		expect(store.list()[0].askedAt).toBe("https://old.example.org/manifest.json");
	});

	it("does nothing for one that is installed, and leaves it as it is", async () => {
		const { add, calls, store } = harness();
		store.add(A);
		store.setOn(A.address, false);
		void add.find(A.address);
		await calls[0].answer(found(A));
		expect(add.addFound()).toBeUndefined();
		expect(store.list()[0].on).toBe(false);
	});

	it("reports a refusal of the store at the field", async () => {
		const { add, calls, fill } = harness();
		void add.find(A.address);
		await calls[0].answer(found(A));
		fill();
		expect(add.addFound()).toBeUndefined();
		expect(add.state).toMatchObject({ failure: { code: "storage_full" }, found: { plugin: A } });
	});
});

describe("adding from a list", () => {
	async function list(entries: ListEntry[]) {
		const h = harness();
		void h.add.find("https://list.example.org/list.json");
		await h.calls[0].answer(listed(entries));
		return h;
	}

	it("adds nothing and asks no entry before its own press", async () => {
		const { add, calls, names } = await list([entry(A), entry(B), { name: "Home", refused: "own_computer" }]);
		expect(calls.length).toBe(1);
		expect(names()).toEqual([]);
		void add.addEntry(1);
		expect(calls.map((c) => c.address)).toEqual(["https://list.example.org/list.json", B.address]);
		expect(names()).toEqual([]);
		await calls[1].answer(found(B));
		expect(names()).toEqual(["B"]);
		// An entry that was refused has nothing to add.
		expect(await add.addEntry(2)).toBeUndefined();
		expect(calls.length).toBe(2);
	});

	it("keeps the list, and takes one press for each entry", async () => {
		const { add, calls, entries, names } = await list([entry(A), entry(B)]);
		void add.addEntry(0);
		void add.addEntry(0);
		void add.addEntry(1);
		expect(calls.length).toBe(3);
		expect(entries().map((e) => e.adding)).toEqual([true, true]);
		await calls[2].answer(found(B));
		await calls[1].answer(found(A));
		expect(entries().map((e) => e.adding)).toEqual([false, false]);
		expect(names()).toEqual(["B", "A"]);
		expect(await add.addEntry(0)).toBeUndefined();
		expect(calls.length).toBe(3);
	});

	it("shows a failure in its entry, and tries again on the next press", async () => {
		const { add, calls, entries } = await list([entry(A)]);
		const first = add.addEntry(0);
		await calls[1].answer(failed({ code: "unreachable", ownComputer: false }));
		expect(await first).toEqual({ ok: false, failure: { code: "unreachable", ownComputer: false } });
		expect(entries()[0]).toMatchObject({ adding: false, failure: { code: "unreachable" } });
		void add.addEntry(0);
		expect(entries()[0]).toMatchObject({ adding: true, failure: undefined });
	});

	it("takes a list at an entry's address for no plugin", async () => {
		const { add, calls, names } = await list([entry(A)]);
		const adding = add.addEntry(0);
		await calls[1].answer(listed([entry(B)]));
		expect(await adding).toEqual({ ok: false, failure: { code: "not_a_plugin" } });
		expect(names()).toEqual([]);
	});

	describe("from another host than the one shown", () => {
		const moved = entry(plugin("Moved"));
		let now = 0;
		const press = async () => {
			vi.spyOn(performance, "now").mockImplementation(() => now);
			const h = await list([moved]);
			const adding = h.add.addEntry(0);
			await h.calls[1].answer(found(A));
			return { ...h, first: await adding };
		};
		afterEach(() => void vi.restoreAllMocks());

		it("isn't added on one press: the row shows the real host and says so", async () => {
			const { first, add, names, store } = await press();
			expect(first).toEqual({ ok: false, failure: { code: "other_host", host: "a.example.org" } });
			expect(names()).toEqual([]);
			expect(foundRows(add.state.found!, store.list())).toMatchObject([{ name: "Moved", host: "a.example.org", version: "1.0.0", state: "add", failure: { code: "other_host" } }]);
		});

		it("is added by the second press, as it was fetched, but not by the end of a double click", async () => {
			const { add, calls, names, store } = await press();
			now += MOVED_GUARD_MS - 1;
			expect(await add.addEntry(0)).toBeUndefined();
			expect(names()).toEqual([]);
			now += 1;
			expect(await add.addEntry(0)).toEqual({ ok: true, value: A });
			expect(calls.length).toBe(2);
			expect(store.list()).toEqual([{ ...A, on: true, askedAt: moved.address }]);
			expect(foundRows(add.state.found!, store.list())).toMatchObject([{ host: "a.example.org", state: "added" }]);
		});

		it("is known when the list is opened again: added once it is, and to be seen again if it isn't", async () => {
			const { add, calls, names } = await press();
			void add.find("https://list.example.org/list.json");
			await calls[2].answer(listed([moved]));
			now += MOVED_GUARD_MS;
			const again = add.addEntry(0);
			await calls[3].answer(found(A));
			expect(await again).toMatchObject({ failure: { code: "other_host" } });
			now += MOVED_GUARD_MS;
			await add.addEntry(0);
			void add.find("https://list.example.org/list.json");
			await calls[4].answer(listed([moved]));
			expect(await add.addEntry(0)).toBeUndefined();
			expect(names()).toEqual(["A"]);
		});

		it("is another host when only the port differs", async () => {
			const { add, calls, names } = await list([entry(A)]);
			const adding = add.addEntry(0);
			await calls[1].answer(found({ ...A, address: "https://a.example.org:8443/manifest.json" }));
			expect(await adding).toMatchObject({ failure: { host: "a.example.org:8443" } });
			expect(names()).toEqual([]);
		});
	});

	it("is added at once when it only moved on its own host", async () => {
		const { add, calls, store } = await list([entry(A)]);
		const adding = add.addEntry(0);
		await calls[1].answer(found({ ...A, address: "https://a.example.org/new/manifest.json" }));
		expect(await adding).toMatchObject({ ok: true });
		expect(store.list()).toMatchObject([{ askedAt: A.address }]);
	});

	it.each([
		["closed", (add: AddPlugin) => add.close()],
		["left", (add: AddPlugin) => add.destroy()],
		["replaced by another Find", (add: AddPlugin) => void add.find(B.address)],
	])("adds nothing once the list is %s", async (_, stop) => {
		const { add, calls, names } = await list([entry(A)]);
		const adding = add.addEntry(0);
		stop(add);
		expect(calls[1].signal.aborted).toBe(true);
		const state = add.state;
		await calls[1].answer(found(A));
		expect(await adding).toBeUndefined();
		expect(names()).toEqual([]);
		expect(add.state).toBe(state);
	});

	it("can add from a list found after another was closed", async () => {
		const { add, calls, names } = await list([entry(A)]);
		add.close();
		expect(add.state).toEqual({ asked: true });
		void add.find("https://list.example.org/list.json");
		await calls[1].answer(listed([entry(A)]));
		void add.addEntry(0);
		await calls[2].answer(found(A));
		expect(names()).toEqual(["A"]);
	});
});

describe("the rows of what was found", () => {
	const keyed = plugin("Keyed", { address: "https://keyed.example.org:8443/a-secret-key/manifest.json?token=also-secret", description: "Films." });

	it("shows of an address its host and nothing else", () => {
		expect(hostOf(keyed.address)).toBe("keyed.example.org:8443");
		expect(hostOf("http://[::1]:8787/manifest.json")).toBe("[::1]:8787");
		const rows = foundRows({ kind: "plugin", plugin: keyed, askedAt: keyed.address }, []);
		expect(rows).toStrictEqual([{ name: "Keyed", description: "Films.", version: "1.0.0", host: "keyed.example.org:8443", state: "add" }]);
		expect(JSON.stringify(rows)).not.toContain("secret");
	});

	it("says which are installed, by their own address or the one asked for", () => {
		const installed = [{ ...A, on: false, askedAt: "https://old.example.org/manifest.json" }];
		const found: Found = {
			kind: "list",
			name: "Examples",
			unreadable: 0,
			entries: [
				{ ...entry(A), adding: false },
				{ name: "Old", address: "https://old.example.org/manifest.json", adding: false },
				{ ...entry(B), adding: true },
				{ ...entry(B), adding: false, failure: { code: "http", status: 404 } },
				{ name: "Home", refused: "own_computer", adding: false },
			],
		};
		expect(foundRows(found, installed).map((r) => [r.state, r.host, r.version, r.failure?.code])).toEqual([
			["added", "a.example.org", "1.0.0", undefined],
			// The host is the installed plugin's: where searches go.
			["added", "a.example.org", "1.0.0", undefined],
			["adding", "b.example.org", undefined, undefined],
			["add", "b.example.org", undefined, "http"],
			["refused", undefined, undefined, "own_computer"],
		]);
		expect(foundRows({ kind: "plugin", plugin: A, askedAt: A.address }, installed)[0].state).toBe("added");
	});
});
