// .torrent files as input (IMP-01; docs/improvements.md):
//
//   chromium (system or CHROMIUM_PATH) + one local web seed + /peers stub
//   (no peer, no info line) + the site's primary gateway + the site's
//   production build
//
// A torrent nobody seeds over BitTorrent and the VPS knows nothing about:
// its only data source is a web seed named by the .torrent file's
// top-level `url-list` (outside the info dict: the info dict names none,
// and the magnet of the same torrent would carry none). A file that is not
// a torrent is refused first (picked with the file input), then the real
// one is dropped on the input box. The file list comes from the file at
// once: the stub has no `info` line to give, nothing asks `/metadata`, and
// no peer is ever dialled (so no `ut_metadata`). The `/peers` stream is
// still asked, with the file's tracker. Every piece is verified, the
// bytes are on the `webseed` path, and the session's metadata source is
// `file`. A reload (the URL holds the file's magnet) lists the files again
// from session memory, without the file.
//
//   npm run e2e:torrent-file -w tools/e2e

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { makeTorrent, startFakeWebSeed, torrentFile, type FakeWebSeed } from "@magnet-stream/fake-peer";
import { freePort, startPeersStub } from "@magnet-stream/harness";
import { ROOT, buildSite, findChromium, serveSite, startSiteGateway, waitFor, type SiteGateway } from "./site.ts";

const MiB = 1024 * 1024;
/** The file list must show this soon after the drop (no metadata wait). */
const LIST_MS = 5_000;
const TRACKER = "udp://tracker.example.invalid:6969/announce";

const chromiumPath = findChromium();
if (!chromiumPath) {
	console.log("skip .torrent file e2e: no chromium (set CHROMIUM_PATH)");
	process.exit(process.env.REQUIRE_BROWSER_E2E ? 1 : 0);
}

let gateway: SiteGateway | undefined;
let site: Server | undefined;
let siteDir: string | undefined;
let seed: FakeWebSeed | undefined;
let failed = false;

