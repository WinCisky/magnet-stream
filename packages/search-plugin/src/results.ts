import { magnetUri, parseMagnet } from "@magnet-stream/engine/magnet";
import { MAX_NEXT_LENGTH, MAX_REF_LENGTH, MAX_RESULTS_PER_PAGE, MAX_TITLE_LENGTH, RESULTS_SCHEMA } from "./limits.ts";
import { cleanText, isRecord, label, opaque } from "./text.ts";

export interface ResultFacts {
	title: string;
	size?: number;
	seeders?: number;
	leechers?: number;
	/** As the plugin wrote it: a date without a time has to stay one. */
	published?: string;
}

export type SearchResult = ResultFacts & ({ magnet: string; ref?: undefined } | { ref: string; magnet?: undefined });

export interface ResultsPage {
	results: SearchResult[];
	next?: string;
	/** How many results broke a rule. */
	dropped: number;
}

/** Undefined when the document itself is wrong. `canResolve`: whether the manifest has a `resolve`. */
export function parseResults(json: unknown, canResolve: boolean): ResultsPage | undefined {
	if (!isRecord(json) || json.schema !== RESULTS_SCHEMA) return undefined;
	if (!Array.isArray(json.results) || json.results.length > MAX_RESULTS_PER_PAGE) return undefined;
	const results = json.results.map((result) => parseResult(result, canResolve)).filter((result) => result !== undefined);
	const next = opaque(json.next, MAX_NEXT_LENGTH);
	return { results, ...(next === undefined ? {} : { next }), dropped: json.results.length - results.length };
}

/** The magnet of a resolve answer, or undefined. */
export function parseResolved(json: unknown): string | undefined {
	return isRecord(json) && typeof json.magnet === "string" ? rebuildMagnet(json.magnet) : undefined;
}

function parseResult(json: unknown, canResolve: boolean): SearchResult | undefined {
	if (!isRecord(json)) return undefined;
	const title = label(json.title, MAX_TITLE_LENGTH);
	if (!title) return undefined;
	const facts: ResultFacts = { title };
	for (const field of ["size", "seeders", "leechers"] as const) {
		const value = json[field];
		if (value === undefined) continue;
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return undefined;
		facts[field] = value + 0; // -0 becomes 0
	}
	if (json.published !== undefined) {
		if (typeof json.published !== "string" || !isDate(json.published)) return undefined;
		facts.published = json.published;
	}
	if (json.magnet !== undefined) {
		if (json.ref !== undefined || typeof json.magnet !== "string") return undefined;
		const magnet = rebuildMagnet(json.magnet, title);
		return magnet === undefined ? undefined : { ...facts, magnet };
	}
	const ref = canResolve ? opaque(json.ref, MAX_REF_LENGTH) : undefined;
	return ref === undefined ? undefined : { ...facts, ref };
}

/** Only what we know of a magnet is kept, so its peer addresses (`x.pe`) are gone. */
function rebuildMagnet(text: string, name?: string): string | undefined {
	try {
		const magnet = parseMagnet(text);
		return magnetUri({ ...magnet, name: name ?? cleanText(magnet.name ?? "") });
	} catch {
		return undefined;
	}
}

const DATE = /^(\d{4}-\d\d-\d\d)(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/;

function isDate(text: string): boolean {
	const day = DATE.exec(text)?.[1];
	if (day === undefined) return false;
	// Some browsers read 30 February as 1 March.
	const time = Date.parse(`${day}T00:00:00Z`);
	return Number.isFinite(time) && new Date(time).toISOString().startsWith(day);
}
