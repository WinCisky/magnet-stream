#!/usr/bin/env node
// Smoke test of the VPS tunnel gateway (M4-10, docs/operations.md ›
// Escalation `unavailable`): does what a page's escalation does, step by
// step, and says which step fails and why.
//
//   node scripts/check-vps-tunnel.mjs --gateway https://<vps> --origin https://<site>
//
// Steps: DNS, TCP, TLS (https/wss), the WebSocket upgrade of /v1/tunnel with
// the site's Origin and `Sec-WebSocket-Protocol: magnet-tunnel.v1` (HTTP
// status, and the likely cause when it is not 101), the subprotocol, an
// `announce` for a random info-hash (docs/tunnel-protocol.md › Announce and
// inbound connections: ACTIVE, or refused and why), its `withdraw` right
// away, and the close. Exit 0 only when every step is ok.
//
// The upgrade is done by hand over net/tls (not with a WebSocket library),
// so a refused upgrade shows its HTTP status and body. No dependency: plain
// Node (>= 18). The tunnel frames are encoded here following
// docs/tunnel-protocol.md (tools/e2e checks them against
// packages/tunnel-protocol). Prints no secret, no resolved address and no
// info-hash: the announce is for a random info-hash nobody shares, and it is
// withdrawn at once (it costs the gateway one announce round).

import { createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import net from "node:net";
import tls from "node:tls";
import { pathToFileURL } from "node:url";

export const SUBPROTOCOL = "magnet-tunnel.v1";
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** Frame types (docs/tunnel-protocol.md › Frame types). */
const ANNOUNCE = 0x08;
const ANNOUNCED = 0x09;
const WITHDRAW = 0x0a;
const HEADER = 7;
/** BEP 10 extension protocol and BEP 6 fast bits, as the engine announces. */
const RESERVED = Uint8Array.of(0, 0, 0, 0, 0, 0x10, 0, 0x04);
export const ANNOUNCE_STATUS = ["ACTIVE", "STOPPED", "UNSUPPORTED", "LIMIT_REACHED", "INTERNAL_ERROR"];
const MAX_HEADER_BYTES = 16 * 1024;
const MAX_BODY_BYTES = 4 * 1024;
const MAX_MESSAGE_BYTES = 1024 * 1024;

const USAGE = `Usage: node scripts/check-vps-tunnel.mjs --gateway <url> --origin <origin> [options]

Checks that a page of <origin> can escalate to the VPS tunnel gateway at <url>:
DNS, TCP, TLS, the WebSocket upgrade of /v1/tunnel (Origin, subprotocol
${SUBPROTOCOL}), an announce for a random info-hash, its withdraw, the close.

  --gateway <url>     the VPS gateway: https://host, wss://host/v1/tunnel (as
                      PUBLIC_VPS_GATEWAY_URL or PUBLIC_SEEDERS_URL of the site)
  --origin <origin>   the site's origin, e.g. https://magnet-stream.pages.dev
                      (must be in the VPS's ALLOWED_ORIGINS)
  --inbound <host:port>
                      optional: while the announce is ACTIVE, also check that
                      TCP connects to the gateway's inbound port
                      (TUNNEL_INBOUND_ADDR / TUNNEL_ANNOUNCE_PORT) on the VPS's
                      own address (not a proxied hostname): the firewall
  --timeout <seconds> per step (default 10)
  --help              this text

Exit 0 when every step is ok, 1 otherwise (with the likely cause).`;

// ---------------------------------------------------------------------------
// Tunnel frames (docs/tunnel-protocol.md › Message and frame layout).

/** `[type u8][conn u16][length u32][payload]`, big-endian. */
function frame(type, conn, payload) {
	const out = new Uint8Array(HEADER + payload.length);
	const view = new DataView(out.buffer);
	view.setUint8(0, type);
	view.setUint16(1, conn);
	view.setUint32(3, payload.length);
	out.set(payload, HEADER);
	return out;
}

/** `announce` with no tracker: `info_hash[20] reserved[8] peer_id[20] count u8 (0)`. */
export function encodeAnnounce(infoHash, peerId, reserved = RESERVED) {
	if (infoHash.length !== 20 || peerId.length !== 20 || reserved.length !== 8) throw new RangeError("bad announce fields");
	const payload = new Uint8Array(49);
	payload.set(infoHash, 0);
	payload.set(reserved, 20);
	payload.set(peerId, 28);
	payload[48] = 0;
	return frame(ANNOUNCE, 0, payload);
}

/** `withdraw`: `info_hash[20]`. */
export function encodeWithdraw(infoHash) {
	if (infoHash.length !== 20) throw new RangeError("bad info-hash");
	return frame(WITHDRAW, 0, infoHash);
}

/**
 * The frames of one gateway message: `{ type, conn, payload }[]`, or null if
 * the bytes are not a sequence of whole frames.
 */
export function parseFrames(bytes) {
	const frames = [];
	let at = 0;
	while (at < bytes.length) {
		if (bytes.length - at < HEADER) return null;
		const view = new DataView(bytes.buffer, bytes.byteOffset + at, HEADER);
		const length = view.getUint32(3);
		if (bytes.length - at - HEADER < length) return null;
		frames.push({ type: view.getUint8(0), conn: view.getUint16(1), payload: bytes.subarray(at + HEADER, at + HEADER + length) });
		at += HEADER + length;
	}
	return frames.length > 0 ? frames : null;
}

// ---------------------------------------------------------------------------
// Arguments.

/** The tunnel URL the engine opens for this gateway (connection-manager.ts tunnelUrl), with a random session. */
export function tunnelUrl(gateway) {
	let url;
	try {
		url = new URL(gateway);
	} catch {
		throw new Error(`--gateway is not a URL: ${JSON.stringify(gateway)}`);
	}
	if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) throw new Error("--gateway must be http(s):// or ws(s)://");
	if (url.username || url.password) throw new Error("--gateway must not carry credentials");
	if (url.search || url.hash) throw new Error("--gateway must not carry a query or a fragment");
	url.protocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
	if (!url.pathname.endsWith("/v1/tunnel")) url.pathname = `${url.pathname.replace(/\/$/, "")}/v1/tunnel`;
	url.searchParams.set("session", randomBytes(16).toString("hex"));
	return url;
}

