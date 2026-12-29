// Search plugins spike (SP0-01), throw-away: what a page with the site's headers sees when it fetches a plugin.
// Run: node tools/spike/search/check.ts            prints every answer, headless (results: docs/decisions/search-plugins.md, "Facts checked")
//      node tools/spike/search/check.ts --prompt   opens a window and waits for a person to answer Chromium's permission prompt
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { chromium, type Browser, type Page } from "playwright-core";
import { makeCertificate, startPlugin, startSite } from "./servers.ts";

const { values: options } = parseArgs({ options: { prompt: { type: "boolean", default: false } } });
const SITE = "site.example";
const PLUGIN = "plugin.example";
const INNER = "inner.example";

interface Outcome {
	ok: boolean;
	ms: number;
	status?: number;
	type?: string;
	url?: string;
	redirected?: boolean;
	retryAfter?: string | null;
	error?: string;
}

function ask(page: Page, url: string, init: Record<string, unknown> = {}, giveUpMs = 4_000): Promise<Outcome> {
	return page.evaluate(async ({ url, init, giveUpMs }) => {
		const started = performance.now();
		const ms = () => Math.round(performance.now() - started);
		try {
			const r = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(giveUpMs), ...init });
			await r.text().catch(() => "");
			return { ok: true, ms: ms(), status: r.status, type: r.type, url: r.url, redirected: r.redirected, retryAfter: r.headers.get("retry-after") };
		} catch (e) {
			return { ok: false, ms: ms(), error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
		}
	}, { url, init, giveUpMs });
}

/** Reads until `limit` bytes, then stops the way `how` says. Returns the bytes the page received. */
function cut(page: Page, url: string, limit: number, how: "cancel" | "abort"): Promise<number> {
	return page.evaluate(async ({ url, limit, how }) => {
		const controller = new AbortController();
		const r = await fetch(url, { signal: controller.signal, cache: "no-store" });
		const reader = r.body!.getReader();
		let got = 0;
		while (got <= limit) {
			const { done, value } = await reader.read();
			if (done) break;
			got += value.byteLength;
		}
		if (how === "cancel") await reader.cancel();
		else controller.abort();
		return got;
	}, { url, limit, how });
}

function show(label: string, value: unknown): void {
	console.log(`  ${label.padEnd(58)} ${typeof value === "string" ? value : JSON.stringify(value)}`);
}

const dir = mkdtempSync(join(tmpdir(), "search-spike-"));
const tls = makeCertificate(dir, [SITE, PLUGIN, INNER]);
const site = await startSite(tls);
const plugin = await startPlugin(tls);
const inner = await startPlugin(tls); // a public-looking name that resolves to loopback, not declared public
const local = await startPlugin(null);
const local6 = await startPlugin(null, "::1").catch(() => null);
const closed = await startPlugin(null);
await closed.close(); // its port now has no listener
const servers = [site, plugin, inner, local, ...(local6 ? [local6] : [])];

const base = `https://${PLUGIN}:${plugin.port}`;
const siteUrl = `https://${SITE}:${site.port}/`;

function launch(declarePublic: boolean): Promise<Browser> {
	const args = [`--host-resolver-rules=MAP *.example 127.0.0.1`];
	// Everything here listens on loopback. This flag makes Chromium treat the site and the hosted plugin as public addresses.
	if (declarePublic) args.push(`--ip-address-space-overrides=127.0.0.1:${site.port}=public,127.0.0.1:${plugin.port}=public`);
	// channel "chromium": the full browser, headless or not. The default is the smaller headless shell.
	return chromium.launch({ headless: !options.prompt, args, channel: "chromium" });
}

async function open(browser: Browser, permissions?: string[]): Promise<{ page: Page; messages: string[]; close(): Promise<void> }> {
	const context = await browser.newContext({ ignoreHTTPSErrors: true });
	if (permissions) await context.grantPermissions(permissions, { origin: siteUrl });
	const page = await context.newPage();
	const messages: string[] = [];
	page.on("console", (m) => messages.push(m.text()));
	await page.goto(siteUrl);
	return { page, messages, close: () => context.close() };
}

/** The part headless can't show: the prompt itself, and how long the request waits for an answer. */
async function promptByHand(): Promise<void> {
	const browser = await launch(true);
	try {
		const { page, close } = await open(browser);
		console.log(`Chromium ${browser.version()}: answer the prompt in the window (5 minutes at most).`);
		show("outcome", await ask(page, `http://127.0.0.1:${local.port}/ok`, {}, 300_000));
		show("permission afterwards", await page.evaluate(() => navigator.permissions.query({ name: "loopback-network" as PermissionName }).then((s) => s.state)));
		await close();
	} finally {
		await browser.close();
	}
}

