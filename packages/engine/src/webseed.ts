// Web seeds (BEP 19, docs/architecture.md §Chunk recovery › Peer sources):
// an HTTP server holding the torrent's files, named by `ws=` in the magnet
// or by `url-list` in the info dict. The browser asks it for byte ranges
// directly (fetch, when its CORS headers allow it): no gateway, no billed
// request.
//
// A web seed is one more peer connection: WebSeedTransport speaks the peer
// wire to the PeerConnection on top of it (have-all and unchoke at once,
// the fast extension for rejects), turns the `request`s it is given into
// HTTP Range requests (adjacent blocks coalesced into one range of at most
// `maxRunBytes`, at most `concurrency` at a time) and answers with `piece`
// messages as the bytes arrive. The picker therefore sees a peer that has
// every piece, and the blocks go through the same verification and
// attribution as any peer's (SHA-1 for v1 and hybrid, the merkle verifier
// for v2-only; a web seed whose data fails twice is banned like a peer).
//
// URL mapping (BEP 19): a single-file torrent's URL is the file itself,
// unless it ends with `/` (then the name is appended); a multi-file
// torrent's files are at URL/name/path…, each component percent-encoded.
// A piece may span several files: one Range request per file. Bytes of
// BEP 47 padding files (and past the end of a v2 file) are zeros and are
// never fetched.
//
// What it accepts, whatever the server does: only http(s) URLs (https only
// on an https page), no userinfo, no private or loopback host (unless the
// engine's allowPrivate test option is on), no credentials sent, no
// referrer. A response is read only if it is the requested range (206, its
// Content-Range when the server exposes it, its Content-Length), or a 200
// for a request that covers the whole file; a 200 to a partial request (no
// Range support) is aborted unread. Never more bytes than requested are
// read: the body is cut and the seed dropped. Any failure closes the
// transport with a WebSeedError (`reason`, `permanent`); the session
// decides whether to try it again (connection-manager.ts).

import { isPublicIpv4, isPublicIpv6, parseIp } from "@magnet-stream/tunnel-protocol";
import { BLOCK_SIZE, geometryOf, pieceSize, type Metainfo, type MetainfoFile } from "./metainfo.ts";
import { MSG, RESERVED_FAST, WireParser, encodeMessage, encodeRequest } from "./peer-wire.ts";
import { BufferedTransport, type HandshakeInfo } from "./transport.ts";

/** Web seeds used by one session, at most. */
export const MAX_WEB_SEEDS = 4;
export const MAX_WEB_SEED_URL = 2048;

export interface WebSeedPolicy {
	/** The page is served over https: only https web seeds (no mixed content). */
	httpsOnly: boolean;
	/** Loopback and private hosts are allowed (local tests only, as for peers). */
	allowPrivate: boolean;
}

/** Host names that only make sense on a local network. */
const LOCAL_SUFFIXES = ["localhost", "local", "localdomain", "internal", "intranet", "lan", "home", "corp", "home.arpa"];

/**
 * A public host: a public IP literal, or a DNS name of at least two labels
 * outside the local suffixes. (A name is not resolved here; the browser's
 * own private-network rules apply to what it resolves to.)
 */
export function publicHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/\.$/, "");
	if (host === "") return false;
	if (host.startsWith("[") && host.endsWith("]")) {
		const ip = parseIp(host.slice(1, -1));
		return ip?.family === 6 && isPublicIpv6(ip.ip);
	}
	const ip = parseIp(host);
	if (ip) return ip.family === 4 ? isPublicIpv4(ip.ip) : isPublicIpv6(ip.ip);
	if (!host.includes(".")) return false;
	return !LOCAL_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}