export function parseOrigin(raw) {
	let url;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(`--origin is not a URL: ${JSON.stringify(raw)}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("--origin must be http(s)://host[:port]");
	if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
		throw new Error("--origin must be an origin only: scheme://host[:port], no path");
	}
	return url.origin;
}

function parseHostPort(raw) {
	const m = /^(?:\[([0-9a-fA-F:.]+)\]|([^:[\]\s]+)):(\d{1,5})$/.exec(raw ?? "");
	const port = m ? Number(m[3]) : 0;
	if (!m || port < 1 || port > 65_535) throw new Error("--inbound must be host:port (IPv6: [addr]:port)");
	return { host: m[1] ?? m[2], port };
}

export function parseArgs(argv) {
	const out = { help: false, gateway: undefined, origin: undefined, inbound: undefined, timeoutMs: 10_000 };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const [name, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
		const value = () => {
			if (inline !== undefined) return inline;
			const v = argv[++i];
			if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a value`);
			return v;
		};
		if (name === "--help" || name === "-h") out.help = true;
		else if (name === "--gateway") out.gateway = value();
		else if (name === "--origin") out.origin = value();
		else if (name === "--inbound") out.inbound = parseHostPort(value());
		else if (name === "--timeout") {
			const s = Number(value());
			if (!Number.isFinite(s) || s < 1 || s > 120) throw new Error("--timeout must be 1..120 seconds");
			out.timeoutMs = s * 1000;
		} else throw new Error(`unknown argument ${JSON.stringify(arg)} (see --help)`);
	}
	return out;
}

