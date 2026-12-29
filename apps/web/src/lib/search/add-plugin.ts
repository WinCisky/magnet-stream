/** Adding by address (docs/design.md § 5.7): what was asked, what was found, and what the user added from it. */
import { isOwnComputer, parseAddress, type ListEntry, type Outcome, type Plugin } from "@magnet-stream/search-plugin";
import { fetchDocument, type AddressFailure } from "./plugin-client";
import type { InstalledPlugin, PluginStore, StoreRefusal } from "./plugin-store";

/** `other_host`: not added yet, because it is on another host than the one the list named. */
export type AddFailure = AddressFailure | StoreRefusal | { code: "other_host"; host: string };

export type FoundEntry = ListEntry & {
	adding: boolean;
	failure?: AddFailure;
	/** What was fetched from another host than the one shown, for the user to see before the press that adds it. */
	moved?: { plugin: Plugin; since: number };
};

/** A press sooner than this after the host has changed is the end of a double click. */
export const MOVED_GUARD_MS = 400;

export type Found =
	| { kind: "plugin"; plugin: Plugin; askedAt: string }
	| { kind: "list"; name: string; entries: FoundEntry[]; unreadable: number };

export interface AddState {
	/** A Find was pressed: the line under the field has its place from then on. */
	asked: boolean;
	loading?: { ownComputer: boolean };
	/** Of the address field. */
	failure?: AddFailure;
	found?: Found;
}

/** The installed plugin behind an address, whether it is its own or one that redirects to it. */
export function installedAt(address: string, installed: readonly InstalledPlugin[]): InstalledPlugin | undefined {
	return installed.find((p) => p.address === address) ?? installed.find((p) => p.askedAt === address);
}

/** Of an address, all that is ever shown: the rest may hold a key. */
export function hostOf(address: string): string {
	return new URL(address).host;
}

/** A row of what was found. */
export interface FoundRow {
	name: string;
	description?: string;
	/** Of the plugin once it is installed or known to be elsewhere, else of the address named. A refused entry has none. */
	host?: string;
	version?: string;
	state: "add" | "adding" | "added" | "refused";
	failure?: AddFailure;
}

export function foundRows(found: Found, installed: readonly InstalledPlugin[]): FoundRow[] {
	if (found.kind === "plugin") {
		const { address, name, description, version } = found.plugin;
		return [{ name, description, version, host: hostOf(address), state: installedAt(address, installed) ? "added" : "add" }];
	}
	return found.entries.map((entry) => {
		const { name, description } = entry;
		if (entry.address === undefined) return { name, description, state: "refused", failure: { code: entry.refused } };
		const there = installedAt(entry.address, installed);
		if (there) return { name, description, version: there.version, host: hostOf(there.address), state: "added" };
		const moved = entry.moved?.plugin;
		return { name, description, version: moved?.version, host: hostOf(moved?.address ?? entry.address), state: entry.adding ? "adding" : "add", failure: entry.failure };
	});
}

export interface AddPluginOptions {
	store: Pick<PluginStore, "add" | "list">;
	onChange: (state: AddState) => void;
	fetch?: typeof fetchDocument;
}

/** Nothing is contacted before `find` or `addEntry`, and nothing is added before `addFound` or `addEntry`. */
export class AddPlugin {
	state: AddState = { asked: false };
	private readonly options: AddPluginOptions;
	private readonly fetch: typeof fetchDocument;
	private finding = new AbortController();
	/** For the entries of the list shown. */
	private adding = new AbortController();

	constructor(options: AddPluginOptions) {
		this.options = options;
		this.fetch = options.fetch ?? fetchDocument;
	}

	/** Does nothing while the last one is still loading. */
	async find(typed: string): Promise<void> {
		if (this.state.loading || typed.trim() === "") return;
		this.adding.abort();
		this.finding = new AbortController();
		const { signal } = this.finding;
		const address = parseAddress(typed);
		this.set({ asked: true, loading: { ownComputer: address.ok && isOwnComputer(address.value) } });
		const answer = await unlessAborted(this.fetch(typed, signal), signal);
		if (!answer) return;
		if (!answer.ok) return this.set({ asked: true, failure: answer.failure });
		const document = answer.value;
		const found: Found =
			document.kind === "plugin"
				? { kind: "plugin", plugin: document.plugin, askedAt: address.ok ? address.value : document.plugin.address }
				: { kind: "list", name: document.list.name, unreadable: document.list.unreadable, entries: document.list.entries.map((e) => ({ ...e, adding: false })) };
		this.set({ asked: true, found });
	}

