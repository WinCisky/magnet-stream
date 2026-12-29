// Search plugins spike (SP0-01), throw-away: the site's page over https and a scriptable "plugin".
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { siteHeaders } from "../cast/server.ts";

export interface Seen {
	method: string;
	path: string;
	headers: IncomingHttpHeaders;
}

export interface Endless {
	sent: number;
	closedAfterMs: number | null;
}

export interface SpikeServer {
	port: number;
	seen: Seen[];
	endless: Endless[];
	close(): Promise<void>;
}

export function makeCertificate(dir: string, names: string[]): { cert: string; key: string } {
	const cert = join(dir, "cert.pem");
	const key = join(dir, "key.pem");
	const r = spawnSync("openssl", [
		"req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", `/CN=${names[0]}`,
		"-addext", `subjectAltName=${names.map((n) => `DNS:${n}`).join(",")}`, "-keyout", key, "-out", cert,
	], { encoding: "utf8" });
	if (r.status !== 0) throw new Error(`openssl: ${r.stderr}`);
	return { cert, key };
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

async function listen(handler: Handler, tls: { cert: string; key: string } | null, host: string): Promise<{ port: number; close(): Promise<void> }> {
	const server = tls ? createHttpsServer({ cert: readFileSync(tls.cert), key: readFileSync(tls.key) }, handler) : createHttpServer(handler);
	await new Promise<void>((ok, fail) => {
		server.once("error", fail);
		server.listen(0, host, ok);
	});
	return {
		port: (server.address() as AddressInfo).port,
		close: () =>
			new Promise((ok) => {
				server.close(() => ok());
				server.closeAllConnections();
			}),
	};
}

export async function startSite(tls: { cert: string; key: string }): Promise<SpikeServer> {
	const seen: Seen[] = [];
	const { port, close } = await listen((_req, res) => {
		res.writeHead(200, { ...siteHeaders(), "content-type": "text/html; charset=utf-8" });
		res.end("<!doctype html><title>search spike</title>");
	}, tls, "127.0.0.1");
	return { port, seen, endless: [], close };
}

const CORS = { "access-control-allow-origin": "*" };
const JSON_TYPE = { "content-type": "application/json" };

export async function startPlugin(tls: { cert: string; key: string } | null, host = "127.0.0.1"): Promise<SpikeServer> {
	const seen: Seen[] = [];
	const endless: Endless[] = [];
	const handler: Handler = (req, res) => {
		const url = new URL(req.url ?? "/", "http://x");
		seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers });
		const to = url.searchParams.get("to") ?? "/ok";
		switch (url.pathname) {
			case "/ok":
				res.writeHead(200, { ...CORS, ...JSON_TYPE }).end('{"ok":true}');
				return;
			case "/no-cors":
				res.writeHead(200, JSON_TYPE).end('{"ok":true}');
				return;
			case "/500":
				res.writeHead(500, { ...CORS, ...JSON_TYPE }).end("{}");
				return;
			case "/500-no-cors":
				res.writeHead(500, JSON_TYPE).end("{}");
				return;
			case "/429":
				res.writeHead(429, { ...CORS, "retry-after": "7" }).end();
				return;
			case "/429-exposed":
				res.writeHead(429, { ...CORS, "retry-after": "7", "access-control-expose-headers": "Retry-After" }).end();
				return;
			case "/redirect":
				res.writeHead(302, { ...CORS, location: to }).end();
				return;
			case "/redirect-no-cors":
				res.writeHead(302, { location: to }).end();
				return;
			case "/gzip":
				res.writeHead(200, { ...CORS, ...JSON_TYPE, "content-encoding": "gzip" }).end(gzipSync(Buffer.alloc(4 * 1024 * 1024, 0x20)));
				return;
			case "/silent":
				return;
			case "/endless": {
				// 64 KiB every 5 ms until the browser hangs up.
				const entry: Endless = { sent: 0, closedAfterMs: null };
				endless.push(entry);
				const started = Date.now();
				const chunk = Buffer.alloc(64 * 1024, 0x20);
				res.writeHead(200, { ...CORS, ...JSON_TYPE });
				const timer = setInterval(() => {
					if (res.writableNeedDrain) return;
					res.write(chunk);
					entry.sent += chunk.length;
				}, 5);
				res.on("close", () => {
					clearInterval(timer);
					entry.closedAfterMs = Date.now() - started;
				});
				return;
			}
			default:
				res.writeHead(404, CORS).end();
		}
	};
	const { port, close } = await listen(handler, tls, host);
	return { port, seen, endless, close };
}
