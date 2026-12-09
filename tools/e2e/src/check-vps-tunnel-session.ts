// The VPS tunnel smoke test (M4-10, scripts/check-vps-tunnel.mjs) against
// local stacks, as the human runs it against production:
//
// - the VPS gateway with inbound peers on and the site's origin allowed:
//   every step ok, exit 0 (and the optional inbound-port check);
// - an origin the gateway does not allow: 403, exit 1, names ALLOWED_ORIGINS;
// - inbound peers off (no TUNNEL_INBOUND_ADDR): UNSUPPORTED, exit 1;
// - a reverse proxy that does not forward Upgrade/Connection (nginx without
//   the `location /v1/tunnel` of the vhost): 426, exit 1, names the proxy;
// - a binary older than M4-01 (no /v1/tunnel: 404), nothing listening, and
//   https on a port that speaks plain HTTP: exit 1, each with its cause.
//
// The script's hand-made frames are checked against packages/tunnel-protocol.
// The output carries no info-hash and no resolved address.
//
//   npm run e2e:check-vps -w tools/e2e

import { spawn } from "node:child_process";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { join } from "node:path";
import { encodeFrames } from "@magnet-stream/tunnel-protocol";
import { REPO_ROOT, closedPort, freePort, startVpsGateway, type VpsGateway } from "@magnet-stream/harness";

const SCRIPT = join(REPO_ROOT, "scripts", "check-vps-tunnel.mjs");
const ORIGIN = "http://localhost:4321";

let failed = false;
const cleanup: (() => Promise<unknown> | unknown)[] = [];

function check(ok: boolean, what: string, output?: string): void {
	if (!ok) {
		failed = true;
		console.error(`FAIL ${what}${output === undefined ? "" : `\n${output}`}`);
	} else console.log(`ok   ${what}`);
}

function listening(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const s = net.connect({ port, host: "127.0.0.1" });
		s.once("connect", () => {
			s.destroy();
			resolve(true);
		});
		s.once("error", () => resolve(false));
	});
}

function run(args: string[]): Promise<{ code: number | null; out: string }> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [SCRIPT, ...args, "--timeout", "5"], { stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (out += d));
		child.on("exit", (code) => resolve({ code, out }));
	});
}

/** A reverse proxy that forwards every request to `target` but drops the hop-by-hop Upgrade/Connection, as nginx does by default. */
async function startStrippingProxy(target: string): Promise<{ url: string; close(): Promise<void> }> {
	const t = new URL(target);
	const forward = (req: http.IncomingMessage, write: (status: number, message: string, headers: http.IncomingHttpHeaders, body: Buffer) => void) => {
		const headers = { ...req.headers };
		delete headers.upgrade;
		delete headers.connection;
		headers["x-real-ip"] = "127.0.0.1";
		const up = http.request({ host: t.hostname, port: t.port, path: req.url, method: req.method, headers }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (c: Buffer) => chunks.push(c));
			res.on("end", () => write(res.statusCode ?? 502, res.statusMessage ?? "", res.headers, Buffer.concat(chunks)));
		});
		up.on("error", () => write(502, "Bad Gateway", {}, Buffer.from("bad gateway")));
		up.end();
	};
	const server = http.createServer((req, res) =>
		forward(req, (status, _message, headers, body) => {
			res.writeHead(status, headers);
			res.end(body);
		}),
	);
	// A request with Upgrade: answered like any other (nginx without the upgrade config).
	server.on("upgrade", (req, socket) =>
		forward(req, (status, message, headers, body) => {
			const lines = [`HTTP/1.1 ${status} ${message}`];
			for (const [k, v] of Object.entries(headers)) if (v !== undefined && k !== "transfer-encoding" && k !== "connection") lines.push(`${k}: ${Array.isArray(v) ? v.join(", ") : v}`);
			lines.push(`content-length: ${body.length}`, "connection: close", "", "");
			socket.end(Buffer.concat([Buffer.from(lines.join("\r\n")), body]));
		}),
	);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as AddressInfo;
	return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** A service without /v1/tunnel (as the binaries before M4-01): 404 for unknown routes. */
