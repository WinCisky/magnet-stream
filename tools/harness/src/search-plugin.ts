import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";

/** What a route does instead of answering as it should. Fields add up: a late error without CORS is one fault. */
export interface PluginFault {
	delayMs?: number;
	/** Takes the request and never answers. */
	silent?: boolean;
	status?: number;
	/** Added to the answer, or replacing its own. */
	headers?: Record<string, string>;
	cors?: false;
	/** A 302 to this address. */
	redirect?: string;
	/** Sent as it is: not JSON, over a limit, … */
	body?: string | Uint8Array;
	gzip?: boolean;
	/** Sends 64 KiB at a time until the client hangs up. */
	endless?: boolean;
	/** Starts its answer, then sends one byte every 100 ms until the client hangs up. */
	trickle?: boolean;
}

export type PluginRoute = "manifest" | "list" | "search" | "resolve";

export interface PluginRequest {
	method: string;
	path: string;
	query: Record<string, string>;
	/** The query as it was sent. */
	search: string;
	headers: http.IncomingHttpHeaders;
	/** Bytes of body sent so far. */
	sent: number;
	/** Whether the client hung up before the whole answer was sent. */
	aborted: boolean;
}

type ResultPages = readonly (readonly unknown[])[];

export interface FakePluginOptions {
	port?: number;
	/** Fields that replace those of the default manifest and list; undefined takes one away. */
	manifest?: Record<string, unknown>;
	list?: Record<string, unknown>;
	/** The results, page by page, as they are: nothing is checked here. The same for every search, or by its words. */
	pages?: ResultPages | ((q: string) => ResultPages);
	/** What each `ref` resolves to: a magnet, or the bytes of a .torrent file. */
	resolve?: Record<string, string | Uint8Array>;
	faults?: Partial<Record<PluginRoute, PluginFault>>;
}

export interface FakePlugin {
	url: string;
	/** The address a user would type. */
	manifestUrl: string;
	listUrl: string;
	port: number;
	requests: PluginRequest[];
	setFault(route: PluginRoute, fault: PluginFault | null): void;
	close(): Promise<void>;
}

const ROUTES: Record<string, PluginRoute> = { "/manifest.json": "manifest", "/list.json": "list", "/search": "search", "/resolve": "resolve" };

export const FAKE_RESULTS: readonly unknown[] = [
	{ title: "First film", magnet: `magnet:?xt=urn:btih:${"1".repeat(40)}`, size: 1_500_000_000, seeders: 12, leechers: 3, published: "2008-05-30" },
	{ title: "Second film", ref: "/torrent/2" },
];

export async function startFakePlugin(options: FakePluginOptions = {}): Promise<FakePlugin> {
	const requests: PluginRequest[] = [];
	const faults: Partial<Record<PluginRoute, PluginFault>> = { ...options.faults };
	const given = options.pages ?? [FAKE_RESULTS];
	const resolvable = options.resolve ?? { "/torrent/2": `magnet:?xt=urn:btih:${"2".repeat(40)}` };

	const answer = (route: PluginRoute, query: URLSearchParams): { status: number; type?: string; body: unknown } => {
		switch (route) {
			case "manifest":
				return {
					status: 200,
					body: {
						schema: "magnet-stream.search-plugin/1",
						id: "org.example.fake",
						name: "Fake plugin",
						version: "1.0.0",
						description: "Films that don't exist.",
						search: "/search",
						resolve: "/resolve",
						...options.manifest,
					},
				};
			case "list":
				return {
					status: 200,
					body: { schema: "magnet-stream.search-list/1", name: "Fake list", plugins: [{ name: "Fake plugin", manifest: "/manifest.json" }], ...options.list },
				};
			case "search": {
				const pages = typeof given === "function" ? given(query.get("q") ?? "") : given;
				const at = Number(query.get("cursor") ?? 0);
				return {
					status: 200,
					body: { schema: "magnet-stream.search-results/1", results: pages[at] ?? [], ...(at + 1 < pages.length ? { next: String(at + 1) } : {}) },
				};
			}
			case "resolve": {
				const found = resolvable[query.get("ref") ?? ""];
				if (found === undefined) return { status: 404, body: { error: "not found" } };
				return typeof found === "string" ? { status: 200, body: { magnet: found } } : { status: 200, type: "application/x-bittorrent", body: found };
			}
		}
	};

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const seen: PluginRequest = {
			method: req.method ?? "",
			path: url.pathname,
			query: Object.fromEntries(url.searchParams),
			search: url.search,
			headers: req.headers,
			sent: 0,
			aborted: false,
		};
		requests.push(seen);
		res.on("close", () => (seen.aborted = !res.writableFinished));
		const route = req.method === "GET" ? ROUTES[url.pathname] : undefined;
		const fault = (route && faults[route]) ?? {};
		if (fault.delayMs) await sleep(fault.delayMs);
		if (fault.silent || res.destroyed) return;

		const normal = route ? answer(route, url.searchParams) : { status: req.method === "GET" ? 404 : 405, body: { error: "not found" } };
		res.statusCode = fault.status ?? (fault.redirect === undefined ? normal.status : 302);
		if (fault.cors !== false) res.setHeader("access-control-allow-origin", "*");
		if (fault.redirect !== undefined) res.setHeader("location", fault.redirect);
		res.setHeader("content-type", ("type" in normal && normal.type) || "application/json");
		for (const [name, value] of Object.entries(fault.headers ?? {})) res.setHeader(name, value);
		if (fault.endless || fault.trickle) {
			const [bytes, everyMs] = fault.endless ? [64 * 1024, 1] : [1, 100];
			while (!res.destroyed) {
				res.write(Buffer.alloc(bytes, " "));
				seen.sent += bytes;
				await sleep(everyMs);
			}
			return;
		}
		const content = fault.body ?? (normal.body instanceof Uint8Array ? normal.body : JSON.stringify(normal.body));
		const body = fault.gzip ? gzipSync(content) : Buffer.from(content);
		if (fault.gzip) res.setHeader("content-encoding", "gzip");
		seen.sent = body.length;
		res.end(body);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port ?? 0, "127.0.0.1", resolve);
	});
	const { port } = server.address() as { port: number };
	const url = `http://127.0.0.1:${port}`;
	return {
		url,
		manifestUrl: `${url}/manifest.json`,
		listUrl: `${url}/list.json`,
		port,
		requests,
		setFault: (route, fault) => {
			if (fault) faults[route] = fault;
			else delete faults[route];
		},
		close: () =>
			new Promise((done) => {
				server.closeAllConnections();
				server.close(() => done());
			}),
	};
}