// ---------------------------------------------------------------------------
// Steps.

class StepError extends Error {
	constructor(detail, cause) {
		super(detail);
		this.cause = cause;
	}
}

function withTimeout(promise, ms, what) {
	let timer;
	return Promise.race([
		promise.finally(() => clearTimeout(timer)),
		new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error(`${what}: no answer within ${ms / 1000} s`)), ms);
		}),
	]);
}

/** Why the upgrade was refused, from the status and the service's JSON error code. */
export function upgradeCause(status, code, { cloudflare = false, origin = "" } = {}) {
	if (status === 403 && code === "origin_not_allowed")
		return `the origin ${origin} is not in ALLOWED_ORIGINS of the VPS (/etc/magnet-stream/magnet-stream.env): add it and restart magnet-stream`;
	if (status === 403)
		return "refused before the service (no origin_not_allowed from it): a Cloudflare WAF / firewall rule or an nginx deny on /v1/tunnel";
	if (status === 426 || code === "websocket_required")
		return "the request reached the service without Upgrade/Connection: the reverse proxy does not forward WebSocket upgrades on /v1/tunnel (nginx: the `location /v1/tunnel` of services/seeders/deploy/nginx-magnet-stream.conf, then reload nginx)";
	if (status === 404)
		return "the route /v1/tunnel is unknown: the service binary on the VPS predates M4-01 (rebuild and redeploy it), or the URL points at another service (PUBLIC_VPS_GATEWAY_URL / PUBLIC_SEEDERS_URL)";
	if (status === 400 && code === "unsupported_protocol")
		return `the gateway was not offered ${SUBPROTOCOL}: a proxy drops Sec-WebSocket-Protocol`;
	if (status === 400 && code === "bad_upgrade")
		return "the upgrade arrived malformed (Sec-WebSocket-Key/Version): a proxy rewrites the WebSocket headers";
	if (status === 400 && code === "bad_session") return "the gateway refused the ?session= parameter (a proxy rewrites the query?)";
	if (status === 400) return "the gateway refused the request (400)";
	if (status === 410) return "the session expired (410): retry";
	if (status === 429)
		return `rate limited (${code ?? "429"}): wait a minute and retry; if it happens to everyone at once, nginx passes Cloudflare's address as the client IP (set real_ip_header CF-Connecting-IP, docs/operations.md)`;
	if (status === 503 && code === "busy") return "the gateway is full (TUNNEL_MAX_SOCKETS)";
	if (status === 502 || status === 504 || status === 503)
		return "the reverse proxy could not reach the service: is magnet-stream running (systemctl status magnet-stream), and does proxy_pass match BIND_ADDR?";
	if (status === 521 || status === 522 || status === 523)
		return `Cloudflare could not reach the VPS (${status}): nginx down, or the firewall blocks Cloudflare on 443`;
	if (status === 524) return "Cloudflare timed out waiting for the VPS (524)";
	if (status === 525 || status === 526) return `TLS between Cloudflare and the VPS failed (${status}): the origin certificate (certbot) or the SSL mode`;
	if (status === 520) return "the VPS sent Cloudflare an invalid answer (520)";
	if (status >= 300 && status < 400) return `redirected (${status}): use the final URL as --gateway (https, the right host)`;
	if (status === 200)
		return `a 200 page instead of 101: something in front answered instead of the gateway (the proxy does not forward the upgrade${cloudflare ? ", or Cloudflare's WebSockets are off for the zone" : ""}, or the URL is the site's rather than the VPS's)`;
	return `unexpected HTTP ${status}`;
}

