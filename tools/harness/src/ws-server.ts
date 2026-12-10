// A minimal WebSocket server (RFC 6455) on node:http, for tests: text and
// binary messages, fragmented frames, ping/pong, close. No extensions, no
// dependency. Used by the fake WebSocket tracker and the WebSocket-to-TCP
// bridge (M5-03).

import { createHash } from "node:crypto";
import http from "node:http";
import type { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export interface WsConnection {
	/** The request path and query (`/announce`, `/bridge?…`). */
	readonly path: string;
	/** The `Origin` header, if any. */
	readonly origin: string | undefined;
	send(data: string | Uint8Array): void;
	close(code?: number): void;
	readonly closed: boolean;
	onMessage: ((data: string | Buffer) => void) | undefined;
	onClose: (() => void) | undefined;
}

export interface WsServer {
	/** `ws://<host>:<port>` */
	url: string;
	port: number;
	connections: Set<WsConnection>;
	close(): Promise<void>;
}

export interface WsServerOptions {
	host?: string;
	port?: number;
	/** Largest message accepted (default 1 MiB): a larger one closes the connection. */
	maxMessage?: number;
	onConnection(conn: WsConnection): void;
	/** Plain HTTP requests (default 404). */
	onRequest?(req: http.IncomingMessage, res: http.ServerResponse): void;
}

export function startWsServer(opts: WsServerOptions): Promise<WsServer> {
	const host = opts.host ?? "127.0.0.1";
	const maxMessage = opts.maxMessage ?? 1024 * 1024;
	const connections = new Set<WsConnection>();
	const sockets = new Set<Duplex>();
	const server = http.createServer((req, res) => {
		if (opts.onRequest) opts.onRequest(req, res);
		else res.writeHead(404).end();
	});
	server.on("upgrade", (req, socket: Duplex) => {
		const key = req.headers["sec-websocket-key"];
		if (typeof key !== "string" || (req.headers.upgrade ?? "").toLowerCase() !== "websocket") {
			socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
			return;
		}
		const accept = createHash("sha1").update(key + GUID).digest("base64");
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
		sockets.add(socket);
		const conn = wrap(socket, req.url ?? "/", typeof req.headers.origin === "string" ? req.headers.origin : undefined, maxMessage);
		connections.add(conn);
		socket.on("close", () => {
			sockets.delete(socket);
			connections.delete(conn);
		});
		opts.onConnection(conn);
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(opts.port ?? 0, host, () => {
			const { port } = server.address() as { port: number };
			resolve({
				url: `ws://${host}:${port}`,
				port,
				connections,
				close: () =>
					new Promise<void>((done) => {
						for (const s of sockets) s.destroy();
						server.close(() => done());
					}),
			});
		});
	});
}

function wrap(socket: Duplex, path: string, origin: string | undefined, maxMessage: number): WsConnection {
	let buf = Buffer.alloc(0);
	let parts: Buffer[] = [];
	let partOpcode = 0;
	let closed = false;
	const frame = (opcode: number, payload: Buffer) => {
		const len = payload.length;
		const head = len < 126 ? Buffer.from([0x80 | opcode, len]) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
		if (len >= 126 && len < 65536) {
			head[0] = 0x80 | opcode;
			head[1] = 126;
			head.writeUInt16BE(len, 2);
		} else if (len >= 65536) {
			head[0] = 0x80 | opcode;
			head[1] = 127;
			head.writeBigUInt64BE(BigInt(len), 2);
		}
		if (!socket.destroyed) socket.write(Buffer.concat([head, payload]));
	};
	const conn: WsConnection = {
		path,
		origin,
		get closed() {
			return closed;
		},
		send(data) {
			if (closed) return;
			if (typeof data === "string") frame(1, Buffer.from(data, "utf8"));
			else frame(2, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
		},
		close(code = 1000) {
			if (closed) return;
			closed = true;
			const payload = Buffer.alloc(2);
			payload.writeUInt16BE(code);
			frame(8, payload);
			socket.end();
			conn.onClose?.();
		},
		onMessage: undefined,
		onClose: undefined,
	};
	const end = () => {
		if (closed) return;
		closed = true;
		conn.onClose?.();
	};
	socket.on("close", end);
	socket.on("error", end);
	socket.on("data", (chunk: Buffer) => {
		buf = Buffer.concat([buf, chunk]);
		for (;;) {
			if (buf.length < 2) return;
			const fin = (buf[0] & 0x80) !== 0;
			const opcode = buf[0] & 0x0f;
			const masked = (buf[1] & 0x80) !== 0;
			let len = buf[1] & 0x7f;
			let at = 2;
			if (len === 126) {
				if (buf.length < 4) return;
				len = buf.readUInt16BE(2);
				at = 4;
			} else if (len === 127) {
				if (buf.length < 10) return;
				const big = buf.readBigUInt64BE(2);
				if (big > BigInt(maxMessage)) return conn.close(1009);
				len = Number(big);
				at = 10;
			}
			if (len > maxMessage) return conn.close(1009);
			const maskAt = at;
			if (masked) at += 4;
			if (buf.length < at + len) return;
			const payload = Buffer.from(buf.subarray(at, at + len));
			if (masked) for (let i = 0; i < len; i++) payload[i] ^= buf[maskAt + (i & 3)];
			buf = buf.subarray(at + len);
			if (opcode === 8) {
				conn.close(1000);
				return;
			}
			if (opcode === 9) {
				frame(10, payload);
				continue;
			}
			if (opcode === 10) continue;
			if (opcode === 1 || opcode === 2) {
				parts = [payload];
				partOpcode = opcode;
			} else if (opcode === 0) parts.push(payload);
			else return conn.close(1002);
			if (parts.reduce((n, p) => n + p.length, 0) > maxMessage) return conn.close(1009);
			if (!fin) continue;
			const message = Buffer.concat(parts);
			parts = [];
			conn.onMessage?.(partOpcode === 1 ? message.toString("utf8") : message);
		}
	});
	return conn;
}
