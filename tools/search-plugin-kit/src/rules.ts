/*
 * Which rule an answer breaks. packages/search-plugin says whether it is accepted; here one field at a
 * time is put beside good ones and asked again, so that no rule is written twice.
 */
import {
	MAX_DESCRIPTION_LENGTH,
	MAX_NAME_LENGTH,
	MAX_NEXT_LENGTH,
	MAX_REF_LENGTH,
	MAX_TITLE_LENGTH,
	MAX_VERSION_LENGTH,
	PLUGIN_SCHEMA,
	RESULTS_SCHEMA,
	parseDocument,
	parseResults,
} from "@magnet-stream/search-plugin";

const unknown = "leave it out when you don't know it";
const RESULT_RULES: Record<string, string> = {
	title: `"title" must be visible text of 1 to ${MAX_TITLE_LENGTH} characters`,
	size: `"size" must be a whole number of bytes, from 0; ${unknown}`,
	seeders: `"seeders" must be a whole number, from 0; ${unknown}`,
	leechers: `"leechers" must be a whole number, from 0; ${unknown}`,
	published: `"published" must be a date like 2008-05-30, or a date and time with its zone like 2008-05-30T18:00:00Z; ${unknown}`,
};

const MANIFEST_RULES: Record<string, string> = {
	id: '"id" must be 3 to 64 characters among a-z, 0-9, "." and "-"',
	name: `"name" must be visible text of 1 to ${MAX_NAME_LENGTH} characters`,
	version: `"version" must be visible text of 1 to ${MAX_VERSION_LENGTH} characters`,
	description: `"description" must be text of at most ${MAX_DESCRIPTION_LENGTH} characters`,
	search: '"search" must be a URL',
	resolve: '"resolve" must be a URL, or left out',
};

const GOOD_MAGNET = `magnet:?xt=urn:btih:${"0".repeat(40)}`;

function accepts(result: unknown, canResolve: boolean): boolean {
	return parseResults({ schema: RESULTS_SCHEMA, results: [result] }, canResolve)?.results.length === 1;
}

function ruleBroken(result: unknown, canResolve: boolean): string | undefined {
	if (accepts(result, canResolve)) return undefined;
	if (typeof result !== "object" || result === null || Array.isArray(result)) return "a result must be an object";
	const given = result as Record<string, unknown>;
	const good = { title: "x", magnet: GOOD_MAGNET };
	for (const [field, rule] of Object.entries(RESULT_RULES)) {
		if ((field === "title" || given[field] !== undefined) && !accepts({ ...good, [field]: given[field] }, canResolve)) return rule;
	}
	const { magnet, ref } = given;
	if (magnet !== undefined && ref !== undefined) return 'a result has "magnet" or "ref", not both';
	if (magnet !== undefined) return '"magnet" must be a magnet link of at most 8192 characters, with a urn:btih: (40 hex digits or 32 base32 characters) or urn:btmh: info-hash';
	if (ref === undefined) return 'a result needs "magnet" or "ref"';
	if (!canResolve) return 'a result with a "ref" needs a "resolve"';
	return `"ref" must be text of 1 to ${MAX_REF_LENGTH} characters`;
}

export function plural(count: number, noun: string, many = `${noun}s`): string {
	return `${count} ${count === 1 ? noun : many}`;
}

/** One line per rule broken, with how many results and where the first is. Never their titles. */
export function describeDropped(results: readonly unknown[], canResolve: boolean): string | undefined {
	const broken = new Map<string, { count: number; first: number }>();
	results.forEach((result, i) => {
		const rule = ruleBroken(result, canResolve);
		if (rule === undefined) return;
		const seen = broken.get(rule);
		if (seen) seen.count++;
		else broken.set(rule, { count: 1, first: i });
	});
	if (broken.size === 0) return undefined;
	const total = [...broken.values()].reduce((sum, { count }) => sum + count, 0);
	const lines = [...broken].map(([rule, { count, first }]) => `${rule} (${plural(count, "result")}, such as results[${first}])`);
	return `the site drops ${total} of ${plural(results.length, "result")}: ${lines.join("; ")}`;
}

export function nextProblem(next: unknown): string | undefined {
	if (next === undefined || parseResults({ schema: RESULTS_SCHEMA, results: [], next }, false)?.next !== undefined) return undefined;
	return `"next" must be text of 1 to ${MAX_NEXT_LENGTH} characters (a page number is String(page)): the site ignores this one and shows no further page`;
}

/** What is wrong with the fields of a manifest the site refused, or would. Empty when nothing is. */
export function manifestProblems(manifest: Record<string, unknown>, address: string): string[] {
	const good = { schema: PLUGIN_SCHEMA, id: "org.example.good", name: "Good", version: "1", search: "search" };
	return Object.entries(MANIFEST_RULES).flatMap(([field, rule]) => {
		const outcome = parseDocument({ ...good, [field]: manifest[field] }, address);
		if (outcome.ok) return [];
		return outcome.failure.code === "other_origin" ? [`"${field}" must be on the same scheme, host and port as the manifest`] : [rule];
	});
}
