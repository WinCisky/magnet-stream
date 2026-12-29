/*
 * The checker: asks a published plugin what the site would ask, and says what the site would refuse.
 * Node doesn't enforce CORS, so every answer's headers are looked at here.
 */
import { decodeBencode } from "@magnet-stream/engine/bencode";
import { parseTorrentFile } from "@magnet-stream/engine/torrent-file";
import {
	DOCUMENT_TIMEOUT_S,
	MAX_LIST_BYTES,
	MAX_MANIFEST_BYTES,
	MAX_RESOLVED_BYTES,
	MAX_RESULTS_BYTES,
	MAX_RESULTS_PER_PAGE,
	RESOLVE_TIMEOUT_S,
	RESULTS_SCHEMA,
	SEARCH_TIMEOUT_S,
	checkAddress,
	cleanQuery,
	isOwnComputer,
	parseAddress,
	parseDocument,
	parseResolved,
	parseResults,
	toCopy,
	type AddressRefusal,
	type DocumentRefusal,
	type Plugin,
	type PluginList,
	type ResultsPage,
} from "@magnet-stream/search-plugin";
import { describeDropped, manifestProblems, nextProblem, plural } from "./rules.ts";

export const DEFAULT_QUERY = "big buck bunny";
/** Quotes, brackets and accents, and words no index has: what an author forgets to try. */
const ODD_QUERY = 'zzqxv "é" (7351)';
const UNKNOWN_REF = "not-a-ref-of-yours";
const SITE = "https://site.example";

export interface CheckOptions {
	query?: string;
	print(line: string): void;
	/** For tests. */
	fetch?: typeof fetch;
	seconds?: { document?: number; search?: number; resolve?: number; slow?: number };
}

interface Answer {
	status: number;
	headers: Headers;
	bytes: Uint8Array;
}

const REFUSED_ADDRESS: Record<AddressRefusal, string> = {
	not_an_address: "this is not an address",
	not_https: "the address must be https (http only works on your own computer: 127.0.0.1 or localhost)",
	credentials: "the address must not have a user name or a password in it",
	private_host: "the site refuses addresses of private networks and names without a domain",
	own_computer: "only the user can type an address of their own computer: a list, a redirect or another site can't lead there",
};