async function checkAll(): Promise<void> {
	const browser = await launch(true);
	try {
		console.log(`Chromium ${browser.version()} headless, ${new Date().toISOString().slice(0, 10)}`);
		const { page, close } = await open(browser);

		console.log("\n1. CORS fetch under COEP require-corp");
		show("crossOriginIsolated", await page.evaluate(() => crossOriginIsolated));
		show("CORS: *, no CORP header", await ask(page, `${base}/ok`));
		show("control: mode no-cors (COEP must block it)", await ask(page, `${base}/ok`, { mode: "no-cors" }));
		const { headers, method } = plugin.seen[0]!;
		show("what the plugin receives", { method, origin: headers.origin, referer: headers.referer, cookie: headers.cookie, names: Object.keys(headers).join(" ") });
		show("preflights so far", String(plugin.seen.filter((s) => s.method === "OPTIONS").length));

		console.log("\n2. Failures");
		show("no CORS header", await ask(page, `${base}/no-cors`));
		show("nothing listens on the port", await ask(page, `https://${PLUGIN}:${closed.port}/ok`));
		show("500 with CORS", await ask(page, `${base}/500`));
		show("500 without CORS", await ask(page, `${base}/500-no-cors`));
		show("no answer, AbortSignal.timeout(1000)", await ask(page, `${base}/silent`, {}, 1_000));
		show("429, Retry-After not exposed", await ask(page, `${base}/429`));
		show("429, Retry-After exposed", await ask(page, `${base}/429-exposed`));
		show('redirect, redirect:"error"', await ask(page, `${base}/redirect`));
		show('redirect, redirect:"manual"', await ask(page, `${base}/redirect`, { redirect: "manual" }));
		show('redirect, redirect:"follow", same origin', await ask(page, `${base}/redirect?to=/ok%3Fend`, { redirect: "follow" }));
		plugin.seen.length = 0;
		show('redirect hop without CORS, redirect:"follow"', await ask(page, `${base}/redirect-no-cors`, { redirect: "follow" }));
		show("  requests the server got", plugin.seen.map((s) => s.path).join(" "));

		show("gzip answer of 4 MiB, 1 MiB limit: bytes the page counts", String(await cut(page, `${base}/gzip`, 1024 * 1024, "cancel")));
		for (const how of ["cancel", "abort"] as const) {
			const got = await cut(page, `${base}/endless`, 1024 * 1024, how);
			await sleep(300);
			const entry = plugin.endless.at(-1)!;
			const sent = entry.sent;
			await sleep(1_000);
			show(`endless body, 1 MiB limit, ${how === "cancel" ? "reader.cancel()" : "controller.abort()"}`, { pageGot: got, serverSent: sent, serverSent1sLater: entry.sent, closedAfterMs: entry.closedAfterMs });
		}
		await close();

		console.log("\n3. https page declared public -> http on loopback");
		const v4 = `http://127.0.0.1:${local.port}`;
		const names = ["loopback-network", "local-network", "local-network-access"];
		const states = (p: Page) =>
			p.evaluate(async (names) => {
				const out: Record<string, string> = {};
				for (const name of names) {
					out[name] = await navigator.permissions.query({ name: name as PermissionName }).then((s) => s.state, (e: Error) => e.name);
				}
				return out;
			}, names);

		for (const granted of [undefined, ["local-network-access"], []]) {
			const label = granted === undefined ? "nobody answered the permission" : granted.length ? `granted: ${granted}` : "every permission denied";
			const opened = await open(browser, granted);
			console.log(` ${label}`);
			const p = opened.page;
			show("permission states", await states(p));
			local.seen.length = 0;
			show("127.0.0.1, plain fetch", await ask(p, `${v4}/ok`));
			show('127.0.0.1, targetAddressSpace "loopback"', await ask(p, `${v4}/ok`, { targetAddressSpace: "loopback" }));
			show('127.0.0.1, targetAddressSpace "local"', await ask(p, `${v4}/ok`, { targetAddressSpace: "local" }));
			show("localhost, plain fetch", await ask(p, `http://localhost:${local.port}/ok`));
			show('localhost, targetAddressSpace "loopback"', await ask(p, `http://localhost:${local.port}/ok`, { targetAddressSpace: "loopback" }));
			if (local6) show("[::1], plain fetch", await ask(p, `http://[::1]:${local6.port}/ok`));
			show("127.0.0.1, no CORS header", await ask(p, `${v4}/no-cors`));
			show("127.0.0.1, nothing listens", await ask(p, `http://127.0.0.1:${closed.port}/ok`));
			show("requests the loopback server got", local.seen.map((s) => `${s.method} ${s.path}`).join(", ") || "none");
			inner.seen.length = 0;
			show("https public name that resolves to loopback", await ask(p, `https://${INNER}:${inner.port}/ok`));
			show("public plugin redirecting to loopback, follow", await ask(p, `${base}/redirect?to=${encodeURIComponent(`${v4}/ok`)}`, { redirect: "follow" }));
			for (const [what, url] of [["a public address", `${base}/ok`], ["a name on loopback", `https://${INNER}:${inner.port}/ok`]] as const) {
				show(`targetAddressSpace "public": ${what}`, await ask(p, url, { targetAddressSpace: "public" }));
			}
			local.seen.length = 0;
			show('targetAddressSpace "public": redirect to loopback', await ask(p, `${base}/redirect?to=${encodeURIComponent(`${v4}/ok`)}`, { redirect: "follow", targetAddressSpace: "public" }));
			show("  requests the loopback server got", String(local.seen.length));
			show("states afterwards", await states(p));
			for (const m of new Set(opened.messages)) show("console", m.slice(0, 260));
			await opened.close();
		}
	} finally {
		await browser.close();
	}

	console.log("\n3b. control: the same page left on loopback (not declared public)");
	const plain = await launch(false);
	try {
		const { page, close } = await open(plain);
		show("127.0.0.1, plain fetch", await ask(page, `http://127.0.0.1:${local.port}/ok`));
		show("http to a public name (mixed content)", await ask(page, `http://${PLUGIN}:${local.port}/ok`));
		await close();
	} finally {
		await plain.close();
	}
}

try {
	await (options.prompt ? promptByHand() : checkAll());
} finally {
	await Promise.all(servers.map((s) => s.close()));
	rmSync(dir, { recursive: true, force: true });
}