/** What an `announced` status means for the escalation. */
export function announceCause(status) {
	switch (status) {
		case 2:
			return "the gateway takes no inbound peers: TUNNEL_INBOUND_ADDR is unset in /etc/magnet-stream/magnet-stream.env, or on DHT_PORT (inbound turned off, logged at startup); every escalation ends `unavailable`";
		case 3:
			return "announce limits reached (TUNNEL_ANNOUNCES_* or the announce rounds per minute): retry in a minute; if it persists, the gateway is full";
		case 4:
			return "the gateway could not open its inbound listener (the TUNNEL_INBOUND_ADDR port is taken on the host? see journalctl -u magnet-stream)";
		case 1:
			return "the gateway answered STOPPED to an announce";
		default:
			return `unknown announce status ${status} (treated as INTERNAL_ERROR)`;
	}
}

/** One WebSocket over a raw socket: masked client frames, a reader of server frames. */
class RawWebSocket {
	constructor(socket, initial) {
		this.socket = socket;
		this.buffer = initial;
		this.fragments = null;
		this.messages = [];
		this.waiters = [];
		this.closed = null;
		this.error = null;
		socket.on("data", (chunk) => {
			this.buffer = Buffer.concat([this.buffer, chunk]);
			this.parse();
		});
		socket.on("close", () => this.finish(null));
		socket.on("error", (e) => this.finish(e));
		socket.resume();
		this.parse();
	}

	send(opcode, payload) {
		const mask = randomBytes(4);
		const len = payload.length;
		const head = len < 126 ? Buffer.from([0x80 | opcode, 0x80 | len]) : len < 65_536 ? Buffer.alloc(4) : Buffer.alloc(10);
		if (len >= 126 && len < 65_536) {
			head[0] = 0x80 | opcode;
			head[1] = 0x80 | 126;
			head.writeUInt16BE(len, 2);
		} else if (len >= 65_536) {
			head[0] = 0x80 | opcode;
			head[1] = 0x80 | 127;
			head.writeBigUInt64BE(BigInt(len), 2);
		}
		const body = Buffer.from(payload);
		for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
		this.socket.write(Buffer.concat([head, mask, body]));
	}

	close(code) {
		const payload = Buffer.alloc(2);
		payload.writeUInt16BE(code);
		try {
			this.send(0x8, payload);
		} catch {}
	}

	parse() {
		for (;;) {
			const b = this.buffer;
			if (b.length < 2) return;
			const fin = (b[0] & 0x80) !== 0;
			const opcode = b[0] & 0x0f;
			const masked = (b[1] & 0x80) !== 0;
			let len = b[1] & 0x7f;
			let at = 2;
			if (len === 126) {
				if (b.length < 4) return;
				len = b.readUInt16BE(2);
				at = 4;
			} else if (len === 127) {
				if (b.length < 10) return;
				const big = b.readBigUInt64BE(2);
				if (big > BigInt(MAX_MESSAGE_BYTES)) return this.finish(new Error("the gateway sent an oversized WebSocket frame"));
				len = Number(big);
				at = 10;
			}
			if (masked) return this.finish(new Error("the gateway sent a masked frame (not a WebSocket server?)"));
			if (len > MAX_MESSAGE_BYTES) return this.finish(new Error("the gateway sent an oversized WebSocket frame"));
			if (b.length < at + len) return;
			const payload = b.subarray(at, at + len);
			this.buffer = b.subarray(at + len);
			if (opcode === 0x9) this.send(0xa, payload);
			else if (opcode === 0xa) continue;
			else if (opcode === 0x8) {
				const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
				if (!this.closed) this.closed = { code, reason: payload.subarray(2).toString("utf8").slice(0, 123) };
				this.flush();
			} else if (opcode === 0x1) return this.finish(new Error("the gateway sent a text message (the tunnel is binary only)"));
			else if (opcode === 0x2 || opcode === 0x0) {
				if (opcode === 0x2) this.fragments = [];
				if (!this.fragments) return this.finish(new Error("the gateway sent a stray continuation frame"));
				this.fragments.push(payload);
				if (fin) {
					this.messages.push(new Uint8Array(Buffer.concat(this.fragments)));
					this.fragments = null;
					this.flush();
				}
			} else return this.finish(new Error(`the gateway sent an unknown WebSocket opcode ${opcode}`));
		}
	}

