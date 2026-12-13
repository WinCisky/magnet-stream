// Web seeds in the browser (M5-02, BEP 19; docs/architecture.md §Chunk
// recovery › Peer sources):
//
//   chromium (system or CHROMIUM_PATH) + three local web seeds + /peers stub
//   (the info dict only, no peer) + the site's primary gateway + the site's
//   production build
//
// A torrent nobody seeds over BitTorrent: the file list comes from the VPS
// info line, and the bytes only from HTTP. The magnet names two web seeds
// (`ws=`) that cannot serve (one sends no CORS headers, the other answers
// 404); the info dict's `url-list` names one that can (CORS, Range). The
// page (on another origin than the seeds, so CORS applies) downloads the
// whole file from that one alone, every piece verified; the two others fail
// (no CORS: a network error on its first request, dropped at once, IMP-06;
// 404: dropped at once) without blocking the
// session. The diagnostics count the bytes on
// the `webseed` path (none through a gateway) and the dropped seeds by
// reason, with no URL anywhere.
//
//   npm run e2e:webseed -w tools/e2e

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { makeTorrent, startFakeWebSeed, type FakeWebSeed } from "@magnet-stream/fake-peer";
import { freePort, startPeersStub } from "@magnet-stream/harness";
import { ROOT, buildSite, findChromium, serveSite, startSiteGateway, waitFor, type SiteGateway } from "./site.ts";

const MiB = 1024 * 1024;

const chromiumPath = findChromium();
if (!chromiumPath) {
	console.log("skip web seed e2e: no chromium (set CHROMIUM_PATH)");
	process.exit(process.env.REQUIRE_BROWSER_E2E ? 1 : 0);
}

let gateway: SiteGateway | undefined;
let site: Server | undefined;
let siteDir: string | undefined;
const seeds: FakeWebSeed[] = [];
let failed = false;

