import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { FakeTorrent } from "./torrent.ts";

export interface WebSeedBehaviour {
	cors?: boolean;
	exposeRange?: boolean;
	ranges?: boolean;
	status?: number;
	failFirst?: number;
	corrupt?: boolean;
	extraBytes?: number;
	shortBytes?: number;
	wrongRange?: boolean;
	delayMs?: number;
	prefix?: string;
}

export interface WebSeedStats {
	requests: number;
	preflights: number;
	served: number;
	log: string[];
}

export interface FakeWebSeed {
	url: string;
	stats: WebSeedStats;
	close(): Promise<void>;
}

export async function startFakeWebSeed(torrent: FakeTorrent, behaviour: WebSeedBehaviour = {}): Promise<FakeWebSeed> {
	const prefix = behaviour.prefix ?? "/files/";
	const multi = torrent.files.length > 1 || torrent.files[0].path !== torrent.name;
	const files = new Map<string, Uint8Array>();
	for (const f of torrent.files) {
		if (f.pad) continue;
		const path = multi ? `${torrent.name}/${f.path}` : torrent.name;
		files.set(path, torrent.data.subarray(f.offset, f.offset + f.length));
	}
	const stats: WebSeedStats = { requests: 0, preflights: 0, served: 0, log: [] };
	const cors = behaviour.cors ?? true;
	const corsHeaders = (): Record<string, string> =>
		cors
			? {
					"access-control-allow-origin": "*",
					...(behaviour.exposeRange === false ? {} : { "access-control-expose-headers": "Content-Range, Content-Length" }),
				}
			: {};

	const handle = (req: IncomingMessage, res: ServerResponse): void => {
		if (req.method === "OPTIONS") {
			stats.preflights++;
			res.writeHead(204, cors ? { ...corsHeaders(), "access-control-allow-headers": "Range", "access-control-allow-methods": "GET" } : {}).end();
			return;
		}
		stats.requests++;
		const url = new URL(req.url ?? "/", "http://x");
		const range = req.headers.range ?? "";
		stats.log.push(`${url.pathname} ${range}`);
		if (stats.log.length > 200) stats.log.shift();
		if (behaviour.status !== undefined) {
			res.writeHead(behaviour.status, corsHeaders()).end("no");
			return;
		}
		if (behaviour.failFirst !== undefined && stats.requests <= behaviour.failFirst) {
			res.writeHead(503, corsHeaders()).end("busy");
			return;
		}
		if (!url.pathname.startsWith(prefix)) {
			res.writeHead(404, corsHeaders()).end();
			return;
		}
		let path: string;
		try {
			path = url.pathname.slice(prefix.length).split("/").map(decodeURIComponent).join("/");
		} catch {
			res.writeHead(400, corsHeaders()).end();
			return;
		}
		const file = files.get(path);
		if (!file) {
			res.writeHead(404, corsHeaders()).end();
			return;
		}
		const m = /^bytes=(\d+)-(\d*)$/.exec(range);
		let status = 200;
		let start = 0;
		let end = file.length - 1;
		if (m && behaviour.ranges !== false) {
			start = Number(m[1]);
			end = m[2] === "" ? file.length - 1 : Math.min(Number(m[2]), file.length - 1);
			if (start >= file.length || end < start) {
				res.writeHead(416, { ...corsHeaders(), "content-range": `bytes */${file.length}` }).end();
				return;
			}
			status = 206;
		}
		let body = Buffer.from(file.subarray(start, end + 1));
		if (behaviour.corrupt && body.length > 0) {
			body = Buffer.from(body);
			body[0] ^= 0xff;
		}
		const headers: Record<string, string> = { ...corsHeaders(), "content-type": "application/octet-stream", "accept-ranges": "bytes" };
		if (status === 206) headers["content-range"] = behaviour.wrongRange ? `bytes ${start + 1}-${end + 1}/${file.length}` : `bytes ${start}-${end}/${file.length}`;
		if (behaviour.extraBytes) body = Buffer.concat([body, Buffer.alloc(behaviour.extraBytes, 7)]);
		else if (behaviour.shortBytes) body = body.subarray(0, Math.max(0, body.length - behaviour.shortBytes));
		else headers["content-length"] = String(body.length);
		res.writeHead(status, headers);
		const chunk = 64 * 1024;
		let at = 0;
		const write = (): void => {
			while (at < body.length) {
				const piece = body.subarray(at, at + chunk);
				at += piece.length;
				stats.served += piece.length;
				if (!res.write(piece)) {
					res.once("drain", write);
					return;
				}
			}
			res.end();
		};
		res.on("error", () => {});
		write();
	};

	const server = createServer((req, res) => {
		if (behaviour.delayMs) setTimeout(() => handle(req, res), behaviour.delayMs);
		else handle(req, res);
	});
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
	const port = (server.address() as AddressInfo).port;
	return {
		url: `http://127.0.0.1:${port}${prefix}`,
		stats,
		close: () =>
			new Promise<void>((ok) => {
				server.closeAllConnections();
				server.close(() => ok());
			}),
	};
}