	finish(error) {
		if (error && !this.error) this.error = error;
		if (!this.closed) this.closed = { code: 1006, reason: "" };
		this.flush();
		if (error) this.socket.destroy();
	}

	flush() {
		for (const w of this.waiters.splice(0)) w();
	}

	/** The next message satisfying `pick`, or a rejection when the WebSocket closes or errs first. */
	async next(pick, timeoutMs, what) {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			while (this.messages.length > 0) {
				const found = pick(this.messages.shift());
				if (found !== undefined) return found;
			}
			if (this.error) throw this.error;
			if (this.closed) throw new StepError(`the gateway closed the WebSocket (code ${this.closed.code}${this.closed.reason ? `, "${this.closed.reason}"` : ""})`, closeCause(this.closed.code));
			const left = deadline - Date.now();
			if (left <= 0) throw new StepError(`no ${what} within ${timeoutMs / 1000} s`, `the gateway did not answer the ${what === "answer to announce" ? "announce" : what} (an old binary, or a proxy that buffers WebSocket frames: proxy_buffering off)`);
			await new Promise((resolve) => {
				const timer = setTimeout(resolve, left);
				this.waiters.push(() => {
					clearTimeout(timer);
					resolve();
				});
			});
		}
	}

	/** Our close, then the gateway's answer (or the end of the socket). */
	async end(timeoutMs) {
		this.close(1000);
		const deadline = Date.now() + Math.min(timeoutMs, 3_000);
		while (!this.closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
		this.socket.end();
		setTimeout(() => this.socket.destroy(), 200).unref();
		return this.closed;
	}
}

function closeCause(code) {
	if (code === 1002) return "the gateway saw a protocol error (it does not understand the frames: a binary older than M4-02?)";
	if (code === 4000) return "the gateway closed an idle WebSocket (4000)";
	if (code === 4002) return "the gateway is shutting down (4002): retry";
	if (code === 1006) return "the connection dropped without a close frame: a proxy timeout or reset between the page and the service";
	return `the gateway closed the WebSocket (${code})`;
}

/** Read the HTTP response head (and the bytes after it), bounded. */
function readHead(socket, timeoutMs) {
	return withTimeout(
		new Promise((resolve, reject) => {
			let buf = Buffer.alloc(0);
			const onData = (chunk) => {
				buf = Buffer.concat([buf, chunk]);
				const end = buf.indexOf("\r\n\r\n");
				if (end >= 0) {
					cleanup();
					resolve({ head: buf.subarray(0, end).toString("latin1"), rest: buf.subarray(end + 4) });
				} else if (buf.length > MAX_HEADER_BYTES) {
					cleanup();
					reject(new Error("the HTTP response head is too large"));
				}
			};
			const onEnd = () => {
				cleanup();
				reject(new Error(buf.length ? "the connection closed inside the HTTP response head" : "the connection closed without an HTTP response"));
			};
			const onError = (e) => {
				cleanup();
				reject(e);
			};
			const cleanup = () => {
				// Hold what comes next (WebSocket frames, a body) for the next reader.
				socket.pause();
				socket.off("data", onData);
				socket.off("end", onEnd);
				socket.off("close", onEnd);
				socket.off("error", onError);
			};
			socket.on("data", onData);
			socket.on("end", onEnd);
			socket.on("close", onEnd);
			socket.on("error", onError);
		}),
		timeoutMs,
		"HTTP response",
	);
}

