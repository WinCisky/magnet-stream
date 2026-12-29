/*
 * The kit: a search plugin from one function. `build.ts` bundles this file into the one an author copies
 * and takes the types from it, so everything public is declared here.
 */
import { decodeBtih, isTrackerUrl, isWebSeedUrl, magnetUri } from "@magnet-stream/engine/magnet";
import {
	MAX_NEXT_LENGTH,
	MAX_REF_LENGTH,
	MAX_RESOLVED_BYTES,
	MAX_RESULTS_BYTES,
	MAX_RESULTS_PER_PAGE,
	PLUGIN_SCHEMA,
	RESOLVE_TIMEOUT_S,
	RESULTS_SCHEMA,
	SEARCH_TIMEOUT_S,
	cleanQuery,
	cleanText,
	parseResolved,
} from "@magnet-stream/search-plugin";
import { describeDropped, manifestProblems, nextProblem } from "./rules.ts";

export interface SearchInput {
	/** What the user typed, 1 to 200 characters. Escape it for the index you ask. */
	query: string;
	/** Undefined for the first page, then the `next` you returned. It comes from a browser: check it. */
	cursor: string | undefined;
	/** Aborted when your time is up: pass it to every `fetch`. */
	signal: AbortSignal;
}

export interface Result {
	title: string;
	/** Each result has `magnet` or `ref`, not both. */
	magnet?: string;
	/** Anything your `resolve` understands. */
	ref?: string;
	/** In bytes. Leave out whatever you don't know: no -1, no null. */
	size?: number;
	seeders?: number;
	leechers?: number;
	/** `2008-05-30`, or a date and time with its zone: `2008-05-30T18:00:00Z`. */
	published?: string;
}

export interface SearchPage {
	results: Result[];
	/** Comes back as `cursor`. Leave it out on the last page. */
	next?: string;
}

export interface ResolveInput {
	/** A `ref` of yours, or whatever a browser sends in its place: check it. */
	ref: string;
	signal: AbortSignal;
}

export interface PluginDefinition {
	/** 3 to 64 of `a-z`, `0-9`, `.` and `-`: a domain you own, reversed. */
	id: string;
	name: string;
	version: string;
	description?: string;
	search(input: SearchInput): SearchPage | Promise<SearchPage>;
	/** Only for results with a `ref`: the magnet link, or the bytes of the `.torrent` file. */
	resolve?(input: ResolveInput): string | Uint8Array | ArrayBuffer | Promise<string | Uint8Array | ArrayBuffer>;
}

export interface PluginHandler {
	fetch(request: Request): Promise<Response>;
}

/** An error your `search` or `resolve` throws to choose the answer. */
export interface PluginError extends Error {
	status: number;
	retryAfter?: number;
}

export interface RunningPlugin {
	/** Such as `http://127.0.0.1:8787`: the manifest is at `/manifest.json`. */
	url: string;
	close(): Promise<void>;
}

const CORS: Record<string, string> = {
	"access-control-allow-origin": "*",
	"access-control-expose-headers": "retry-after",
	"cache-control": "no-store",
};

class Failure extends Error implements PluginError {
	status: number;
	retryAfter?: number;

	constructor(status: number, message: string, retryAfter?: number) {
		super(message);
		this.name = "PluginError";
		this.status = status;
		this.retryAfter = retryAfter;
	}
}

/** The index, or you, want the user to wait. The site shows the seconds, up to an hour. */
export function rateLimited(retryAfterSeconds?: number): PluginError {
	const seconds = Math.ceil(retryAfterSeconds ?? NaN);
	return new Failure(429, "too many requests", seconds >= 1 ? Math.min(seconds, 3600) : undefined);
}

export function notFound(): PluginError {
	return new Failure(404, "not found");
}

/** The index is down or answers something you can't read. */
export function indexFailed(): PluginError {
	return new Failure(502, "the index did not answer");
}

/** The answer to an error, CORS included, for code of yours that runs around the plugin. */
export function errorResponse(error: unknown): Response {
	// Fixed texts only: an exception's message may hold a key, an address or the user's words.
	const failure = error instanceof Failure ? error : new Failure(500, "the plugin failed");
	return json({ error: failure.message }, failure.status, failure.retryAfter === undefined ? {} : { "retry-after": String(failure.retryAfter) });
}

