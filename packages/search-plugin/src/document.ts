import { checkAddress, toUrl, type AddressRefusal } from "./address.ts";
import { LIST_SCHEMA, MAX_DESCRIPTION_LENGTH, MAX_LISTED_PLUGINS, MAX_NAME_LENGTH, MAX_VERSION_LENGTH, PLUGIN_SCHEMA } from "./limits.ts";
import { cleanText, isRecord, label, length, type Outcome } from "./text.ts";

export interface Plugin {
	/** Where its manifest is. It may hold a key: only its host is ever shown. */
	address: string;
	id: string;
	name: string;
	version: string;
	description?: string;
	search: string;
	resolve?: string;
}

export type ListEntry = { name: string; description?: string } & ({ address: string; refused?: undefined } | { address?: undefined; refused: AddressRefusal });

export interface PluginList {
	name: string;
	entries: ListEntry[];
	/** Entries without a usable name or description. */
	unreadable: number;
}

export type PluginDocument = { kind: "plugin"; plugin: Plugin } | { kind: "list"; list: PluginList };

export type DocumentRefusal =
	| { code: AddressRefusal | "not_a_plugin" | "newer_version" | "other_origin" }
	| { code: "invalid"; document: "plugin" | "list" };

/** `address` is where the document came from, redirects included. */
export function parseDocument(json: unknown, address: string): Outcome<PluginDocument, DocumentRefusal> {
	const refuse = (failure: DocumentRefusal) => ({ ok: false, failure }) as const;
	const checked = checkAddress(address, { ownComputer: true });
	if (!checked.ok) return refuse({ code: checked.failure });
	if (!isRecord(json) || typeof json.schema !== "string") return refuse({ code: "not_a_plugin" });
	if (json.schema === PLUGIN_SCHEMA) {
		const plugin = parseManifest(json, checked.value);
		return typeof plugin === "string"
			? refuse(plugin === "invalid" ? { code: plugin, document: "plugin" } : { code: plugin })
			: { ok: true, value: { kind: "plugin", plugin } };
	}
	if (json.schema === LIST_SCHEMA) {
		const list = parseList(json, checked.value);
		return list ? { ok: true, value: { kind: "list", list } } : refuse({ code: "invalid", document: "list" });
	}
	const version = /^magnet-stream\.search-(?:plugin|list)\/([1-9]\d{0,8})$/.exec(json.schema);
	return refuse({ code: version ? "newer_version" : "not_a_plugin" });
}

function parseManifest(json: Record<string, unknown>, address: string): Plugin | "invalid" | "other_origin" {
	const { id } = json;
	const name = label(json.name, MAX_NAME_LENGTH);
	const version = label(json.version, MAX_VERSION_LENGTH);
	const description = parseDescription(json.description);
	if (typeof id !== "string" || !/^[a-z0-9.-]{3,64}$/.test(id) || !name || !version || description === undefined) return "invalid";
	const search = endpoint(json.search, address);
	if (!search.ok) return search.failure;
	const resolve = json.resolve === undefined ? undefined : endpoint(json.resolve, address);
	if (resolve && !resolve.ok) return resolve.failure;
	return {
		address,
		id,
		name,
		version,
		...(description ? { description } : {}),
		search: search.value,
		...(resolve ? { resolve: resolve.value } : {}),
	};
}

function endpoint(value: unknown, address: string): Outcome<string, "invalid" | "other_origin"> {
	const url = typeof value === "string" ? toUrl(value, address) : undefined;
	const own = toUrl(address);
	if (!url || !own) return { ok: false, failure: "invalid" };
	// Not `origin`: a blob: URL has the origin of the address inside it.
	if (url.protocol !== own.protocol || url.host !== own.host) return { ok: false, failure: "other_origin" };
	if (url.username !== "" || url.password !== "") return { ok: false, failure: "invalid" };
	url.hash = "";
	return { ok: true, value: url.href };
}

function parseList(json: Record<string, unknown>, address: string): PluginList | undefined {
	const name = label(json.name, MAX_NAME_LENGTH);
	const { plugins } = json;
	if (!name || !Array.isArray(plugins) || plugins.length < 1 || plugins.length > MAX_LISTED_PLUGINS) return undefined;
	const entries = plugins.map((entry) => parseEntry(entry, address)).filter((entry) => entry !== undefined);
	return { name, entries, unreadable: plugins.length - entries.length };
}

function parseEntry(json: unknown, base: string): ListEntry | undefined {
	if (!isRecord(json)) return undefined;
	const name = label(json.name, MAX_NAME_LENGTH);
	const description = parseDescription(json.description);
	if (!name || description === undefined) return undefined;
	const shown = { name, ...(description ? { description } : {}) };
	if (typeof json.manifest !== "string") return { ...shown, refused: "not_an_address" };
	const address = checkAddress(json.manifest, { ownComputer: false, base });
	return address.ok ? { ...shown, address: address.value } : { ...shown, refused: address.failure };
}

/** "" when there is none, undefined when it breaks its rule. */
function parseDescription(value: unknown): string | undefined {
	if (value === undefined) return "";
	if (typeof value !== "string") return undefined;
	const text = cleanText(value);
	return length(text) <= MAX_DESCRIPTION_LENGTH ? text : undefined;
}