/** Up to MAX_BODY_BYTES of a refused upgrade's body (Content-Length, or until the close / 2 s). */
function readBody(socket, rest, headers) {
	const length = Number(headers["content-length"]);
	return new Promise((resolve) => {
		let buf = rest;
		const done = () => {
			socket.off("data", onData);
			clearTimeout(timer);
			resolve(buf.subarray(0, MAX_BODY_BYTES).toString("utf8"));
		};
		const onData = (chunk) => {
			buf = Buffer.concat([buf, chunk]);
			if (buf.length >= MAX_BODY_BYTES || (Number.isFinite(length) && buf.length >= length)) done();
		};
		const timer = setTimeout(done, 2_000);
		if (buf.length >= MAX_BODY_BYTES || (Number.isFinite(length) && buf.length >= length)) return done();
		socket.on("data", onData);
		socket.once("end", done);
		socket.resume();
	});
}

function parseHead(head) {
	const [statusLine, ...lines] = head.split("\r\n");
	const m = /^HTTP\/\d(?:\.\d)? (\d{3})(?: (.*))?$/.exec(statusLine);
	if (!m) return null;
	const headers = {};
	for (const line of lines) {
		const i = line.indexOf(":");
		if (i <= 0) continue;
		const name = line.slice(0, i).trim().toLowerCase();
		const value = line.slice(i + 1).trim();
		headers[name] = name in headers ? `${headers[name]}, ${value}` : value;
	}
	return { status: Number(m[1]), text: (m[2] ?? "").slice(0, 60), headers };
}

/** A short, printable description of a refused upgrade's body: the service's error code, a page title, or text. */
function describeBody(body) {
	const trimmed = body.trim();
	if (!trimmed) return { code: undefined, text: "empty body" };
	try {
		const json = JSON.parse(trimmed);
		if (json && typeof json.error === "string" && /^[a-z_]{1,40}$/.test(json.error)) return { code: json.error, text: json.error };
	} catch {}
	const title = /<title[^>]*>([^<]{0,200})<\/title>/i.exec(trimmed)?.[1];
	const text = (title ? `HTML page "${title.trim()}"` : trimmed).replace(/[^\x20-\x7e]+/g, " ").slice(0, 100);
	return { code: undefined, text };
}

/**
 * Run every step, printing one line each to `print`. Resolves with
 * `{ ok, cause }`; never throws for a failing gateway.
 */
