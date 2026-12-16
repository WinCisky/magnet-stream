// Throw-away Cast spike server (U4-01, docs/decisions/cast.md). Not shipped.
//
//   node tools/spike/cast/server.ts [--port 8790] [--lan]
//        [--media <dir>] [--make-media] [--cert cert.pem --key key.pem]
//
// - `public/` (the spike pages) with the site's own isolation headers: the
//   `/*` block of apps/web/public/_headers (COOP same-origin, COEP
//   require-corp, CORP same-origin…), exactly what Cloudflare Pages sends.
//   A page asked with `?isolation=off` gets none of them (the comparison).
// - `/media/<file>` from `--media` (default: a folder in the OS temp dir;
//   `--make-media` fills it with the codec matrix, media.ts): Range, CORS
//   and CORP cross-origin, i.e. a URL a Cast device could fetch by itself.
//   Only .mp4/.m4v/.webm/.mkv files; `/media/index.json` lists them.
// - Listens on 127.0.0.1 only, unless `--lan`: then on every interface, so
//   a Chromecast or a phone on the LAN can load the pages (the receiver
//   registered as http://<LAN IP>:<port>/receiver.html; the Cast console
//   allows HTTP for unpublished apps, not localhost). `--cert/--key` serve
//   HTTPS (a phone as sender needs a secure context).
//
// The access log has the method, the status and, outside /media/, the
// path: no client address, no media file name.

import { createReadStream, existsSync, readFileSync, statSync, type ReadStream } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { listMedia, makeMedia, MIME_BY_EXT } from "./media.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
export const PUBLIC_DIR = join(HERE, "public");
export const SITE_HEADERS_FILE = resolve(HERE, "../../../apps/web/public/_headers");
export const DEFAULT_MEDIA_DIR = join(tmpdir(), "magnet-stream-cast-media");

/** What `public/` may serve: nothing else, whatever lies there. */
const TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
};