/** Returns how many checks failed. */
export async function check(typed: string, options: CheckOptions): Promise<number> {
	const { print } = options;
	const limits = { document: DOCUMENT_TIMEOUT_S, search: SEARCH_TIMEOUT_S, resolve: RESOLVE_TIMEOUT_S, slow: 3, ...options.seconds };
	let failures = 0;
	const ok = (text: string) => print(`ok    ${text}`);
	const warn = (text: string) => print(`warn  ${text}`);
	const fail = (text: string) => {
		failures++;
		print(`FAIL  ${text}`);
	};

	const cors = (what: string, headers: Headers): boolean => {
		if (headers.get("access-control-allow-origin") === "*") return true;
		fail(`${what}: no "Access-Control-Allow-Origin: *" header, so the browser hides the answer from the site. Send it on every answer, errors and redirects included`);
		return false;
	};

	/** One request as the page makes it, with its redirect not followed. Undefined, and said, when there is no answer. */
	const get = async (what: string, url: string, seconds: number, maxBytes: number): Promise<Answer | undefined> => {
		const started = performance.now();
		try {
			const response = await (options.fetch ?? fetch)(url, { redirect: "manual", headers: { origin: SITE }, signal: AbortSignal.timeout(seconds * 1000) });
			const bytes = await read(response, maxBytes);
			const took = (performance.now() - started) / 1000;
			if (!bytes) {
				cors(what, response.headers);
				fail(`${what}: the answer is over ${size(maxBytes)}, and the site refuses it. Send less, in pages`);
				return undefined;
			}
			if (took > limits.slow) warn(`${what}: took ${took.toFixed(1)} s. Aim for 2 s, for instance by caching what your index returns`);
			return { status: response.status, headers: response.headers, bytes };
		} catch (error) {
			const { name, cause } = error as Error & { cause?: { code?: string } };
			if (name === "TimeoutError") fail(`${what}: no answer within ${seconds} s, when the site gives up`);
			else fail(`${what}: can't be reached (${cause?.code ?? name}). Is it running, and is the address right?`);
			return undefined;
		}
	};

	/** The answer of search or resolve, which must be a 200 without a redirect. */
	const endpoint = async (what: string, url: string, seconds: number, maxBytes: number): Promise<Answer | undefined> => {
		const answer = await get(what, url, seconds, maxBytes);
		if (!answer) return undefined;
		const allowed = cors(what, answer.headers);
		const { status, headers } = answer;
		if (status >= 300 && status < 400) fail(`${what}: answered with a redirect (HTTP ${status}), which the site refuses. Answer at this address, or put the final one in the manifest`);
		else if (status === 429) {
			fail(`${what}: answered 429, too many requests${headers.has("retry-after") ? ` (Retry-After: ${headers.get("retry-after")})` : ""}. Wait and run the check again`);
			if (!headers.has("retry-after")) warn(`${what}: a 429 without "Retry-After" gives the user no time to wait`);
			else if (!/retry-after|\*/i.test(headers.get("access-control-expose-headers") ?? "")) {
				warn(`${what}: the site can't read "Retry-After" unless you also send "Access-Control-Expose-Headers: Retry-After"`);
			}
		} else if (status !== 200) fail(`${what}: answered HTTP ${status}, and the site says the plugin answered with an error`);
		return status === 200 && allowed ? answer : undefined;
	};

	/** Follows redirects as the page does for an address that is typed or listed. */
	const open = async (what: string, address: string, ownComputer: boolean): Promise<{ address: string; bytes: Uint8Array } | undefined> => {
		for (let hops = 0, url = address; hops <= 20; hops++) {
			const answer = await get(what, url, limits.document, MAX_LIST_BYTES);
			if (!answer) return undefined;
			const location = answer.headers.get("location");
			if (answer.status >= 300 && answer.status < 400 && location !== null) {
				if (!cors(`${what}: the redirect from ${url}`, answer.headers)) return undefined;
				const next = checkAddress(location, { ownComputer, base: url });
				if (!next.ok) {
					fail(`${what}: redirects to an address the site refuses: ${REFUSED_ADDRESS[next.failure]}`);
					return undefined;
				}
				url = next.value;
				ok(`${what}: redirects to ${url}, which the site keeps as the address`);
				continue;
			}
			const allowed = cors(what, answer.headers);
			if (answer.status !== 200) fail(`${what}: answered HTTP ${answer.status}. Is this the address of your manifest.json or of your list?`);
			return answer.status === 200 && allowed ? { address: url, bytes: answer.bytes } : undefined;
		}
		fail(`${what}: more than 20 redirects`);
		return undefined;
	};

	const refusedDocument = (what: string, refusal: DocumentRefusal, json: unknown, address: string) => {
		switch (refusal.code) {
			case "not_a_plugin":
				return fail(`${what}: the answer is not a manifest nor a list. It must be JSON with "schema": "magnet-stream.search-plugin/1" (or search-list/1)`);
			case "newer_version":
				return fail(`${what}: "schema" has a version number this checker doesn't know`);
			case "other_origin":
				return fail(`${what}: "search" and "resolve" must be on the same scheme, host and port as the manifest`);
			case "invalid": {
				if (refusal.document === "list") return fail(`${what}: the list needs "name" (1 to 60 characters) and "plugins" (1 to 100 entries)`);
				const problems = manifestProblems(json as Record<string, unknown>, address);
				return fail(`${what}: ${problems.join("; ") || "the manifest breaks a rule"}`);
			}
			default:
				return fail(`${what}: ${REFUSED_ADDRESS[refusal.code]}`);
		}
	};

	/** The manifest or the list at an address. */
	const readDocument = async (what: string, address: string, ownComputer: boolean) => {
		const found = await open(what, address, ownComputer);
		if (!found) return undefined;
		const json = parseJson(found.bytes);
		if (json === undefined) return void fail(`${what}: the answer is not JSON`);
		const document = parseDocument(json, found.address);
		if (!document.ok) return void refusedDocument(what, document.failure, json, found.address);
		if (document.value.kind === "plugin" && found.bytes.length > MAX_MANIFEST_BYTES) return void fail(`${what}: a manifest is at most ${size(MAX_MANIFEST_BYTES)}`);
		return document.value;
	};

	const checkList = async (list: PluginList) => {
		ok(`list "${list.name}": ${plural(list.entries.length + list.unreadable, "entry", "entries")}`);
		if (list.unreadable > 0) fail(`list: the site doesn't show ${plural(list.unreadable, "entry", "entries")} without a "name" of 1 to 60 characters, or with a "description" over 300`);
		for (const [i, entry] of list.entries.entries()) {
			const what = `plugins[${i}] "${entry.name}"`;
			if (entry.address === undefined) {
				fail(`${what}: "manifest" is refused: ${REFUSED_ADDRESS[entry.refused]}`);
				continue;
			}
			const document = await readDocument(what, entry.address, false);
			if (document?.kind === "list") fail(`${what}: leads to another list, and the site expects a manifest`);
			else if (document) ok(`${what}: its manifest is good. To check its search too, run the checker on ${entry.address}`);
		}
	};

	/** One page of results, checked. */
	const searchPage = async (what: string, plugin: Plugin, params: Record<string, string>): Promise<ResultsPage | undefined> => {
		const answer = await endpoint(what, withParams(plugin.search, params), limits.search, MAX_RESULTS_BYTES);
		if (!answer) return undefined;
		const json = parseJson(answer.bytes) as { results?: unknown; next?: unknown } | undefined;
		if (json === undefined) return void fail(`${what}: the answer is not JSON`);
		const page = parseResults(json, plugin.resolve !== undefined);
		if (!page) {
			const many = Array.isArray(json?.results) && json.results.length > MAX_RESULTS_PER_PAGE;
			const rule = many ? `more than ${MAX_RESULTS_PER_PAGE} results in a page` : `it needs "schema": "${RESULTS_SCHEMA}" and "results": [ … ]`;
			return void fail(`${what}: the site refuses the whole answer: ${rule}`);
		}
		const dropped = describeDropped(json.results as unknown[], plugin.resolve !== undefined);
		if (dropped) fail(`${what}: ${dropped}`);
		const next = nextProblem(json.next);
		// Ignored like any wrong one, which on a last page is what was meant.
		if (json.next === null || json.next === "") warn(`${what}: leave "next" out on the last page, rather than sending ${JSON.stringify(json.next)}`);
		else if (next) fail(`${what}: ${next}`);
		if (!dropped) ok(`${what}: ${plural(page.results.length, "result")}${page.next === undefined ? "" : ', and a "next"'}`);
		return page;
	};

	const checkResults = (page: ResultsPage) => {
		const { results } = page;
		const count = (matches: (r: (typeof results)[number]) => boolean) => results.filter(matches).length;
		const silent = count((r) => r.seeders === undefined);
		if (silent > 0) warn(`no "seeders" in ${silent} of ${plural(results.length, "result")}. Send it when your index has it: the site sorts by it`);
		else if (count((r) => r.seeders !== 0) === 0) warn("every result has 0 seeders: those torrents are found but don't play");
		const bare = count((r) => r.magnet !== undefined && !r.magnet.includes("&tr="));
		if (bare > 0) warn(`no tracker ("tr=") in the magnet of ${bare} of ${plural(results.length, "result")}: peers are found later, or never`);
	};

	const checkResolve = async (plugin: Plugin, ref: string | undefined, searched: boolean) => {
		if (plugin.resolve === undefined) return;
		if (ref !== undefined) await checkResolved(plugin.resolve, ref);
		else if (searched) warn('resolve: not tried, since no result has a "ref". Try --query with a term that finds one');
		const answer = await get("resolve with a ref you never returned", withParams(plugin.resolve, { ref: UNKNOWN_REF }), limits.resolve, MAX_RESOLVED_BYTES);
		if (!answer || !cors("resolve, on an error", answer.headers)) return;
		if (answer.status === 200) warn(`resolve: answers 200 to "${UNKNOWN_REF}". Refuse what you never returned, or anyone can make your service fetch what they like`);
		else ok(`resolve: refuses a ref you never returned (HTTP ${answer.status})`);
	};

	const checkResolved = async (address: string, ref: string) => {
		const answer = await endpoint("resolve", withParams(address, { ref }), limits.resolve, MAX_RESOLVED_BYTES);
		if (!answer) return;
		const { bytes } = answer;
		if (answer.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/x-bittorrent") {
			try {
				const torrent = await parseTorrentFile(bytes);
				ok(`resolve: a .torrent file with ${plural(torrent.meta.files.length, "file")}`);
				if (torrent.trackers.length === 0) warn("resolve: the .torrent file has no tracker");
			} catch (error) {
				fail(`resolve: the site can't open it: ${(error as Error).message}`);
			}
			return;
		}
		const magnet = parseResolved(parseJson(bytes));
		if (magnet === undefined) {
			return fail(
				isBencoded(bytes)
					? 'resolve: a .torrent file needs "Content-Type: application/x-bittorrent"'
					: 'resolve: answer { "magnet": "magnet:?…" } or the bytes of a .torrent file with "Content-Type: application/x-bittorrent"',
			);
		}
		ok("resolve: a magnet link");
		if (!magnet.includes("&tr=")) warn('resolve: the magnet has no tracker ("tr=")');
	};

	const checkPlugin = async (plugin: Plugin, query: string) => {
		ok(`manifest: "${plugin.name}" ${plugin.version}, id ${plugin.id}`);
		const missing = await get("an unknown path", new URL("no-such-page", plugin.address).href, limits.document, MAX_MANIFEST_BYTES);
		if (missing && cors(`an error (HTTP ${missing.status} for an unknown path)`, missing.headers)) ok("errors carry the CORS header");

		const first = await searchPage(`search "${query}"`, plugin, { q: query });
		let ref = first?.results.find((r) => r.ref !== undefined)?.ref;
		if (first && first.results.length === 0 && first.dropped === 0) warn(`nothing found for "${query}", so little could be checked: try --query with a term your index has`);
		if (first && first.results.length > 0) checkResults(first);
		if (first?.next !== undefined) {
			const second = await searchPage("next page", plugin, { q: query, cursor: first.next });
			const seen = new Set(first.results.map((r, i) => toCopy(r, 0, i).key));
			if (second && second.results.every((r, i) => seen.has(toCopy(r, 0, i).key))) warn('next page: nothing new in it, so the site takes it as the last one. Leave out "next" on the last page');
			ref ??= second?.results.find((r) => r.ref !== undefined)?.ref;
		} else if (first) ok('no "next": one page of results');
		await searchPage("search with quotes, brackets and accents, matching nothing", plugin, { q: ODD_QUERY });
		await checkResolve(plugin, ref, first !== undefined);
	};

	const address = parseAddress(typed);
	const query = cleanQuery(options.query ?? DEFAULT_QUERY);
	if (!address.ok) fail(REFUSED_ADDRESS[address.failure]);
	else if (!query.ok) fail("--query must be 1 to 200 characters of text, and not a magnet link");
	else {
		const ownComputer = isOwnComputer(address.value);
		if (ownComputer) warn("an address on your own computer: only you can use this plugin. Publish it on https to share it");
		const document = await readDocument("address", address.value, ownComputer);
		if (document?.kind === "list") await checkList(document.list);
		else if (document) await checkPlugin(document.plugin, query.value);
	}
	print(failures === 0 ? "Passed." : `${failures} ${failures === 1 ? "check" : "checks"} failed.`);
	return failures;
}

/** Undefined once over the limit. */
async function read(response: Response, maxBytes: number): Promise<Uint8Array | undefined> {
	const chunks: Uint8Array[] = [];
	let length = 0;
	for await (const chunk of response.body ?? []) {
		length += chunk.length;
		// Leaving the loop closes the connection.
		if (length > maxBytes) return undefined;
		chunks.push(chunk);
	}
	// A plain array: a Buffer's slice() doesn't copy, and the .torrent parser expects it to.
	return new Uint8Array(Buffer.concat(chunks));
}

function parseJson(bytes: Uint8Array): unknown {
	try {
		return JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return undefined;
	}
}

function isBencoded(bytes: Uint8Array): boolean {
	try {
		return decodeBencode(bytes) instanceof Map;
	} catch {
		return false;
	}
}

function size(bytes: number): string {
	return bytes >= 1024 * 1024 ? `${bytes / 1024 / 1024} MiB` : `${bytes / 1024} KiB`;
}

/** As the page adds them: a query the URL already has is kept. */
function withParams(address: string, params: Record<string, string>): string {
	const url = new URL(address);
	url.search += `${url.search === "" ? "?" : "&"}${new URLSearchParams(params)}`;
	return url.href;
}