export function definePlugin(definition: PluginDefinition): PluginHandler {
	const { id, name, version, description, search, resolve } = definition;
	const manifest = {
		schema: PLUGIN_SCHEMA,
		id,
		name,
		version,
		description,
		// Relative, so that a plugin mounted under a path, a personal one for instance, keeps working.
		search: "search",
		resolve: resolve ? "resolve" : undefined,
	};
	const problems = manifestProblems(JSON.parse(JSON.stringify(manifest)), "https://plugin.example.org/manifest.json");
	if (typeof search !== "function") problems.push('"search" must be a function');
	if (resolve !== undefined && typeof resolve !== "function") problems.push('"resolve" must be a function');
	if (problems.length > 0) throw new Error(`definePlugin: ${problems.join("; ")}`);

	const answerSearch = async (params: URLSearchParams): Promise<Response> => {
		const query = cleanQuery(params.get("q") ?? "");
		if (!query.ok) return json({ error: "q must be 1 to 200 characters of text, and not a magnet link" }, 400);
		const cursor = params.get("cursor") || undefined;
		if (cursor !== undefined && [...cursor].length > MAX_NEXT_LENGTH) return json({ error: "cursor is too long" }, 400);
		// Called on the definition, so that `this` works in an author's methods.
		return run("search", SEARCH_TIMEOUT_S, async (signal) => page(await definition.search({ query: query.value, cursor, signal }), resolve !== undefined));
	};

	const answerResolve = async (params: URLSearchParams): Promise<Response> => {
		if (!resolve) return errorResponse(notFound());
		const ref = params.get("ref") ?? "";
		if (ref === "" || [...ref].length > MAX_REF_LENGTH) return json({ error: "ref must be 1 to 1024 characters" }, 400);
		return run("resolve", RESOLVE_TIMEOUT_S, async (signal) => resolved(await definition.resolve!({ ref, signal })));
	};

	return {
		async fetch(request) {
			if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...CORS, "access-control-allow-methods": "GET" } });
			if (request.method !== "GET") return json({ error: "method not allowed" }, 405, { allow: "GET, OPTIONS" });
			const url = new URL(request.url);
			switch (url.pathname.slice(url.pathname.lastIndexOf("/") + 1)) {
				case "manifest.json":
					return json(manifest);
				case "search":
					return answerSearch(url.searchParams);
				case "resolve":
					return answerResolve(url.searchParams);
				default:
					return errorResponse(notFound());
			}
		},
	};
}

/** Runs the author's code with a time limit shorter than the site's, and turns what it throws into an answer. */
async function run(what: "search" | "resolve", siteSeconds: number, work: (signal: AbortSignal) => Promise<Response>): Promise<Response> {
	const seconds = siteSeconds - 3;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), seconds * 1000);
	const late = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason)));
	try {
		return await Promise.race([work(controller.signal), late]);
	} catch (error) {
		if (controller.signal.aborted) {
			console.warn(`search plugin: ${what}() did not finish in ${seconds} s. Pass "signal" to your fetch calls.`);
			return json({ error: "the index took too long" }, 504);
		}
		if (!(error instanceof Failure)) console.error(`search plugin: ${what}() threw ${whereThrown(error)}`);
		return errorResponse(error);
	} finally {
		clearTimeout(timer);
	}
}

/** The kind of an error and the line that threw it, never its message. */
function whereThrown(error: unknown): string {
	if (!(error instanceof Error)) return `a ${typeof error}`;
	const frame = error.stack
		?.replace(error.message, "")
		.split("\n")
		.find((line) => /^\s+at .*:\d+:\d+\)?$/.test(line));
	return `${error.constructor.name}${frame ? ` ${frame.trim()}` : ""}`;
}

/** What `search` returned, as sent. What the site would refuse is said on the console, without titles. */
function page(returned: SearchPage, canResolve: boolean): Response {
	if (typeof returned !== "object" || returned === null || !Array.isArray(returned.results)) {
		console.error("search plugin: search() must return { results: [...] }");
		return errorResponse(undefined);
	}
	const count = returned.results.length;
	if (count > MAX_RESULTS_PER_PAGE) console.warn(`search plugin: search() returned ${count} results, and only ${MAX_RESULTS_PER_PAGE} fit in a page. The rest are left out: use "next".`);
	const sent = JSON.parse(
		JSON.stringify({ schema: RESULTS_SCHEMA, results: returned.results.slice(0, MAX_RESULTS_PER_PAGE), next: returned.next || undefined }),
	) as { results: unknown[]; next?: unknown };
	const dropped = describeDropped(sent.results, canResolve);
	if (dropped) console.warn(`search plugin: ${dropped}`);
	const next = nextProblem(sent.next);
	if (next) console.warn(`search plugin: ${next}`);
	const bytes = () => new TextEncoder().encode(JSON.stringify(sent)).length;
	if (bytes() > MAX_RESULTS_BYTES) {
		console.warn("search plugin: the page of results is over 2 MiB, and the site would refuse all of it. Results are left out from the end.");
		while (sent.results.length > 0 && bytes() > MAX_RESULTS_BYTES) sent.results.pop();
	}
	return json(sent);
}