	/** Adds the single plugin found, which closes what was found. The plugin when it was added. */
	addFound(): Plugin | undefined {
		const { found } = this.state;
		if (found?.kind !== "plugin" || installedAt(found.plugin.address, this.options.store.list())) return undefined;
		const refusal = this.options.store.add(found.plugin, found.askedAt);
		this.set(refusal ? { ...this.state, failure: refusal } : { asked: true });
		return refusal ? undefined : found.plugin;
	}

	/**
	 * Fetches the manifest of a list's entry and adds it, unless it is on another host than the one shown:
	 * then the next call adds it. Undefined when there was nothing to do, or it was given up.
	 */
	async addEntry(index: number): Promise<Outcome<Plugin, AddFailure> | undefined> {
		const entry = this.entry(index);
		if (!entry?.address || entry.adding || installedAt(entry.address, this.options.store.list())) return undefined;
		if (entry.moved) return performance.now() - entry.moved.since < MOVED_GUARD_MS ? undefined : this.addTo(index, entry.moved.plugin, entry.address);
		if (this.adding.signal.aborted) this.adding = new AbortController();
		const { signal } = this.adding;
		this.setEntry(index, { adding: true, failure: undefined });
		const answer = await unlessAborted(this.fetch(entry.address, signal), signal);
		if (!answer) return undefined;
		if (!answer.ok) return this.settle(index, answer);
		if (answer.value.kind !== "plugin") return this.settle(index, { ok: false, failure: { code: "not_a_plugin" } });
		const { plugin } = answer.value;
		const host = hostOf(plugin.address);
		if (host === hostOf(entry.address)) return this.addTo(index, plugin, entry.address);
		return this.settle(index, { ok: false, failure: { code: "other_host", host } }, { plugin, since: performance.now() });
	}

	/** Typing clears the error. */
	edited(): void {
		if (this.state.failure) this.set({ ...this.state, failure: undefined });
	}

	/** Closes what was found, and gives up what it was adding. */
	close(): void {
		this.adding.abort();
		this.set({ asked: this.state.asked, loading: this.state.loading });
	}

	/** Leaving the page. Nothing changes afterwards. */
	destroy(): void {
		this.finding.abort();
		this.adding.abort();
	}

	private addTo(index: number, plugin: Plugin, askedAt: string): Outcome<Plugin, AddFailure> {
		const refusal = this.options.store.add(plugin, askedAt);
		return this.settle(index, refusal ? { ok: false, failure: refusal } : { ok: true, value: plugin });
	}

	private settle(index: number, outcome: Outcome<Plugin, AddFailure>, moved?: FoundEntry["moved"]): Outcome<Plugin, AddFailure> {
		this.setEntry(index, { adding: false, failure: outcome.ok ? undefined : outcome.failure, moved });
		return outcome;
	}

	private entry(index: number): FoundEntry | undefined {
		return this.state.found?.kind === "list" ? this.state.found.entries[index] : undefined;
	}

	private setEntry(index: number, change: Pick<FoundEntry, "adding" | "failure" | "moved">): void {
		const { found } = this.state;
		if (found?.kind !== "list") return;
		const entries = found.entries.map((e, i) => (i === index ? { ...e, ...change } : e));
		this.set({ ...this.state, found: { ...found, entries } });
	}

	private set(state: AddState): void {
		this.state = state;
		this.options.onChange(state);
	}
}

/** Undefined once given up: an answer that comes later, even a good one, changes nothing. */
async function unlessAborted<T>(answer: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
	try {
		const value = await answer;
		return signal.aborted ? undefined : value;
	} catch (e) {
		if (signal.aborted) return undefined;
		throw e;
	}
}
