import {
	DOCUMENT_TIMEOUT_S,
	MAX_LIST_BYTES,
	MAX_MANIFEST_BYTES,
	MAX_RESOLVED_BYTES,
	MAX_RESULTS_BYTES,
	OWN_COMPUTER_DOCUMENT_TIMEOUT_S,
	RESOLVE_TIMEOUT_S,
	SEARCH_TIMEOUT_S,
	checkAddress,
	isOwnComputer,
	parseAddress,
	parseDocument,
	parseResolved,
	parseResults,
	type DocumentRefusal,
	type Outcome,
	type Plugin,
	type PluginDocument,
	type ResultsPage,
} from "@magnet-stream/search-plugin";

/** What can go wrong between the page and a plugin. The words are in docs/design.md § 5.8. */
export type PluginFailure =
	/** The server is down, or sends no CORS header: a page can't tell. `ownComputer`: it is this one. */
	| { code: "unreachable"; ownComputer: boolean }
	| { code: "timeout"; seconds: number }
	| { code: "rate_limited"; waitSeconds?: number }
	| { code: "http"; status: number }
	| { code: "too_large" }
	| { code: "invalid" };

export type AddressFailure = Exclude<PluginFailure, { code: "invalid" }> | DocumentRefusal;

export type Resolved = { magnet: string; torrent?: undefined } | { torrent: ArrayBuffer; magnet?: undefined };

interface Answer {
	/** Where the redirects ended. */
	url: string;
	type: string;
	bytes: Uint8Array<ArrayBuffer>;
}

/**
 * The plugin or the list at an address, typed by the user or named by a list.
 * Like the other two, it rejects only when `signal` is aborted, with its reason.
 */
export async function fetchDocument(typed: string, signal?: AbortSignal): Promise<Outcome<PluginDocument, AddressFailure>> {
	const address = parseAddress(typed);
	if (!address.ok) return { ok: false, failure: { code: address.failure } };
	const ownComputer = isOwnComputer(address.value);
	const answer = await get(address.value, {
		redirect: "follow",
		seconds: ownComputer ? OWN_COMPUTER_DOCUMENT_TIMEOUT_S : DOCUMENT_TIMEOUT_S,
		maxBytes: MAX_LIST_BYTES,
		signal,
	});
	if (!answer.ok) return answer;
	const end = checkAddress(answer.value.url, { ownComputer });
	if (!end.ok) return { ok: false, failure: { code: end.failure } };
	const document = parseDocument(parseJson(answer.value.bytes), end.value);
	if (document.ok && document.value.kind === "plugin" && answer.value.bytes.length > MAX_MANIFEST_BYTES) return { ok: false, failure: { code: "too_large" } };
	return document;
}

/** One page of results. `query` has been through `cleanQuery`. */
export async function search(plugin: Plugin, query: string, cursor?: string, signal?: AbortSignal): Promise<Outcome<ResultsPage, PluginFailure>> {
	const url = withParams(plugin.search, { q: query, ...(cursor === undefined ? {} : { cursor }) });
	const answer = await get(url, { redirect: "error", seconds: SEARCH_TIMEOUT_S, maxBytes: MAX_RESULTS_BYTES, signal });
	if (!answer.ok) return answer;
	const page = parseResults(parseJson(answer.value.bytes), plugin.resolve !== undefined);
	return page ? { ok: true, value: page } : { ok: false, failure: { code: "invalid" } };
}

/** The torrent behind a result's `ref`. The bytes of a .torrent file are not checked here. */
export async function resolve(plugin: Plugin, ref: string, signal?: AbortSignal): Promise<Outcome<Resolved, PluginFailure>> {
	if (plugin.resolve === undefined) return { ok: false, failure: { code: "invalid" } };
	const answer = await get(withParams(plugin.resolve, { ref }), { redirect: "error", seconds: RESOLVE_TIMEOUT_S, maxBytes: MAX_RESOLVED_BYTES, signal });
	if (!answer.ok) return answer;
	const { type, bytes } = answer.value;
	if (type === "application/x-bittorrent" && bytes.length > 0) return { ok: true, value: { torrent: bytes.buffer } };
	const magnet = parseResolved(parseJson(bytes));
	return magnet === undefined ? { ok: false, failure: { code: "invalid" } } : { ok: true, value: { magnet } };
}

interface GetOptions {
	redirect: "follow" | "error";
	seconds: number;
	maxBytes: number;
	signal?: AbortSignal;
}

async function get(url: string, { redirect, seconds, maxBytes, signal }: GetOptions): Promise<Outcome<Answer, Exclude<PluginFailure, { code: "invalid" }>>> {
	signal?.throwIfAborted();
	const controller = new AbortController();
	const abort = () => controller.abort();
	let late = false;
	const timer = setTimeout(() => {
		late = true;
		abort();
	}, seconds * 1000);
	signal?.addEventListener("abort", abort);
	try {
		const response = await fetch(url, { redirect, credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", signal: controller.signal });
		signal?.throwIfAborted();
		if (response.status === 429) return { ok: false, failure: { code: "rate_limited", ...parseWait(response.headers.get("retry-after")) } };
		if (response.status !== 200) return { ok: false, failure: { code: "http", status: response.status } };
		const bytes = await readBody(response, maxBytes);
		signal?.throwIfAborted();
		if (!bytes) return { ok: false, failure: { code: "too_large" } };
		const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
		return { ok: true, value: { url: response.url, type, bytes } };
	} catch {
		signal?.throwIfAborted();
		return { ok: false, failure: late ? { code: "timeout", seconds } : { code: "unreachable", ownComputer: isOwnComputer(url) } };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		// Closes the connection when the body wasn't read to its end.
		abort();
	}
}

/** Undefined once it is over the limit. The length is counted here: a header can lie, and doesn't count decompressed bytes. */
async function readBody(response: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
	const chunks: Uint8Array[] = [];
	let length = 0;
	const reader = response.body?.getReader();
	while (reader) {
		const { done, value } = await reader.read();
		if (done) break;
		length += value.length;
		if (length > maxBytes) return undefined;
		chunks.push(value);
	}
	const bytes = new Uint8Array(length);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.length;
	}
	return bytes;
}

function parseJson(bytes: Uint8Array): unknown {
	try {
		return JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return undefined;
	}
}

/** Only a wait worth telling: whole seconds, an hour at most. */
function parseWait(header: string | null): { waitSeconds?: number } {
	const seconds = /^\d{1,4}$/.test(header ?? "") ? Number(header) : 0;
	return seconds >= 1 && seconds <= 3600 ? { waitSeconds: seconds } : {};
}

/** Added as text, so that a query the URL already has is kept as its author wrote it. */
function withParams(address: string, params: Record<string, string>): string {
	const url = new URL(address);
	url.search += `${url.search === "" ? "?" : "&"}${new URLSearchParams(params)}`;
	return url.href;
}