function resolved(returned: string | Uint8Array | ArrayBuffer): Response {
	if (typeof returned === "string") {
		if (parseResolved({ magnet: returned }) !== undefined) return json({ magnet: returned });
		console.error("search plugin: resolve() returned text that is not a magnet link the site accepts");
	} else if (returned instanceof Uint8Array || returned instanceof ArrayBuffer) {
		const bytes = new Uint8Array(returned);
		// A .torrent file is a bencoded dictionary: an error page of the index is not.
		if (bytes[0] === 0x64 && bytes.at(-1) === 0x65 && bytes.length <= MAX_RESOLVED_BYTES) {
			return new Response(bytes, { headers: { ...CORS, "content-type": "application/x-bittorrent" } });
		}
		console.error("search plugin: resolve() returned bytes that are not a .torrent file, or one over 16 MiB");
	} else {
		console.error("search plugin: resolve() must return a magnet link or the bytes of a .torrent file");
	}
	return errorResponse(indexFailed());
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json; charset=utf-8", ...headers } });
}

/**
 * A magnet link from an info-hash of 40 hex digits or 32 base32 characters. Undefined when it is
 * neither, so that the result is dropped rather than leading to another torrent.
 */
export function magnetFor(infoHash: string, name: string, trackers: readonly string[] = [], webSeeds: readonly string[] = []): string | undefined {
	const v1 = typeof infoHash === "string" ? decodeBtih(infoHash.trim()) : undefined;
	if (v1 === undefined) return undefined;
	return magnetUri({
		infoHashHex: v1,
		v1,
		name: typeof name === "string" ? cleanText(name) : "",
		trackers: trackers.filter(isTrackerUrl),
		webSeeds: webSeeds.filter(isWebSeedUrl),
	});
}

// The first that matches wins: groups of three digits first, so that "1,234 MB" is 1234 MB and "1,4 GB" is 1.4 GB.
const NUMBERS: [RegExp, (text: string) => string][] = [
	[/^\d+$/, (t) => t],
	[/^[1-9]\d{0,2}(['\s])\d{3}(\1\d{3})*([.,]\d+)?$/, (t) => t.replace(/['\s]/g, "").replace(",", ".")],
	[/^[1-9]\d{0,2}(,\d{3})+(\.\d+)?$/, (t) => t.replaceAll(",", "")],
	[/^[1-9]\d{0,2}((\.\d{3})+,\d+|(\.\d{3}){2,})$/, (t) => t.replaceAll(".", "").replace(",", ".")],
	[/^\d+[.,]\d+$/, (t) => t.replace(",", ".")],
];

/**
 * Bytes from a size written as text, such as "1.4 GB", "700 MiB" or "1,4 GB". KB and KiB are both
 * 1,024 bytes, as in qBittorrent and in the site. A number without a unit is bytes, if it is whole.
 * Undefined when the text can't be read.
 */
export function parseSize(text: string): number | undefined {
	const match = typeof text === "string" ? /^(\d(?:[\d.,'\s]*\d)?)\s*(b|bytes?|[kmgt](?:i?b)?)?$/i.exec(text.trim()) : null;
	if (!match) return undefined;
	const [, digits, unit = ""] = match;
	const number = NUMBERS.find(([pattern]) => pattern.test(digits));
	if (!number || (unit === "" && !/^\d+$/.test(digits))) return undefined;
	const power = "kmgt".indexOf(unit.charAt(0).toLowerCase() || "b") + 1;
	const bytes = Math.round(Number(number[1](digits)) * 1024 ** power);
	return Number.isSafeInteger(bytes) ? bytes : undefined;
}

/** Serves a plugin with Node. Workers, Deno and Bun take `export default definePlugin(…)` as it is. */
export async function serve(plugin: PluginHandler, options: { port?: number; host?: string } = {}): Promise<RunningPlugin> {
	const { port = 8787, host = "127.0.0.1" } = options;
	// Not an import: the same file has to load where there is no node:http.
	const http = process.getBuiltinModule("node:http");
	const server = http.createServer(async (request, response) => {
		let answer: Response;
		try {
			const headers = request.headers as Record<string, string>;
			answer = await plugin.fetch(new Request(`http://localhost${request.url}`, { method: request.method, headers }));
		} catch {
			answer = json({ error: "bad request" }, 400);
		}
		response.writeHead(answer.status, Object.fromEntries(answer.headers));
		response.end(new Uint8Array(await answer.arrayBuffer()));
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, resolve);
	});
	const address = server.address() as { port: number };
	return {
		url: `http://${host.includes(":") ? `[${host}]` : host}:${address.port}`,
		close: () =>
			new Promise((done) => {
				server.closeAllConnections();
				server.close(() => done());
			}),
	};
}