/** A web seed URL the session may fetch from, normalised (fragment dropped); undefined if refused. */
export function checkWebSeedUrl(raw: unknown, policy: WebSeedPolicy): string | undefined {
	if (typeof raw !== "string") return undefined;
	const text = raw.trim();
	if (text === "" || text.length > MAX_WEB_SEED_URL) return undefined;
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" && (url.protocol !== "http:" || policy.httpsOnly)) return undefined;
	if (url.username !== "" || url.password !== "") return undefined;
	if (!policy.allowPrivate && !publicHost(url.hostname)) return undefined;
	url.hash = "";
	return url.href;
}

/** The web seeds of a session: accepted URLs, without duplicates, at most MAX_WEB_SEEDS. */
export function webSeedUrls(raws: Iterable<unknown>, policy: WebSeedPolicy): string[] {
	const out: string[] = [];
	for (const raw of raws) {
		const url = checkWebSeedUrl(raw, policy);
		if (url !== undefined && !out.includes(url)) out.push(url);
		if (out.length >= MAX_WEB_SEEDS) break;
	}
	return out;
}

/**
 * The URL of `file` on the web seed `base` (BEP 19), or undefined if it
 * cannot be named (a padding file, or a path component that is empty, `.`
 * or `..`, which a URL would resolve away).
 */