async function main(): Promise<void> {
	// The seeds hold the files; the torrent's info dict then names the good one
	// (same name and bytes: the url-list only changes the info-hash).
	const spec = { seed: 1960, name: "webseed.mkv", size: 6 * MiB + 12_345, pieceLength: 256 * 1024 };
	const plain = makeTorrent(spec);
	const good = await startFakeWebSeed(plain);
	const noCors = await startFakeWebSeed(plain, { cors: false });
	const missing = await startFakeWebSeed(plain, { status: 404 });
	seeds.push(good, noCors, missing);
	const torrent = makeTorrent({ ...spec, urlList: [good.url] });
	const magnet = `magnet:?xt=urn:btih:${torrent.infoHashHex}&dn=${torrent.name}&ws=${encodeURIComponent(noCors.url)}&ws=${encodeURIComponent(missing.url)}`;

	const stub = await startPeersStub(({ ih }) => (ih === torrent.infoHashHex ? [{ info: torrent.info }] : []));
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
		await page.goto(PAGE, { waitUntil: "domcontentloaded" });
		// (COEP require-corp: the web seed answers are CORS responses, allowed.)
		check(await page.evaluate(() => (globalThis as unknown as { crossOriginIsolated: boolean }).crossOriginIsolated), "the page is not cross-origin isolated");

		const started = Date.now();
		await paste(page, magnet);
		await complete(page, 90_000);
		const ms = Date.now() - started;

		// Every byte came from the good seed, by ranges, under its URL (BEP 19: URL + name).
		check(good.stats.served === torrent.totalLength, `the good web seed served ${good.stats.served} of ${torrent.totalLength} bytes`);
		check(good.stats.log.length > 0 && good.stats.log.every((l) => l.startsWith(`/files/${torrent.name} bytes=`)), `the good web seed's requests: ${good.stats.log.slice(0, 3).join(", ")}`);
		check(good.stats.requests < torrent.totalLength / (16 * 1024) / 4, `${good.stats.requests} HTTP requests for ${torrent.totalLength} bytes: blocks not coalesced`);
		// The two others gave nothing (the browser keeps the no-CORS answers from the page).
		check(noCors.stats.requests + noCors.stats.preflights >= 1 && noCors.stats.requests <= 3, `the no-CORS web seed: ${noCors.stats.requests} requests`);
		check(missing.stats.requests <= 1, `the 404 web seed was asked ${missing.stats.requests} times`);
		console.log(
			`web seed: ${torrent.totalLength} bytes in ${(ms / 1000).toFixed(1)} s, ${good.stats.requests} range requests (${good.stats.preflights} preflights); ` +
				`no-CORS seed ${noCors.stats.requests} requests / ${noCors.stats.preflights} preflights, 404 seed ${missing.stats.requests}`,
		);

		const body = await page.locator("body").innerText();
		check(!body.includes("127.0.0.1"), "the page shows a web seed's address");

		// The diagnostics: the bytes on the web seed path, none through a gateway; the dropped seeds by reason.
		await page.getByRole("button", { name: "Home" }).click();
		await page.locator('textarea[aria-label="Magnet link"]').waitFor({ timeout: 10_000 });
		await page.waitForTimeout(5_500);
		await page.getByRole("button", { name: "Diagnostics" }).click();
		const shownPaths = page.getByTestId("path-metrics");
		await shownPaths.waitFor({ timeout: 10_000 });
		const shown = async (m: string) => Number(await shownPaths.locator(`[data-metric="${m}"]`).getAttribute("data-bytes"));
		const [shownSeed, shownCf, shownVps] = await Promise.all([shown("path-webseed-mb"), shown("path-cloudflare-mb"), shown("path-vps-mb")]);
		check(shownSeed >= torrent.totalLength && shownCf === 0 && shownVps === 0, `the menu's data path: ${shownSeed} B from web seeds, ${shownCf} B through Cloudflare, ${shownVps} B through the VPS`);
		const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: "Export as JSON" }).click()]);
		await page.keyboard.press("Escape");
		const text = readFileSync(await download.path(), "utf8");
		const report = JSON.parse(text) as {
			visits: {
				sessions?: { tunnel: { paths?: Record<string, { downloaded: number }>; webseeds?: { sources: number; refused: number; failures: Record<string, number>; dropped: Record<string, number> } } }[];
			}[];
			health: { tunnel: { details: { paths?: Record<string, { downloaded: number }>; webseeds?: { sessions: number; dropped: Record<string, number> } } } };
		};
		const last = report.visits.flatMap((v) => v.sessions ?? []).at(-1)?.tunnel;
		check((last?.paths?.webseed?.downloaded ?? 0) >= torrent.totalLength, `the session's paths: ${JSON.stringify(last?.paths)}`);
		check(last?.webseeds?.sources === 3 && last.webseeds.refused === 0, `the session's web seeds: ${JSON.stringify(last?.webseeds)}`);
		// Both are dropped at once: the 404 seed (`http_4xx`), and the no-CORS one,
		// whose first request failed with `network` before it ever sent a byte
		// (the browser refuses its answer; retrying cannot help, IMP-06).
		const failures = last?.webseeds?.failures ?? {};
		const dropped = last?.webseeds?.dropped ?? {};
		check(dropped.http_4xx === 1 && dropped.network === 1 && failures.network === 1 && failures.http_4xx === 1, `web seeds failed ${JSON.stringify(failures)}, dropped ${JSON.stringify(dropped)}`);
		check((report.health.tunnel.details.webseeds?.sessions ?? 0) >= 1, `the report's web seeds: ${JSON.stringify(report.health.tunnel.details.webseeds)}`);
		check(!/127\.0\.0\.1|\/files\/|webseed\.mkv/.test(text) && !text.includes(torrent.infoHashHex), "the report names a web seed, the file or the info-hash");
		console.log(`diagnostics: ${shownSeed} B from web seeds, 0 through the gateways; failed ${JSON.stringify(failures)}, dropped ${JSON.stringify(dropped)}`);
		await browser.close();
	} finally {
		await stub.close();
	}
}

async function paste(page: Page, link: string): Promise<void> {
	const box = page.locator('textarea[aria-label="Magnet link"]');
	await box.waitFor({ timeout: 30_000 });
	await box.fill("");
	await box.click();
	await page.keyboard.insertText(link);
	await page.locator('button[aria-label="Search"]').click();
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
		await Promise.all(seeds.map((s) => s.close()));
		site?.close();
		if (siteDir) rmSync(siteDir, { recursive: true, force: true });
		await gateway?.stop();
		process.exit(failed ? 1 : 0);
	});