export async function checkVpsTunnel({ gateway, origin, inbound, timeoutMs = 10_000 }, print = console.log) {
	const line = (ok, step, detail) => print(`${ok ? "ok  " : "FAIL"} ${step.padEnd(12)} ${detail}`);
	let ws;
	let socket;
	const fail = (step, detail, cause) => {
		line(false, step, detail);
		print("");
		print(`cause: ${cause}`);
		return { ok: false, cause };
	};
	try {
		const url = tunnelUrl(gateway);
		const siteOrigin = parseOrigin(origin);
		const secure = url.protocol === "wss:";
		const host = url.hostname.replace(/^\[|\]$/g, "");
		const port = Number(url.port) || (secure ? 443 : 80);
		print(`gateway      ${url.protocol}//${url.host}${url.pathname}`);
		print(`origin       ${siteOrigin}`);
		print("");

		// 1. DNS (the address is used, not printed).
		let address = host;
		if (net.isIP(host)) line(true, "DNS", `${host} is an address, nothing to resolve`);
		else {
			try {
				const found = await withTimeout(lookup(host, { all: true }), timeoutMs, "DNS");
				if (found.length === 0) throw new Error("no address");
				address = found[0].address;
				line(true, "DNS", `${host} resolved (${found.length} address${found.length === 1 ? "" : "es"})`);
			} catch (e) {
				return fail("DNS", `${host}: ${e.code ?? e.message}`, "the gateway's host name does not resolve: check the URL (PUBLIC_VPS_GATEWAY_URL / PUBLIC_SEEDERS_URL) and its DNS record");
			}
		}

		// 2. TCP.
		try {
			socket = await withTimeout(
				new Promise((resolve, reject) => {
					const s = net.connect({ host: address, port });
					s.once("connect", () => resolve(s));
					s.once("error", reject);
				}),
				timeoutMs,
				"TCP connect",
			);
			socket.setNoDelay(true);
			line(true, "TCP", `connected to port ${port}`);
		} catch (e) {
			const refused = e.code === "ECONNREFUSED";
			return fail(
				"TCP",
				`port ${port}: ${e.code ?? e.message}`,
				refused ? `nothing listens on port ${port} (nginx down, or the wrong port in the URL)` : `no TCP connection to port ${port}: a firewall drops it, or the host is down`,
			);
		}

		// 3. TLS.
		if (secure) {
			try {
				const plain = socket;
				socket = await withTimeout(
					new Promise((resolve, reject) => {
						const s = tls.connect({ socket: plain, servername: net.isIP(host) ? undefined : host, ALPNProtocols: ["http/1.1"] });
						s.once("secureConnect", () => resolve(s));
						s.once("error", reject);
					}),
					timeoutMs,
					"TLS handshake",
				);
				line(true, "TLS", `${socket.getProtocol() ?? "TLS"}, certificate valid for ${host}`);
			} catch (e) {
				return fail("TLS", `${e.code ?? e.message}`, "the TLS handshake failed: an expired or wrong certificate (certbot), or the port does not speak TLS (http:// rather than https://?)");
			}
		} else line(true, "TLS", "none (ws:// or http://: local tests only; a page on https needs wss)");

		// 4. The upgrade.
		const key = randomBytes(16).toString("base64");
		const hostHeader = url.port ? url.host : url.hostname;
		socket.write(
			[
				`GET ${url.pathname}${url.search} HTTP/1.1`,
				`Host: ${hostHeader}`,
				"Upgrade: websocket",
				"Connection: Upgrade",
				`Sec-WebSocket-Key: ${key}`,
				"Sec-WebSocket-Version: 13",
				`Sec-WebSocket-Protocol: ${SUBPROTOCOL}`,
				`Origin: ${siteOrigin}`,
				"User-Agent: magnet-stream-check-vps-tunnel",
				"",
				"",
			].join("\r\n"),
		);
		let response;
		try {
			const { head, rest } = await readHead(socket, timeoutMs);
			const parsed = parseHead(head);
			if (!parsed) throw new Error("not an HTTP response");
			response = { ...parsed, rest };
		} catch (e) {
			return fail("HTTP upgrade", e.message, "no HTTP answer to the upgrade: a proxy that drops or holds WebSocket upgrades, or not an HTTP server on that port");
		}
		const { status, headers } = response;
		const cloudflare = /cloudflare/i.test(headers.server ?? "") || headers["cf-ray"] !== undefined;
		const via = cloudflare ? " (through Cloudflare)" : "";
		if (status !== 101) {
			const body = await readBody(socket, response.rest, headers);
			const { code, text } = describeBody(body);
			return fail("HTTP upgrade", `${status} ${response.text}${via}: ${text}`, upgradeCause(status, code, { cloudflare, origin: siteOrigin }));
		}
		const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
		if (!/\bwebsocket\b/i.test(headers.upgrade ?? "") || headers["sec-websocket-accept"] !== accept) {
			return fail("HTTP upgrade", `101${via} without a valid WebSocket answer`, "something between the page and the service answers the upgrade itself: check the proxy");
		}
		line(true, "HTTP upgrade", `101 Switching Protocols${via}`);

		// 5. The subprotocol.
		const protocol = headers["sec-websocket-protocol"];
		if (protocol !== SUBPROTOCOL) {
			return fail("subprotocol", protocol ? `"${protocol.slice(0, 40)}"` : "none", `the gateway did not select ${SUBPROTOCOL}: the page closes such a WebSocket at once (an old binary, or a proxy dropping Sec-WebSocket-Protocol)`);
		}
		line(true, "subprotocol", SUBPROTOCOL);

		// 6. Announce a random info-hash.
		ws = new RawWebSocket(socket, response.rest);
		const infoHash = randomBytes(20);
		const peerId = Buffer.concat([Buffer.from("-MS0001-"), randomBytes(12)]);
		const answer = (wanted) => (message) => {
			const frames = parseFrames(message);
			if (!frames) throw new StepError("the gateway sent a malformed tunnel message", "the gateway does not speak the tunnel protocol of this site");
			for (const f of frames) {
				if (f.type === ANNOUNCED && f.conn === 0 && f.payload.length === 21 && Buffer.from(f.payload.subarray(0, 20)).equals(infoHash)) {
					const s = f.payload[20];
					if (wanted === undefined || s === wanted) return s;
				}
			}
			return undefined;
		};
		ws.send(0x2, encodeAnnounce(infoHash, peerId));
		let announced;
		try {
			announced = await ws.next(answer(undefined), timeoutMs, "answer to announce");
		} catch (e) {
			return fail("announce", e.message, e instanceof StepError ? e.cause : `the WebSocket failed: ${e.message}`);
		}
		const name = ANNOUNCE_STATUS[announced] ?? `status ${announced}`;
		if (announced !== 0) {
			const cause = announceCause(announced);
			ws.end(timeoutMs).catch(() => {});
			return fail("announce", `${name} (random info-hash, no tracker)`, cause);
		}
		line(true, "announce", "ACTIVE: the gateway takes inbound peers (random info-hash, no tracker)");

		// 6b. Optional: the inbound port, while the listener is up.
		let inboundFailure;
		if (inbound) {
			try {
				await withTimeout(
					new Promise((resolve, reject) => {
						const s = net.connect({ host: inbound.host, port: inbound.port });
						s.once("connect", () => {
							s.destroy();
							resolve();
						});
						s.once("error", reject);
					}),
					Math.min(timeoutMs, 5_000),
					"TCP connect",
				);
				line(true, "inbound TCP", `port ${inbound.port} accepts connections while announcing`);
			} catch (e) {
				inboundFailure = {
					detail: `port ${inbound.port}: ${e.code ?? e.message}`,
					cause: `peers cannot connect in on port ${inbound.port}: open it for TCP and UDP in the VPS firewall (ufw allow ${inbound.port}/tcp, ${inbound.port}/udp), and check TUNNEL_INBOUND_ADDR / TUNNEL_ANNOUNCE_PORT`,
				};
				line(false, "inbound TCP", inboundFailure.detail);
			}
		}

		// 7. Withdraw at once.
		ws.send(0x2, encodeWithdraw(infoHash));
		try {
			await ws.next(answer(1), timeoutMs, "answer to withdraw");
			line(true, "withdraw", "STOPPED");
		} catch (e) {
			return fail("withdraw", e.message, e instanceof StepError ? e.cause : `the WebSocket failed: ${e.message}`);
		}

		// 8. Close.
		const closed = await ws.end(timeoutMs);
		ws = undefined;
		line(true, "close", `code ${closed?.code ?? 1006}`);
		if (inboundFailure) {
			print("");
			print(`cause: ${inboundFailure.cause}`);
			return { ok: false, cause: inboundFailure.cause };
		}
		print("");
		print("all steps ok: a page of this origin can escalate to this gateway");
		return { ok: true, cause: null };
	} catch (e) {
		const cause = e instanceof Error ? e.message : String(e);
		print(`FAIL ${cause}`);
		return { ok: false, cause };
	} finally {
		if (ws) ws.socket.destroy();
		else socket?.destroy();
	}
}

async function main() {
	let args;
	try {
		args = parseArgs(process.argv.slice(2));
	} catch (e) {
		console.error(`${e.message}\n\n${USAGE}`);
		return 1;
	}
	if (args.help) {
		console.log(USAGE);
		return 0;
	}
	if (!args.gateway || !args.origin) {
		console.error(`--gateway and --origin are required\n\n${USAGE}`);
		return 1;
	}
	const { ok } = await checkVpsTunnel(args);
	return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().then(
		(code) => process.exit(code),
		(e) => {
			console.error(e);
			process.exit(1);
		},
	);
}