/** Cloudflare Pages `_headers`: path pattern → headers (only what the site's file uses). */
export function parseHeadersFile(text: string): Map<string, Record<string, string>> {
	const rules = new Map<string, Record<string, string>>();
	let current: Record<string, string> | null = null;
	for (const raw of text.split("\n")) {
		const line = raw.replace(/\r$/, "");
		if (line.trim() === "" || line.trim().startsWith("#")) continue;
		if (!/^\s/.test(line)) {
			current = {};
			rules.set(line.trim(), current);
			continue;
		}
		const colon = line.indexOf(":");
		if (!current || colon < 0) throw new Error(`_headers: unexpected line ${JSON.stringify(line)}`);
		current[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
	}
	return rules;
}

/** The headers the site sends on every path (`/*`). */
export function siteHeaders(file = SITE_HEADERS_FILE): Record<string, string> {
	const all = parseHeadersFile(readFileSync(file, "utf8")).get("/*");
	if (!all) throw new Error(`${file} has no /* block`);
	return all;
}

export interface SpikeServer {
	url: string;
	port: number;
	mediaDir: string;
	close(): Promise<void>;
}

export interface ServerOptions {
	port?: number;
	host?: string;
	mediaDir?: string;
	cert?: string;
	key?: string;
	quiet?: boolean;
}

export async function startServer(options: ServerOptions = {}): Promise<SpikeServer> {
	const isolation = siteHeaders();
	const mediaDir = resolve(options.mediaDir ?? DEFAULT_MEDIA_DIR);
	const log = options.quiet ? () => {} : (line: string) => console.log(line);
	const handler = (req: IncomingMessage, res: ServerResponse) => {
		res.on("finish", () => {
			const path = (req.url ?? "").split("?")[0] ?? "";
			log(`${req.method} ${path.startsWith("/media/") ? "/media/…" : path} ${res.statusCode}`);
		});
		try {
			handle(req, res, isolation, mediaDir);
		} catch (e) {
			if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" }).end(e instanceof Error ? e.message : "error");
		}
	};
	const tls = options.cert && options.key;
	const server = tls ? createHttpsServer({ cert: readFileSync(options.cert!), key: readFileSync(options.key!) }, handler) : createHttpServer(handler);
	await new Promise<void>((ok, fail) => {
		server.once("error", fail);
		server.listen(options.port ?? 8790, options.host ?? "127.0.0.1", () => ok());
	});
	const port = (server.address() as AddressInfo).port;
	const scheme = tls ? "https" : "http";
	return {
		url: `${scheme}://localhost:${port}`,
		port,
		mediaDir,
		close: () => new Promise((ok) => server.close(() => ok())),
	};
}

function handle(req: IncomingMessage, res: ServerResponse, isolation: Record<string, string>, mediaDir: string): void {
	const url = new URL(req.url ?? "/", "http://spike.invalid");
	if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
		res.writeHead(405).end();
		return;
	}
	if (url.pathname === "/media/index.json") {
		send(res, 200, { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" }, JSON.stringify(listMedia(mediaDir)));
		return;
	}
	if (url.pathname.startsWith("/media/")) {
		serveMedia(req, res, mediaDir, decodeURIComponent(url.pathname.slice("/media/".length)));
		return;
	}
	const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
	const file = inside(PUBLIC_DIR, rel);
	if (!file || TYPES[extname(file)] === undefined || !existsSync(file) || !statSync(file).isFile()) {
		send(res, 404, { "content-type": "text/plain" }, "not found");
		return;
	}
	const headers: Record<string, string> = {
		"content-type": TYPES[extname(file)]!,
		"cache-control": "no-store",
		...(url.searchParams.get("isolation") === "off" ? {} : isolation),
	};
	if (rel === "sw.js") headers["service-worker-allowed"] = "/";
	res.writeHead(200, headers);
	if (req.method === "HEAD") res.end();
	else pipeFile(createReadStream(file), res);
}

/** A media file with one byte range, readable from any origin (as a Cast device would fetch it). */
function serveMedia(req: IncomingMessage, res: ServerResponse, mediaDir: string, name: string): void {
	const cors = {
		"access-control-allow-origin": "*",
		"access-control-allow-headers": "range",
		"access-control-expose-headers": "content-range, content-length, accept-ranges",
		"cross-origin-resource-policy": "cross-origin",
		"cache-control": "no-store",
	};
	if (req.method === "OPTIONS") {
		res.writeHead(204, cors).end();
		return;
	}
	const file = inside(mediaDir, name);
	const type = MIME_BY_EXT[extname(name).toLowerCase()];
	if (!file || !type || name.includes("/") || !existsSync(file) || !statSync(file).isFile()) {
		send(res, 404, { ...cors, "content-type": "text/plain" }, "not found");
		return;
	}
	const size = statSync(file).size;
	const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
	let start = 0;
	let end = size - 1;
	let status = 200;
	if (range && (range[1] !== "" || range[2] !== "")) {
		if (range[1] === "") {
			start = Math.max(0, size - Number(range[2]));
		} else {
			start = Number(range[1]);
			if (range[2] !== "") end = Math.min(end, Number(range[2]));
		}
		if (start >= size || start > end) {
			send(res, 416, { ...cors, "content-range": `bytes */${size}` }, "");
			return;
		}
		status = 206;
	}
	res.writeHead(status, {
		...cors,
		"content-type": type,
		"accept-ranges": "bytes",
		"content-length": String(end - start + 1),
		...(status === 206 ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
	});
	if (req.method === "HEAD") res.end();
	else pipeFile(createReadStream(file, { start, end }), res);
}

/** A read error (file gone, I/O) ends the response instead of throwing out of the server. */
function pipeFile(stream: ReadStream, res: ServerResponse): void {
	stream.on("error", () => res.destroy());
	stream.pipe(res);
}

function inside(root: string, rel: string): string | null {
	const full = normalize(join(root, rel));
	return full === root || full.startsWith(root + sep) ? full : null;
}

function send(res: ServerResponse, status: number, headers: Record<string, string>, body: string): void {
	res.writeHead(status, headers).end(body);
}

function lanAddresses(): string[] {
	return Object.values(networkInterfaces())
		.flat()
		.filter((a) => a && a.family === "IPv4" && !a.internal)
		.map((a) => a!.address);
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			port: { type: "string", default: "8790" },
			lan: { type: "boolean", default: false },
			media: { type: "string" },
			"make-media": { type: "boolean", default: false },
			cert: { type: "string" },
			key: { type: "string" },
		},
	});
	const port = Number(values.port);
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port: 0…65535");
	if (Boolean(values.cert) !== Boolean(values.key)) throw new Error("--cert and --key go together");
	const mediaDir = resolve(values.media ?? DEFAULT_MEDIA_DIR);
	if (values["make-media"]) {
		console.log(`making the test media in ${mediaDir} (ffmpeg)…`);
		for (const r of makeMedia(mediaDir)) console.log(`  ${r.file}: ${r.made ? "made" : r.reason}`);
	}
	const server = await startServer({ port, host: values.lan ? "0.0.0.0" : "127.0.0.1", mediaDir, cert: values.cert, key: values.key });
	const scheme = values.cert ? "https" : "http";
	console.log(`Cast spike on ${server.url}/ (media: ${mediaDir}, ${listMedia(mediaDir).length} files)`);
	if (values.lan) {
		for (const ip of lanAddresses()) console.log(`  LAN: ${scheme}://${ip}:${server.port}/  · receiver URL to register: ${scheme}://${ip}:${server.port}/receiver.html`);
		console.log("  Listening on every interface (--lan): stop the server after the test.");
	} else {
		console.log("  Loopback only: add --lan for a Cast device or a phone.");
	}
	console.log("Pages: / (index), /remote-playback.html (A), /sender.html (B). Add ?isolation=off for a page without COOP/COEP.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((e: unknown) => {
		console.error(e instanceof Error ? e.message : e);
		process.exit(1);
	});
}
