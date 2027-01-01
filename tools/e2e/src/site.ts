import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { extname, join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import { closedPort, startVpsGateway, startWranglerDev, type WranglerDev } from "@magnet-stream/harness";

export const ROOT = new URL("../../../", import.meta.url).pathname;

function bundledChromium(): string | undefined {
	try {
		return chromium.executablePath();
	} catch {
		return undefined;
	}
}

export function findChromium(): string | undefined {
	return [process.env.CHROMIUM_PATH, "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", bundledChromium()].find((p) => p && existsSync(p));
}

export type SiteGatewayKind = "cloudflare" | "vps";

export function siteGatewayKind(): SiteGatewayKind {
	const kind = (process.env.PUBLIC_DEFAULT_GATEWAY ?? "").trim() || "cloudflare";
	if (kind !== "cloudflare" && kind !== "vps") throw new Error(`PUBLIC_DEFAULT_GATEWAY must be cloudflare or vps, not ${kind}`);
	return kind;
}

export interface SiteGateway extends WranglerDev {
	kind: SiteGatewayKind;
	cloudflareUrl: string;
	env: Record<string, string>;
}

export async function startSiteGateway(pageOrigin: string): Promise<SiteGateway> {
	const kind = siteGatewayKind();
	const vars = { ALLOW_PRIVATE_PEERS: "1", ALLOWED_ORIGINS: pageOrigin };
	if (kind === "cloudflare") {
		const dev = await startWranglerDev({ vars });
		return { ...dev, kind, cloudflareUrl: dev.url, env: { PUBLIC_DEFAULT_GATEWAY: "cloudflare", PUBLIC_WORKER_URL: dev.url } };
	}
	const vps = await startVpsGateway({ vars });
	const cloudflareUrl = `http://127.0.0.1:${await closedPort()}`;
	return { ...vps, kind, cloudflareUrl, env: { PUBLIC_DEFAULT_GATEWAY: "vps", PUBLIC_WORKER_URL: cloudflareUrl, PUBLIC_VPS_GATEWAY_URL: vps.url } };
}

export function cloudflareSockets(gateway: SiteGateway, urls: readonly string[]): string[] {
	if (gateway.kind !== "vps") return [];
	const cf = new URL(gateway.cloudflareUrl);
	return urls.filter((u) => {
		const url = new URL(u);
		return url.hostname === cf.hostname && url.port === cf.port;
	});
}

export function buildSite(seeders: string, gateway: Pick<SiteGateway, "env">, outDir: string, extraEnv: Record<string, string> = {}): void {
	const r = spawnSync("npm", ["run", "build", "-w", "apps/web", "--", "--outDir", outDir], {
		cwd: ROOT,
		encoding: "utf8",
		env: { ...process.env, PUBLIC_VPS_GATEWAY_URL: "", PUBLIC_SEEDERS_URL: seeders, ...gateway.env, ...extraEnv, NO_COLOR: "1" },
	});
	if (r.status !== 0) throw new Error(`site build failed:\n${(r.stdout + r.stderr).slice(-3000)}`);
}

const TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript",
	".mjs": "text/javascript",
	".css": "text/css",
	".json": "application/json",
	".wasm": "application/wasm",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".map": "application/json",
};

export function serveSite(dir: string, port: number): Promise<Server> {
	const headers: Record<string, string> = {};
	const rules = readFileSync(join(dir, "_headers"), "utf8").split("\n");
	let inAll = false;
	for (const line of rules) {
		if (/^\S/.test(line)) inAll = line.trim() === "/*";
		else if (inAll && line.includes(":")) {
			const at = line.indexOf(":");
			headers[line.slice(0, at).trim()] = line.slice(at + 1).trim();
		}
	}
	const root = resolve(dir);
	const server = createServer((req, res) => {
		const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
		let file = resolve(root, `.${path}`);
		if (!file.startsWith(root)) {
			res.writeHead(403).end();
			return;
		}
		if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
		if (!existsSync(file)) {
			res.writeHead(404, headers).end();
			return;
		}
		res.writeHead(200, { ...headers, "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
		res.end(readFileSync(file));
	});
	return new Promise((ok) => server.listen(port, "localhost", () => ok(server)));
}

/** Opens a page of the site, and waits until it answers to clicks and keys. */
export async function openPage(page: Page, url: string): Promise<void> {
	await page.goto(url, { waitUntil: "domcontentloaded" });
	await interactive(page);
}

export async function reloadPage(page: Page): Promise<void> {
	await page.reload({ waitUntil: "domcontentloaded" });
	await interactive(page);
}

/** The page is prerendered: until its scripts have run, what it shows does nothing. Astro then takes `ssr` off. */
async function interactive(page: Page): Promise<void> {
	await page.locator("astro-island:not([ssr])").waitFor({ state: "attached", timeout: 30_000 });
}

export async function waitFor(url: string, timeoutMs: number): Promise<void> {
	const until = Date.now() + timeoutMs;
	let last = "";
	while (Date.now() < until) {
		try {
			const res = await fetch(url);
			if (res.ok) return;
			last = `HTTP ${res.status}`;
		} catch (e) {
			last = e instanceof Error ? e.message : String(e);
		}
		await new Promise((r) => setTimeout(r, 300));
	}
	throw new Error(`page did not come up: ${last}`);
}