async function startOldService(): Promise<{ url: string; close(): Promise<void> }> {
	const server = http.createServer((req, res) => {
		if (req.url === "/health") res.end("ok");
		else {
			res.writeHead(404);
			res.end();
		}
	});
	server.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"));
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as AddressInfo;
	return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const HEX40 = /\b[0-9a-f]{40}\b/i;

async function main(): Promise<void> {
	// The script's frames are the protocol's (docs/tunnel-protocol.md).
	const script = (await import(SCRIPT)) as {
		encodeAnnounce(infoHash: Uint8Array, peerId: Uint8Array): Uint8Array;
		encodeWithdraw(infoHash: Uint8Array): Uint8Array;
		parseFrames(bytes: Uint8Array): { type: number; conn: number; payload: Uint8Array }[] | null;
	};
	const infoHash = new Uint8Array(20).map((_, i) => i + 1);
	const peerId = new Uint8Array(20).fill(0x41);
	const reserved = Uint8Array.of(0, 0, 0, 0, 0, 0x10, 0, 0x04);
	const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));
	check(same(script.encodeAnnounce(infoHash, peerId), encodeFrames([{ type: "announce", conn: 0, infoHash, reserved, peerId, trackers: [] }])), "announce frame matches packages/tunnel-protocol");
	check(same(script.encodeWithdraw(infoHash), encodeFrames([{ type: "withdraw", conn: 0, infoHash }])), "withdraw frame matches packages/tunnel-protocol");
	const announced = encodeFrames([{ type: "ping", conn: 0, payload: new Uint8Array(0) }, { type: "announced", conn: 0, infoHash, status: 2 }]);
	const parsed = script.parseFrames(announced);
	check(parsed?.length === 2 && parsed[1].type === 0x09 && parsed[1].payload[20] === 2, "announced frames parse");
	check(script.parseFrames(announced.subarray(0, announced.length - 1)) === null, "a truncated message is refused");

	const inboundPort = await freePort();
	const gateway: VpsGateway = await startVpsGateway({ vars: { ALLOWED_ORIGINS: ORIGIN, TUNNEL_INBOUND_ADDR: `127.0.0.1:${inboundPort}` } });
	cleanup.push(() => gateway.stop());

	// 1. Everything right: exit 0.
	const good = await run(["--gateway", gateway.url, "--origin", ORIGIN, "--inbound", `127.0.0.1:${inboundPort}`]);
	console.log(good.out.replace(/^/gm, "     | "));
	check(good.code === 0, `exit 0 against the local VPS gateway (got ${good.code})`);
	for (const step of ["DNS", "TCP", "TLS", "HTTP upgrade", "subprotocol", "announce", "inbound TCP", "withdraw", "close"]) {
		check(new RegExp(`^ok\\s+${step}\\b`, "m").test(good.out), `step ${step} ok`);
	}
	check(/101 Switching Protocols/.test(good.out) && /ACTIVE/.test(good.out) && /STOPPED/.test(good.out), "reports 101, ACTIVE and STOPPED");
	check(!HEX40.test(good.out), "no info-hash in the output");
	// Withdrawn at once: the gateway leaves the swarm and closes its inbound port.
	let open = true;
	for (let i = 0; i < 50 && open; i++) {
		open = await listening(inboundPort);
		if (open) await new Promise((r) => setTimeout(r, 100));
	}
	check(!open, "the announce was withdrawn: the inbound port is closed again");
	// The same URL forms the site may be built with.
	const wsForm = await run(["--gateway", `${gateway.url.replace(/^http/, "ws")}/v1/tunnel`, "--origin", `${ORIGIN}/`]);
	check(wsForm.code === 0, `exit 0 with a ws://…/v1/tunnel URL and a trailing slash on the origin (got ${wsForm.code})`);

	// 2. An origin the gateway does not allow.
	const origin = await run(["--gateway", gateway.url, "--origin", "https://elsewhere.example"]);
	check(origin.code === 1, `exit 1 for an origin not allowed (got ${origin.code})`);
	check(/FAIL\s+HTTP upgrade\s+403/.test(origin.out) && /origin_not_allowed/.test(origin.out) && /cause:.*ALLOWED_ORIGINS/.test(origin.out), "names ALLOWED_ORIGINS", origin.out);

	// 3. A reverse proxy that does not forward the upgrade.
	const proxy = await startStrippingProxy(gateway.url);
	cleanup.push(() => proxy.close());
	const stripped = await run(["--gateway", proxy.url, "--origin", ORIGIN]);
	check(stripped.code === 1, `exit 1 behind a proxy without upgrade (got ${stripped.code})`);
	check(/FAIL\s+HTTP upgrade\s+426/.test(stripped.out) && /websocket_required/.test(stripped.out) && /cause:.*does not forward WebSocket upgrades/.test(stripped.out), "names the proxy", stripped.out);

	// 4. Inbound peers off.
	const noInbound = await startVpsGateway({ vars: { ALLOWED_ORIGINS: ORIGIN } });
	cleanup.push(() => noInbound.stop());
	const off = await run(["--gateway", noInbound.url, "--origin", ORIGIN]);
	check(off.code === 1, `exit 1 with inbound peers off (got ${off.code})`);
	check(/FAIL\s+announce\s+UNSUPPORTED/.test(off.out) && /cause:.*TUNNEL_INBOUND_ADDR/.test(off.out), "names TUNNEL_INBOUND_ADDR", off.out);

	// 5. A binary from before M4-01: /v1/tunnel is a 404.
	const old = await startOldService();
	cleanup.push(() => old.close());
	const oldRun = await run(["--gateway", old.url, "--origin", ORIGIN]);
	check(oldRun.code === 1 && /FAIL\s+HTTP upgrade\s+404/.test(oldRun.out) && /cause:.*predates M4-01/.test(oldRun.out), "404 names the old binary", oldRun.out);

	// 6. Nothing listening, and TLS against plain HTTP.
	const closed = await run(["--gateway", `http://127.0.0.1:${await closedPort()}`, "--origin", ORIGIN]);
	check(closed.code === 1 && /FAIL\s+TCP/.test(closed.out) && /cause:.*nothing listens/.test(closed.out), "a closed port fails at TCP", closed.out);
	const tlsRun = await run(["--gateway", gateway.url.replace(/^http:/, "https:"), "--origin", ORIGIN]);
	check(tlsRun.code === 1 && /FAIL\s+TLS/.test(tlsRun.out) && /cause:.*TLS/.test(tlsRun.out), "https on a plain port fails at TLS", tlsRun.out);

	// Bad arguments: exit 1 with the usage.
	const bad = await run(["--gateway", "ftp://x", "--origin", ORIGIN]);
	check(bad.code === 1 && /http\(s\):\/\/ or ws\(s\):\/\//.test(bad.out), "a bad gateway URL is refused");
	const badOrigin = await run(["--gateway", gateway.url, "--origin", "https://site.example/path"]);
	check(badOrigin.code === 1 && /origin only/.test(badOrigin.out), "an origin with a path is refused");

	// The gateway logs no info-hash (the announce's is random, but must not show either).
	check(!HEX40.test(gateway.output()), "no info-hash in the gateway's logs");
}

main()
	.catch((e: unknown) => {
		failed = true;
		console.error(e);
	})
	.finally(async () => {
		for (const c of cleanup.reverse()) await c();
		process.exit(failed ? 1 : 0);
	});