export function webSeedFileUrl(base: string, meta: Pick<Metainfo, "name"> & Partial<Pick<Metainfo, "multiFile" | "rawName">>, file: MetainfoFile): string | undefined {
	if (file.padding) return undefined;
	const name = meta.rawName ?? meta.name;
	const multi = meta.multiFile === true;
	const parts = multi ? [name, ...(file.parts ?? file.path.split("/"))] : [name];
	if (parts.some((p) => p === "" || p === "." || p === "..")) return undefined;
	let url: URL;
	let encoded: string;
	try {
		url = new URL(base);
		encoded = parts.map((p) => encodeURIComponent(p)).join("/");
	} catch {
		return undefined;
	}
	if (!multi && !url.pathname.endsWith("/")) return url.href;
	url.pathname = `${url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`}${encoded}`;
	return url.href;
}

/** Part of a byte range in the piece space: bytes of one file, or zeros. */
export interface ByteSpan {
	/** Offset in the requested range. */
	at: number;
	length: number;
	/** Index in `meta.files` of the file it reads; undefined: zeros (a padding file, or past the end of a v2 file). */
	file?: number;
	/** Offset in that file. */
	fileOffset: number;
}

/** The files (and zero runs) that make up [offset, offset + length) of the piece space. */
export function spansOf(meta: Pick<Metainfo, "files">, offset: number, length: number): ByteSpan[] {
	const files = meta.files;
	const end = offset + length;
	const out: ByteSpan[] = [];
	const zeros = (from: number, to: number) => {
		const last = out[out.length - 1];
		if (last && last.file === undefined && last.at + last.length === from - offset) last.length += to - from;
		else out.push({ at: from - offset, length: to - from, fileOffset: 0 });
	};
	// The first file that ends past `offset`.
	let lo = 0;
	let hi = files.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (files[mid].offset + files[mid].length <= offset) lo = mid + 1;
		else hi = mid;
	}
	let at = offset;
	for (let i = lo; at < end; i++) {
		const f = files[i];
		if (!f || f.offset >= end) {
			zeros(at, end);
			break;
		}
		if (f.length === 0 || f.offset + f.length <= at) continue;
		if (f.offset > at) {
			zeros(at, f.offset);
			at = f.offset;
		}
		const stop = Math.min(end, f.offset + f.length);
		if (f.padding) zeros(at, stop);
		else out.push({ at: at - offset, length: stop - at, file: i, fileOffset: at - f.offset });
		at = stop;
	}
	return out;
}

/** One HTTP Range request: bytes [start, end] (inclusive) of the file at `url`. */
export interface RangeRequest {
	url: string;
	start: number;
	end: number;
	/** Where the bytes go, as an offset in the requested range. */
	at: number;
	/** The whole file's length (a 206's Content-Range total must match it). */
	fileLength: number;
}

export interface RangePlan {
	requests: RangeRequest[];
	/** Runs of zeros (padding), never fetched. */
	zeros: { at: number; length: number }[];
}

/** A web seed's layout: which Range requests fetch a byte range of the piece space. */
export class WebSeedMap {
	readonly base: string;
	readonly meta: Metainfo;
	private readonly urls = new Map<number, string | undefined>();

	constructor(base: string, meta: Metainfo) {
		this.base = base;
		this.meta = meta;
	}

	fileUrl(index: number): string | undefined {
		if (!this.urls.has(index)) {
			const file = this.meta.files[index];
			this.urls.set(index, file ? webSeedFileUrl(this.base, this.meta, file) : undefined);
			// Bounded: a session asks for a few files, but a torrent may have 100,000.
			if (this.urls.size > 4096) this.urls.delete(this.urls.keys().next().value!);
		}
		return this.urls.get(index);
	}

	/** The requests for [offset, offset + length); undefined if a file in it has no URL. */
	plan(offset: number, length: number): RangePlan | undefined {
		const requests: RangeRequest[] = [];
		const zeros: RangePlan["zeros"] = [];
		for (const span of spansOf(this.meta, offset, length)) {
			if (span.file === undefined) {
				zeros.push({ at: span.at, length: span.length });
				continue;
			}
			const url = this.fileUrl(span.file);
			if (url === undefined) return undefined;
			requests.push({ url, start: span.fileOffset, end: span.fileOffset + span.length - 1, at: span.at, fileLength: this.meta.files[span.file].length });
		}
		return { requests, zeros };
	}

	/** The requests that fetch piece `piece`. */
	piece(piece: number): RangePlan | undefined {
		return this.plan(piece * this.meta.pieceLength, pieceSize(this.meta, piece));
	}
}

/**
 * Why a web seed was closed: `network` (fetch failed: no CORS, DNS, refused,
 * reset), `timeout`, `http_4xx` / `http_5xx` / `status` (an error or
 * unexpected status), `no_range` (a 200 to a partial request), `bad_range`
 * (another range than asked), `bad_length`, `oversized` (more bytes than
 * asked), `short` (fewer), `redirect` (to a URL that is refused),
 * `internal` (a request it cannot serve: a bug, not the server's fault).
 */
export type WebSeedFailure = "network" | "timeout" | "http_4xx" | "http_5xx" | "status" | "no_range" | "bad_range" | "bad_length" | "oversized" | "short" | "redirect" | "internal";

export class WebSeedError extends Error {
	readonly reason: WebSeedFailure;
	/** Trying again cannot help (the server lacks Range support, refuses the file, sends other bytes). */
	readonly permanent: boolean;

	constructor(reason: WebSeedFailure, permanent: boolean) {
		super(`web seed: ${reason}`);
		this.name = "WebSeedError";
		this.reason = reason;
		this.permanent = permanent;
	}
}

export interface WebSeedTransportOptions {
	/** An accepted URL (checkWebSeedUrl). */
	url: string;
	meta: Metainfo;
	/** Checked again on a redirect. */
	policy: WebSeedPolicy;
	/** The fetch to use (tests); default globalThis.fetch. */
	fetch?: typeof fetch;
	/** HTTP requests in flight at once (default 3). */
	concurrency?: number;
	/** Adjacent blocks coalesced into one range, at most this many bytes (default 1 MiB). */
	maxRunBytes?: number;
	/** No response, or no body bytes, for this long: the request failed (default 20 s). */
	timeoutMs?: number;
}

const DEFAULT_CONCURRENCY = 3;
const DEFAULT_RUN_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;

interface Want {
	piece: number;
	begin: number;
	length: number;
	/** In the piece space. */
	offset: number;
	key: string;
	cancelled: boolean;
	run: Run | undefined;
}

interface Run {
	wants: Want[];
	offset: number;
	length: number;
	controller: AbortController;
	/** Wants answered (or skipped, cancelled) so far, in order. */
	next: number;
	abandoned: boolean;
}

/** A run whose blocks were all cancelled: not a failure. */
class Abandoned extends Error {}

function fastReserved(): Uint8Array {
	const r = new Uint8Array(8);
	r[RESERVED_FAST.byte] |= RESERVED_FAST.mask;
	return r;
}

function webSeedPeerId(): Uint8Array {
	const id = new Uint8Array(20);
	id.set(new TextEncoder().encode("-WS0001-"));
	crypto.getRandomValues(id.subarray(8));
	return id;
}

/** `bytes a-b/total` (total may be `*`). */
function parseContentRange(value: string): { start: number; end: number; total: number | undefined } | undefined {
	const m = /^\s*bytes\s+(\d{1,16})-(\d{1,16})\/(\d{1,16}|\*)\s*$/i.exec(value);
	if (!m) return undefined;
	return { start: Number(m[1]), end: Number(m[2]), total: m[3] === "*" ? undefined : Number(m[3]) };
}

/**
 * A web seed as a peer-wire stream (see the top of the file). Created once
 * the metadata is known; closed with `failure` set when the server fails.
 */
export class WebSeedTransport extends BufferedTransport {
	readonly remote: HandshakeInfo;
	readonly local: { reserved: Uint8Array };
	/** Why it closed, when the server failed (undefined: closed by the session, or open). */
	failure: WebSeedError | undefined;
	/** Body bytes read from the server, and HTTP requests made. */
	bytesRead = 0;
	requests = 0;
	private readonly map: WebSeedMap;
	private readonly meta: Metainfo;
	private readonly policy: WebSeedPolicy;
	private readonly fetchImpl: typeof fetch;
	private readonly concurrency: number;
	private readonly maxRun: number;
	private readonly timeoutMs: number;
	private readonly parser: WireParser;
	/** Requests not started yet, in the order they came (the picker's urgency). */
	private pending: Want[] = [];
	private readonly byOffset = new Map<number, Want>();
	private readonly wants = new Map<string, Want>();
	private readonly runs = new Set<Run>();

	constructor(options: WebSeedTransportOptions) {
		super();
		this.meta = options.meta;
		this.map = new WebSeedMap(options.url, options.meta);
		this.policy = options.policy;
		this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
		this.concurrency = Math.min(8, Math.max(1, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY)));
		this.maxRun = Math.max(BLOCK_SIZE, Math.floor(options.maxRunBytes ?? DEFAULT_RUN_BYTES));
		this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
		this.parser = new WireParser(geometryOf(options.meta));
		this.remote = { reserved: fastReserved(), peerId: webSeedPeerId() };
		this.local = { reserved: fastReserved() };
		// It has every piece and never chokes.
		const hello = new Uint8Array(10);
		hello.set(encodeMessage(MSG.HAVE_ALL), 0);
		hello.set(encodeMessage(MSG.UNCHOKE), 5);
		this.deliver(hello);
	}

	/** Messages from our PeerConnection: requests and cancels are acted on, the rest (interested, bitfield, keep-alives) means nothing here. */
	send(bytes: Uint8Array): void {
		if (this.closed) return;
		let messages;
		try {
			messages = this.parser.push(bytes);
		} catch {
			this.fail(new WebSeedError("internal", true));
			return;
		}
		for (const m of messages) {
			if (m.type === "request") this.want(m.piece, m.begin, m.length);
			else if (m.type === "cancel") this.cancelWant(m.piece, m.begin);
		}
		this.pump();
	}

	close(): void {
		this.stopRuns();
		this.finish();
	}

	/** Requests not answered yet (queued or in flight). */
	get outstanding(): number {
		return this.wants.size;
	}

	private fail(error: WebSeedError): void {
		if (this.closed) return;
		this.failure = error;
		this.stopRuns();
		this.finish(error);
	}

	private stopRuns(): void {
		for (const run of this.runs) {
			run.abandoned = true;
			run.controller.abort();
		}
		this.runs.clear();
		this.pending = [];
		this.byOffset.clear();
		this.wants.clear();
	}

	private want(piece: number, begin: number, length: number): void {
		const key = `${piece}:${begin}`;
		if (this.wants.has(key)) return;
		const size = pieceSize(this.meta, piece);
		const offset = piece * this.meta.pieceLength + begin;
		// (Our PeerConnection checks the same; a request the seed cannot name a URL for is refused.)
		if (length < 1 || length > BLOCK_SIZE || begin + length > size || this.map.plan(offset, length) === undefined) {
			queueMicrotask(() => {
				if (!this.closed) this.deliver(encodeRequest(MSG.REJECT, piece, begin, length));
			});
			return;
		}
		const w: Want = { piece, begin, length, offset, key, cancelled: false, run: undefined };
		this.wants.set(key, w);
		this.pending.push(w);
		this.byOffset.set(offset, w);
	}

	private cancelWant(piece: number, begin: number): void {
		const key = `${piece}:${begin}`;
		const w = this.wants.get(key);
		if (!w) return;
		this.wants.delete(key);
		w.cancelled = true;
		const run = w.run;
		if (!run) {
			this.pending = this.pending.filter((p) => p !== w);
			if (this.byOffset.get(w.offset) === w) this.byOffset.delete(w.offset);
			return;
		}
		// Every block still due from this run is cancelled: stop downloading it.
		if (run.wants.slice(run.next).every((x) => x.cancelled)) {
			run.abandoned = true;
			run.controller.abort();
			this.runs.delete(run);
			queueMicrotask(() => this.pump());
		}
	}

	/** Start runs of adjacent blocks while there is room. */
	private pump(): void {
		while (!this.closed && this.runs.size < this.concurrency && this.pending.length > 0) {
			const first = this.pending.shift()!;
			if (this.byOffset.get(first.offset) === first) this.byOffset.delete(first.offset);
			const wants = [first];
			let end = first.offset + first.length;
			for (;;) {
				const next = this.byOffset.get(end);
				if (!next || end + next.length - first.offset > this.maxRun) break;
				this.byOffset.delete(end);
				wants.push(next);
				end += next.length;
			}
			if (wants.length > 1) {
				const taken = new Set(wants);
				this.pending = this.pending.filter((p) => !taken.has(p));
			}
			const run: Run = { wants, offset: first.offset, length: end - first.offset, controller: new AbortController(), next: 0, abandoned: false };
			for (const w of wants) w.run = run;
			this.runs.add(run);
			void this.execute(run);
		}
	}

	private async execute(run: Run): Promise<void> {
		const plan = this.map.plan(run.offset, run.length);
		if (!plan) {
			// Not reachable (each block was checked), but never fetch what cannot be named.
			this.fail(new WebSeedError("internal", true));
			return;
		}
		// Zeros (padding) are already in the buffer.
		const buffer = new Uint8Array(run.length);
		const steps: { at: number; length: number; request?: RangeRequest }[] = [
			...plan.zeros,
			...plan.requests.map((r) => ({ at: r.at, length: r.end - r.start + 1, request: r })),
		].sort((a, b) => a.at - b.at);
		try {
			for (const step of steps) {
				if (step.request) await this.get(run, step.request, buffer);
				this.answer(run, buffer, step.at + step.length);
				if (run.abandoned || this.closed) return;
			}
		} catch (e) {
			if (run.abandoned || this.closed || e instanceof Abandoned) return;
			this.fail(e instanceof WebSeedError ? e : new WebSeedError("network", false));
			return;
		}
		this.runs.delete(run);
		this.pump();
	}

	/** Send the blocks of `run` whose bytes are all in (the first `ready` bytes of the run). */
	private answer(run: Run, buffer: Uint8Array, ready: number): void {
		while (run.next < run.wants.length) {
			const w = run.wants[run.next];
			const from = w.offset - run.offset;
			if (from + w.length > ready) return;
			run.next++;
			if (w.cancelled || this.closed) continue;
			this.wants.delete(w.key);
			const payload = new Uint8Array(8 + w.length);
			const view = new DataView(payload.buffer);
			view.setUint32(0, w.piece);
			view.setUint32(4, w.begin);
			payload.set(buffer.subarray(from, from + w.length), 8);
			this.deliver(encodeMessage(MSG.PIECE, payload));
		}
	}

	/** One Range request into `buffer` (at `request.at`), checked as described at the top of the file. */
	private async get(run: Run, request: RangeRequest, buffer: Uint8Array): Promise<void> {
		const expected = request.end - request.start + 1;
		const controller = run.controller;
		let timedOut = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const arm = () => {
			if (timer !== undefined) clearTimeout(timer);
			timer = setTimeout(() => {
				timedOut = true;
				controller.abort();
			}, this.timeoutMs);
		};
		const failed = (e: unknown): Error => {
			if (e instanceof WebSeedError) return e;
			if (run.abandoned) return new Abandoned();
			return new WebSeedError(timedOut ? "timeout" : "network", false);
		};
		arm();
		this.requests++;
		try {
			let res: Response;
			try {
				res = await this.fetchImpl(request.url, {
					method: "GET",
					headers: { Range: `bytes=${request.start}-${request.end}` },
					credentials: "omit",
					mode: "cors",
					redirect: "follow",
					cache: "no-store",
					referrerPolicy: "no-referrer",
					signal: controller.signal,
				});
			} catch (e) {
				throw failed(e);
			}
			const refuse = (reason: WebSeedFailure, permanent: boolean): WebSeedError => {
				// The body is never read.
				void res.body?.cancel().catch(() => {});
				return new WebSeedError(reason, permanent);
			};
			if (res.redirected && checkWebSeedUrl(res.url, this.policy) === undefined) throw refuse("redirect", true);
			if (res.status === 206) {
				const header = res.headers.get("content-range");
				// Without Access-Control-Expose-Headers the header is hidden: the length check (and the hash) then decide.
				if (header !== null) {
					const range = parseContentRange(header);
					if (!range || range.start !== request.start || range.end !== request.end || (range.total !== undefined && range.total !== request.fileLength)) {
						throw refuse("bad_range", true);
					}
				}
			} else if (res.status === 200) {
				// No Range support: only a request for the whole file can be answered with it.
				if (request.start !== 0 || expected !== request.fileLength) throw refuse("no_range", true);
			} else if (res.status >= 400 && res.status < 500) {
				throw refuse("http_4xx", res.status !== 408 && res.status !== 429);
			} else if (res.status >= 500) {
				throw refuse("http_5xx", false);
			} else {
				throw refuse("status", true);
			}
			const declared = res.headers.get("content-length");
			if (declared !== null && declared.trim() !== String(expected)) throw refuse("bad_length", true);
			if (!res.body) throw refuse("short", false);
			const reader = res.body.getReader();
			let got = 0;
			for (;;) {
				arm();
				const chunk = await reader.read().catch((e: unknown) => {
					throw failed(e);
				});
				if (chunk.done) break;
				const bytes = chunk.value;
				if (got + bytes.length > expected) {
					void reader.cancel().catch(() => {});
					controller.abort();
					throw new WebSeedError("oversized", true);
				}
				buffer.set(bytes, request.at + got);
				got += bytes.length;
				this.bytesRead += bytes.length;
				this.answer(run, buffer, request.at + got);
				if (run.abandoned) {
					void reader.cancel().catch(() => {});
					throw new Abandoned();
				}
			}
			if (got < expected) throw new WebSeedError("short", false);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}
}