async function main(): Promise<void> {
	const torrent = makeTorrent({ seed: 2026, name: "from-file.mkv", size: 5 * MiB + 54_321, pieceLength: 256 * 1024 });
	seed = await startFakeWebSeed(torrent);
	const file = torrentFile(torrent, { announce: TRACKER, urlList: [seed.url], comment: "e2e" });

	// No peer, no info line: the file is the only way to the file list.
	const stub = await startPeersStub(() => []);
	try {
		const port = await freePort();
		const origin = `http://localhost:${port}`;
		const PAGE = `${origin}/`;
		gateway = await startSiteGateway(origin);
		mkdirSync(join(ROOT, "tools/e2e/results"), { recursive: true });
		siteDir = mkdtempSync(join(ROOT, "tools/e2e/results", "site-"));
		buildSite(stub.url, gateway, siteDir);
		site = await serveSite(siteDir, port);
		await waitFor(PAGE, 30_000);

		const browser = await chromium.launch({ executablePath: chromiumPath, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
		const page = await browser.newPage({ acceptDownloads: true });
		const metadataRequests: string[] = [];
		const peersRequests: URL[] = [];
		page.on("request", (req) => {
			const url = new URL(req.url());
			if (url.pathname.endsWith("/metadata")) metadataRequests.push(url.pathname);
			if (url.pathname === "/peers" && url.searchParams.has("ih")) peersRequests.push(url);
		});
		await page.goto(PAGE, { waitUntil: "domcontentloaded" });
		await page.locator('textarea[aria-label="Magnet link"]').waitFor({ timeout: 30_000 });

		// 1. Not a torrent (through the file picker): refused, nothing started.
		await page.getByTestId("torrent-file-input").setInputFiles({ name: "notes.torrent", mimeType: "application/x-bittorrent", buffer: Buffer.from("not bencode at all") });
		const refused = await page.getByTestId("lookup-error").innerText({ timeout: 10_000 });
		check(/not a valid \.torrent/i.test(refused), `a file that is not a torrent: "${refused}"`);
		check(peersRequests.length === 0, "a refused file started a session");

		// 2. The real file, dropped on the input box.
		const started = Date.now();
		await drop(page, "film.torrent", file);
		await page.locator("p", { hasText: "recovered" }).first().waitFor({ timeout: LIST_MS });
		const listMs = Date.now() - started;
		check(listMs <= LIST_MS, `the file list took ${listMs} ms`);
		await complete(page, 90_000);
		const ms = Date.now() - started;

		check(seed.stats.served === torrent.totalLength, `the web seed served ${seed.stats.served} of ${torrent.totalLength} bytes`);
		check(seed.stats.log.length > 0 && seed.stats.log.every((l) => l.startsWith(`/files/${torrent.name} bytes=`)), `the web seed's requests: ${seed.stats.log.slice(0, 3).join(", ")}`);
		check(metadataRequests.length === 0, `${metadataRequests.length} /metadata requests`);
		check(peersRequests.length === 1 && peersRequests[0].searchParams.get("ih") === torrent.infoHashHex, `/peers requests: ${peersRequests.length}`);
		const sent = peersRequests[0]?.searchParams.get("magnet") ?? "";
		check(new URLSearchParams(sent.slice(sent.indexOf("?") + 1)).getAll("tr").includes(TRACKER), "the /peers request doesn't carry the file's tracker");
		// The URL holds the file's magnet: the info-hash and the web seed, for a reload.
		const url = new URL(page.url());
		const magnet = url.searchParams.get("magnet") ?? "";
		check(magnet.includes(`urn:btih:${torrent.infoHashHex}`) && magnet.includes(`ws=${encodeURIComponent(seed.url)}`), `the page's URL: ${url.search.slice(0, 120)}`);
		console.log(`.torrent file: file list in ${listMs} ms, ${torrent.totalLength} bytes in ${(ms / 1000).toFixed(1)} s from the url-list web seed (${seed.stats.requests} range requests)`);

		// 3. Reload: the magnet in the URL, the info dict from session memory.
		const servedBefore = seed.stats.served;
		// The diagnostics are written 15 s after a change (recorder.ts): let the file's session be kept.
		await page.waitForTimeout(16_000);
		await page.reload({ waitUntil: "domcontentloaded" });
		await page.locator("p", { hasText: "recovered" }).first().waitFor({ timeout: 30_000 });
		check(metadataRequests.length === 0, `${metadataRequests.length} /metadata requests after the reload`);

		// 4. The diagnostics: metadata from the file, then the cache; bytes on the web seed path only.
		await page.getByRole("button", { name: "Home" }).click();
		await page.locator('textarea[aria-label="Magnet link"]').waitFor({ timeout: 10_000 });
		await page.waitForTimeout(5_500);
		await page.getByRole("button", { name: "Diagnostics" }).click();
		const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: "Export as JSON" }).click()]);
		await page.keyboard.press("Escape");
		const text = readFileSync(await download.path(), "utf8");
		const report = JSON.parse(text) as {
			visits: { sessions?: { metadata: { source: string } | null; tunnel: { paths?: Record<string, { downloaded: number }>; messages: number } }[] }[];
		};
		const sessions = report.visits.flatMap((v) => v.sessions ?? []);
		const sources = sessions.map((s) => s.metadata?.source ?? "none");
		check(sources.includes("file") && sources.at(-1) === "cache", `metadata sources: ${sources.join(", ")}`);
		const first = sessions.find((s) => s.metadata?.source === "file")?.tunnel;
		const paths = first?.paths ?? {};
		check((paths.webseed?.downloaded ?? 0) >= torrent.totalLength && !paths.cloudflare?.downloaded && !paths.vps?.downloaded, `the file session's paths: ${JSON.stringify(paths)}`);
		check(!/127\.0\.0\.1|\/files\/|from-file|film\.torrent|tracker\.example/.test(text) && !text.includes(torrent.infoHashHex), "the report names the web seed, the file, its tracker or the info-hash");
		console.log(`reload: file list from session memory (${seed.stats.served - servedBefore} more bytes from the web seed); metadata sources ${sources.join(", ")}`);
		await browser.close();
	} finally {
		await stub.close();
	}
}

/** Drop a file on the magnet box, as a user dragging it from the desktop. */
async function drop(page: Page, name: string, bytes: Uint8Array): Promise<void> {
	const box = page.getByTestId("magnet-box");
	const dataTransfer = await page.evaluateHandle(
		([fileName, b64]) => {
			// Browser-side code: the DOM types aren't loaded here.
			const g = globalThis as unknown as {
				DataTransfer: new () => { items: { add(file: unknown): void } };
				File: new (parts: unknown[], name: string, opts: { type: string }) => unknown;
				atob(s: string): string;
			};
			const raw = g.atob(b64);
			const data = new Uint8Array(raw.length);
			for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i);
			const dt = new g.DataTransfer();
			dt.items.add(new g.File([data], fileName, { type: "application/x-bittorrent" }));
			return dt;
		},
		[name, Buffer.from(bytes).toString("base64")] as const,
	);
	await box.dispatchEvent("dragover", { dataTransfer });
	await box.dispatchEvent("drop", { dataTransfer });
}

async function complete(page: Page, timeout: number): Promise<void> {
	try {
		await page.getByText("· complete", { exact: false }).waitFor({ timeout });
	} catch (e) {
		console.log("PAGE:\n", (await page.locator("body").innerText()).slice(0, 2000));
		throw e;
	}
}

function check(ok: boolean, what: string): void {
	if (!ok) {
		failed = true;
		console.error(`FAIL ${what}`);
	}
}

main()
	.catch((e: unknown) => {
		failed = true;
		console.error(e);
	})
	.finally(async () => {
		await seed?.close();
		site?.close();
		if (siteDir) rmSync(siteDir, { recursive: true, force: true });
		await gateway?.stop();
		process.exit(failed ? 1 : 0);
	});
