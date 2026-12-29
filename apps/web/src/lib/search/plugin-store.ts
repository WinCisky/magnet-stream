import { MAX_INSTALLED_PLUGINS, MAX_MANIFEST_BYTES, PLUGIN_SCHEMA, checkAddress, parseDocument, type Plugin } from "@magnet-stream/search-plugin";

export const STORAGE_KEY = "mw-search-plugins";
const VERSION = 1;
/** More than this was not written here. */
const MAX_STORED_LENGTH = MAX_INSTALLED_PLUGINS * 2 * MAX_MANIFEST_BYTES;

export interface InstalledPlugin extends Plugin {
	on: boolean;
	/** Where it was asked for, when redirects led elsewhere: what a list that names it knows it by. */
	askedAt?: string;
}

/** Why a change wasn't made. The words are in docs/design.md § 5.8. */
export interface StoreRefusal {
	code: "too_many" | "storage_full";
}

type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;

/** The plugins the user added, in that order, each known by its address. */
export class PluginStore {
	/** False when the browser keeps nothing for this site: plugins then last as long as the page. */
	readonly kept: boolean;
	private readonly storage: Storage | undefined;
	private readonly tabs: EventTarget | undefined;
	private memory: string | null = null;
	private readonly listeners = new Set<() => void>();

	constructor(storage: () => Storage | undefined = () => globalThis.localStorage, tabs: EventTarget | undefined = globalThis.window) {
		this.storage = usable(storage);
		this.kept = this.storage !== undefined;
		this.tabs = tabs;
	}

	list(): InstalledPlugin[] {
		try {
			return parseStored(this.storage ? this.storage.getItem(STORAGE_KEY) : this.memory);
		} catch {
			return [];
		}
	}

	/** Turned on at once. A plugin already there is updated, in its place. */
	add(plugin: Plugin, askedAt?: string): StoreRefusal | null {
		const plugins = this.list();
		const at = plugins.findIndex((p) => p.address === plugin.address);
		const other = askedAt === plugin.address ? undefined : askedAt;
		const kept = other ?? plugins[at]?.askedAt;
		const added = { ...plugin, on: true, ...(kept === undefined ? {} : { askedAt: kept }) };
		if (at >= 0) plugins[at] = added;
		else if (plugins.length >= MAX_INSTALLED_PLUGINS) return { code: "too_many" };
		else plugins.push(added);
		return this.write(plugins);
	}

	remove(address: string): StoreRefusal | null {
		return this.write(this.list().filter((p) => p.address !== address));
	}

	setOn(address: string, on: boolean): StoreRefusal | null {
		return this.write(this.list().map((p) => (p.address === address ? { ...p, on } : p)));
	}

	/** Also called when another tab changes the plugins. */
	onChange(listener: () => void): () => void {
		if (this.listeners.size === 0) this.tabs?.addEventListener("storage", this.onStorage);
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
			if (this.listeners.size === 0) this.tabs?.removeEventListener("storage", this.onStorage);
		};
	}

	private readonly onStorage = (event: Event): void => {
		// The key is null when everything was cleared.
		const { key } = event as StorageEvent;
		if (key === STORAGE_KEY || key === null) this.announce();
	};

	private write(plugins: InstalledPlugin[]): StoreRefusal | null {
		const text = JSON.stringify({ v: VERSION, plugins: plugins.map((p) => ({ schema: PLUGIN_SCHEMA, ...p })) });
		if (text.length > MAX_STORED_LENGTH) return { code: "storage_full" };
		try {
			if (this.storage) this.storage.setItem(STORAGE_KEY, text);
			else this.memory = text;
		} catch {
			return { code: "storage_full" };
		}
		this.announce();
		return null;
	}

	private announce(): void {
		for (const listener of [...this.listeners]) {
			try {
				listener();
			} catch {
			}
		}
	}
}

function usable(storage: () => Storage | undefined): Storage | undefined {
	try {
		const found = storage();
		found?.getItem(STORAGE_KEY);
		return found;
	} catch {
		return undefined;
	}
}

/** A stored record is a manifest with two more fields, and is checked like one. */
function parseStored(text: string | null): InstalledPlugin[] {
	if (text === null || text.length > MAX_STORED_LENGTH) return [];
	const stored = JSON.parse(text) as { v?: unknown; plugins?: unknown } | null;
	if (stored?.v !== VERSION || !Array.isArray(stored.plugins)) return [];
	const plugins = new Map<string, InstalledPlugin>();
	for (const record of stored.plugins as ({ address?: unknown; on?: unknown; askedAt?: unknown } | null)[]) {
		if (typeof record?.address !== "string" || typeof record.on !== "boolean") continue;
		const parsed = parseDocument(record, record.address);
		if (!parsed.ok || parsed.value.kind !== "plugin" || plugins.has(parsed.value.plugin.address)) continue;
		const { askedAt } = record;
		const alias = typeof askedAt === "string" && checkAddress(askedAt, { ownComputer: true }).ok ? { askedAt } : {};
		plugins.set(parsed.value.plugin.address, { ...parsed.value.plugin, on: record.on, ...alias });
		if (plugins.size === MAX_INSTALLED_PLUGINS) break;
	}
	return [...plugins.values()];
}

export const pluginStore = new PluginStore();
