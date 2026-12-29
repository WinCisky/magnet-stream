import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Page } from "playwright-core";
import type { FakePlugin } from "@magnet-stream/harness";

export interface TlsFront {
	port: number;
	close(): void;
}

/** Answers for every name under example.org: with a fake plugin, or with a redirect. Its certificate goes in `dir`. */
export async function startTlsFront(dir: string, hosts: Record<string, FakePlugin | string>): Promise<TlsFront> {
	const [cert, key] = [join(dir, "cert.pem"), join(dir, "key.pem")];
	const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=example.org", "-addext", "subjectAltName=DNS:*.example.org", "-keyout", key, "-out", cert], { encoding: "utf8" });
	if (made.status !== 0) throw new Error(`openssl: ${made.stderr}`);
	const server = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
		const to = hosts[req.headers.host ?? ""];
		if (to === undefined) return void res.writeHead(404).end();
		if (typeof to === "string") return void res.writeHead(302, { location: to, "access-control-allow-origin": "*" }).end();
		const upstream = request({ host: "127.0.0.1", port: to.port, method: req.method, path: req.url, headers: req.headers }, (answer) => {
			res.writeHead(answer.statusCode ?? 502, answer.headers);
			answer.pipe(res);
		});
		upstream.on("error", () => res.destroy());
		res.on("close", () => upstream.destroy());
		req.pipe(upstream);
	});
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
	return {
		port: (server.address() as AddressInfo).port,
		close: () => {
			server.closeAllConnections();
			server.close();
		},
	};
}

/** The focused element: its tag and its accessible label or text. */
export function focused(page: Page): Promise<string> {
	return page.evaluate(() => {
		type El = { tagName: string; getAttribute(n: string): string | null; innerText: string };
		const el = (globalThis as unknown as { document: { activeElement: El | null } }).document.activeElement;
		if (!el || el.tagName === "BODY") return "BODY";
		return `${el.tagName} ${(el.getAttribute("aria-label") ?? el.innerText ?? "").replace(/\s+/g, " ").trim()}`;
	});
}

export async function waitUntil(test: () => Promise<boolean>, message: string, timeoutMs = 10_000): Promise<void> {
	const by = Date.now() + timeoutMs;
	while (Date.now() < by) {
		if (await test().catch(() => false)) return;
		await new Promise((r) => setTimeout(r, 100));
	}
	if (!(await test())) throw new Error(message);
}
