// TEMPORARY (player investigation): play FILE through fake peer → gateway → site, report libmedia errors.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { basename, join } from "node:path";
import { chromium } from "playwright-core";
import { makeTorrent, startFakePeer } from "@magnet-stream/fake-peer";
import { freePort, startPeersStub } from "@magnet-stream/harness";
import { ROOT, buildSite, findChromium, serveSite, startSiteGateway, waitFor, type SiteGateway } from "./site.ts";

const files = process.argv.slice(2);
let dev: SiteGateway | undefined;
let site: Server | undefined;
let siteDir: string | undefined;
const peers: { close(): Promise<void> }[] = [];
const torrents = files.map((f) => makeTorrent({ content: new Uint8Array(readFileSync(f)), name: basename(f), pieceLength: 256 * 1024 }));
for (const t of torrents) peers.push(await startFakePeer({ torrent: t }));
const stub = await startPeersStub((peers as unknown as { addr: string }[]).map((p) => p.addr));
try {
	const port = await freePort();
	const PAGE = `http://localhost:${port}/`;
	dev = await startSiteGateway(`http://localhost:${port}`);
	mkdirSync(join(ROOT, "tools/e2e/results"), { recursive: true });
	siteDir = mkdtempSync(join(ROOT, "tools/e2e/results", "site-"));
	buildSite(stub.url, dev, siteDir);
	site = await serveSite(siteDir, port);
	await waitFor(PAGE, 30_000);
	const browser = await chromium.launch({ executablePath: findChromium(), args: ["--no-sandbox", "--disable-dev-shm-usage"] });
	for (let i = 0; i < files.length; i++) {
		const page = await browser.newPage();
		const logs: string[] = [];
		page.on("console", (m) => logs.push(`${m.type()}: ${m.text()}`));
		page.on("pageerror", (e) => logs.push(`pageerror: ${e.message}`));
		await page.goto(PAGE, { waitUntil: "domcontentloaded" });
		const box = page.locator('textarea[aria-label="Magnet link"]');
		await box.waitFor({ timeout: 30_000 });
		await box.click();
		await page.keyboard.insertText(torrents[i].magnet);
		await page.locator('button[aria-label="Search"]').click();
		await page.locator('[aria-label="Video player"][data-player]').waitFor({ state: "attached", timeout: 60_000 });
		const player = await page.locator('[aria-label="Video player"]').getAttribute("data-player");
		await page.locator('button.size-16[aria-label="Play"]').click({ timeout: 60_000 }).catch(() => {});
		let result = "timeout";
		const until = Date.now() + 40_000;
		while (Date.now() < until) {
			if (await page.getByText("This video can't be played here").count()) {
				result = "ERROR: " + (await page.locator('[aria-label="Video player"] p.max-w-md').innerText().catch(() => "?"));
				break;
			}
			const now = Number(await page.locator('[role="slider"][aria-label="Seek"]').getAttribute("aria-valuenow", { timeout: 500 }).catch(() => 0));
			if (now >= 4) {
				result = `playing (${now} s)`;
				break;
			}
			await new Promise((r) => setTimeout(r, 250));
		}
		console.log(`== ${basename(files[i])} [${player}] ${result}`);
		for (const l of logs.filter((l) => /error|warn|fail|fatal/i.test(l)).slice(-15)) console.log("   ", l.slice(0, 300));
		await page.close();
	}
	await browser.close();
} finally {
	for (const p of peers) await p.close();
	await stub.close();
	site?.close();
	if (siteDir) rmSync(siteDir, { recursive: true, force: true });
	await dev?.stop();
}
process.exit(0);
