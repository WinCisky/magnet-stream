// Session memory in the browser (M3-04): a reload halfway through a
// download resumes from what IndexedDB kept, with no `/peers` request and
// no metadata fetch (BEP 9), and the download completes; a magnet only
// looked up before lists its files again from the cache within 1 s. Those
// run with "Save partial video chunks" on (OQ-13 revised: the pieces are
// kept), set before the first page loads.
//
// Then, in another browser context with the option off (the default):
// the torrent is ephemeral (recorded so in OPFS, not marked saved in the
// session memory); switching to another file of it keeps its pieces; a
// second tab's start sweep removes a killed tab's leftover but spares the
// torrent the first tab has open; once that tab is killed, the next start
// sweeps its pieces too; and a video watched and closed leaves nothing in
// OPFS nor in the Saved list.
//
//   chromium (system or CHROMIUM_PATH) + fake peers + /peers stub + wrangler dev + the site's production build
//
// The magnets carry no peer hint (`x.pe`): after the reload, the only
// addresses the session knows are those it remembered.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { makeTorrent, startFakePeer } from "@magnet-stream/fake-peer";
import { closedPort, freePort, startPeersStub } from "@magnet-stream/harness";
import { pieceStore, plantLeftover, sweepResult } from "./opfs-probe.ts";
import { ROOT, buildSite, findChromium, serveSite, startSiteGateway, waitFor, type SiteGateway } from "./site.ts";

const FILE_BYTES = 64 * 1024 * 1024;
/** Reload once this much is recovered. */
const RELOAD_AT_PERCENT = 15;
/** The cached file list must show within this (acceptance criterion). */
const CACHED_LIST_MS = 1_000;

const chromiumPath = findChromium();
if (!chromiumPath) {
	console.log("skip resume e2e: no chromium (set CHROMIUM_PATH)");
	process.exit(process.env.REQUIRE_BROWSER_E2E ? 1 : 0);
}

let dev: SiteGateway | undefined;
let site: Server | undefined;
let siteDir: string | undefined;
let failed = false;

async function main(): Promise<void> {
	const film = makeTorrent({ seed: 140, name: "film.mkv", size: FILE_BYTES, pieceLength: 256 * 1024 });
	const show = makeTorrent({
		seed: 141,
		name: "show",
		pieceLength: 64 * 1024,
		files: [
			{ path: ["ep1.mkv"], length: 1024 * 1024 },
			{ path: ["ep2.mkv"], length: 1024 * 1024 },
		],
	});
	// Paced seeds: the download lasts long enough to reload in the middle.
	const seeds = await Promise.all([startFakePeer({ torrent: film, blockGapMs: 10 }), startFakePeer({ torrent: film, blockGapMs: 10 })]);
	const showPeer = await startFakePeer({ torrent: show });
	const dead = await closedPort();
	const stub = await startPeersStub([`127.0.0.1:${dead}`, ...seeds.map((p) => p.addr), showPeer.addr]);
	const magnet = (ih: string, name: string) => `magnet:?xt=urn:btih:${ih}&dn=${name}`;
	try {
		const port = await freePort();
		const PAGE = `http://localhost:${port}/`;
		dev = await startSiteGateway(`http://localhost:${port}`);
		mkdirSync(join(ROOT, "tools/e2e/results"), { recursive: true });
		siteDir = mkdtempSync(join(ROOT, "tools/e2e/results", "site-"));
		buildSite(stub.url, dev, siteDir);
		site = await serveSite(siteDir, port);
		await waitFor(PAGE, 30_000);

		const browser = await chromium.launch({ executablePath: chromiumPath, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
		const page = await browser.newPage();
		const peersRequests: string[] = [];
		page.on("request", (req) => {
			const url = new URL(req.url());
			if (url.pathname === "/peers" && url.searchParams.has("ih")) peersRequests.push(url.searchParams.get("ih")!);
		});
		// "Save partial video chunks" on (the Preferences menu's key): the resume needs the pieces kept.
		await page.addInitScript(() => globalThis.localStorage.setItem("mw-save-pieces", "on"));
		await page.goto(PAGE, { waitUntil: "domcontentloaded" });

		// 1. Open the film, recover part of it.
		await paste(page, magnet(film.infoHashHex, "film.mkv"));
		await waitUntil(async () => (await percent(page)) >= RELOAD_AT_PERCENT, 120_000, "the film never got going");
		// Notes are written every few seconds: wait for a peer that delivered.
		await waitUntil(async () => (await memory(page, film.infoHashHex)).delivering > 0, 30_000, "no peer note was kept");
		const before = await percent(page);
		check(before < 90, `the film went too fast to test a resume (${before}%)`);
		const kept = await memory(page, film.infoHashHex);
		check(kept.info && kept.saved, `metadata kept: ${kept.info}, saved: ${kept.saved}`);
		const peersBefore = stub.requests();
		const metadataBefore = seeds.reduce((n, p) => n + p.stats.metadataRequests, 0);
		check(peersBefore === 1, `expected 1 /peers request before the reload, got ${peersBefore}`);

		// 2. Reload in the middle: resume without discovery or BEP 9, and complete.
		await page.reload({ waitUntil: "domcontentloaded" });
		try {
			await page.getByText("· complete", { exact: false }).waitFor({ timeout: 180_000 });
		} catch (e) {
			console.log("PAGE:\n", (await page.locator("body").innerText()).slice(0, 1500));
			throw e;
		}
		check(stub.requests() === peersBefore, `the resumed session asked /peers (${stub.requests() - peersBefore} more)`);
		check(peersRequests.filter((ih) => ih === film.infoHashHex).length === 1, `the browser sent ${peersRequests.length} /peers requests for the film`);
		const metadataAfter = seeds.reduce((n, p) => n + p.stats.metadataRequests, 0);
		check(metadataAfter === metadataBefore, `the resumed session fetched the metadata again (${metadataAfter - metadataBefore} requests)`);
		check((await mapBits(page, film.infoHashHex)) === film.pieceCount, "the film's pieces aren't all saved");

		// 3. A magnet only looked up: the second paste lists its files from the cache.
		await page.getByRole("button", { name: "Home" }).click();
		await paste(page, magnet(show.infoHashHex, "show"));
		const ep1 = page.getByRole("button", { name: /ep1\.mkv/ }).first();
		await ep1.waitFor({ timeout: 60_000 });
		await waitUntil(async () => (await memory(page, show.infoHashHex)).info, 10_000, "the looked-up metadata wasn't kept");
		const showMetadata = showPeer.stats.metadataRequests;
		await page.getByRole("button", { name: "Home" }).click();
		const started = Date.now();
		await paste(page, magnet(show.infoHashHex, "show"));
		await ep1.waitFor({ timeout: 10_000 });
		const listMs = Date.now() - started;
		check(listMs <= CACHED_LIST_MS, `the cached file list took ${listMs} ms (limit ${CACHED_LIST_MS})`);
		await page.waitForTimeout(1_000);
		check(showPeer.stats.metadataRequests === showMetadata, "the second paste fetched the metadata again");
		const saved = await memory(page, show.infoHashHex);
		check(!saved.saved, "a magnet only looked up is marked saved");

		// 4. Deleting the film deletes what was kept about it.
		await page.getByRole("button", { name: "Home" }).click();
		await page.getByRole("button", { name: "Library" }).click();
		await page.getByRole("button", { name: "Delete film.mkv" }).click();
		// The confirm button ignores a click within 400 ms of appearing (ConfirmDelete: no double-click delete).
		await page.waitForTimeout(500);
		await page.getByRole("button", { name: "Delete", exact: true }).click();
		await page.getByText("Nothing saved yet").waitFor({ timeout: 15_000 });
		const gone = await memory(page, film.infoHashHex);
		check(!gone.info && !gone.saved && gone.notes === 0, `records left after the delete: ${JSON.stringify(gone)}`);

		// 5. "Save partial video chunks" off (the default): another context (its own storage), two tabs.
		const ih = show.infoHashHex;
		const EP1 = Array.from({ length: 16 }, (_, i) => i);
		const EP2 = Array.from({ length: 16 }, (_, i) => 16 + i);
		const has = (pieces: number[], want: number[]) => want.every((p) => pieces.includes(p));
		const context = await browser.newContext();
		const tabA = await context.newPage();
		await tabA.goto(PAGE, { waitUntil: "domcontentloaded" });
		await paste(tabA, magnet(ih, "show"));
		await tabA.getByRole("button", { name: /ep1\.mkv/ }).first().click({ timeout: 60_000 });
		await tabA.getByText("· complete", { exact: false }).waitFor({ timeout: 180_000 });
		const opened = await pieceStore(tabA, ih);
		check(opened.ephemeral && has(opened.pieces, EP1), `ep1 open: ephemeral ${opened.ephemeral}, pieces ${opened.pieces.length}`);
		check(!(await memory(tabA, ih)).saved, "a torrent opened with saving off is marked saved");
		// Another file of it ("Other videos"): ep1's pieces aren't deleted in between.
		await tabA.getByRole("button", { name: /Other videos/ }).click();
		await tabA.getByRole("dialog", { name: "Choose another video" }).getByRole("button", { name: /ep2\.mkv/ }).click();
		await waitUntil(async () => new URL(tabA.url()).searchParams.get("file") === "1", 10_000, "ep2 never opened");
		await waitUntil(async () => has((await pieceStore(tabA, ih)).pieces, EP2), 180_000, "ep2 never recovered");
		await tabA.waitForTimeout(1_000);
		const switched = await pieceStore(tabA, ih);
		check(switched.ephemeral && has(switched.pieces, [...EP1, ...EP2]), `after switching to ep2: ${switched.pieces.length} pieces (ep1's kept: ${has(switched.pieces, EP1)})`);
		// A killed tab's leftover (planted), then a second tab: its start sweep removes that one, not the open one.
		const LEFT = "f".repeat(40);
		await plantLeftover(tabA, LEFT);
		check((await pieceStore(tabA, LEFT)).names.length === 3, "the leftover wasn't planted");
		const tabB = await context.newPage();
		await tabB.goto(PAGE, { waitUntil: "domcontentloaded" });
		// The sweep is over: it deleted the leftover and left the torrent tab A holds.
		const sweptB = await sweepResult(tabB);
		check(sweptB.deleted === 1 && sweptB.kept === 1, `the second tab's start sweep: ${JSON.stringify(sweptB)}`);
		check((await pieceStore(tabB, LEFT)).names.length === 0, "the start sweep left a killed tab's pieces");
		check(has((await pieceStore(tabB, ih)).pieces, [...EP1, ...EP2]), "the start sweep deleted the torrent another tab has open");
		await tabB.close();
		// The tab is killed (no pagehide): its pieces stay, and the next start sweeps them.
		const crashed = new Promise<boolean>((resolve) => tabA.once("crash", () => resolve(true)));
		const cdp = await context.newCDPSession(tabA);
		void cdp.send("Page.crash").catch(() => {});
		check(await Promise.race([crashed, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 30_000))]), "tab A never crashed");
		// The crashed tab goes before another page of the site opens: Chromium may otherwise
		// hand the new page to the dying renderer (it also hosted the site's service worker),
		// and on a slow runner that navigation hangs (seen in CI).
		await tabA.close().catch(() => {});
		// A file of the site that isn't the app (no sweep): the killed tab's pieces are there.
		const tabC = await openAfterCrash(context, `${PAGE}favicon.svg`);
		check(has((await pieceStore(tabC, ih)).pieces, EP1), "the killed tab's pieces were gone before the next start");
		await tabC.goto(PAGE, { waitUntil: "domcontentloaded" });
		const sweptC = await sweepResult(tabC);
		check(sweptC.deleted === 1 && sweptC.kept === 0, `the next start's sweep: ${JSON.stringify(sweptC)}`);
		check((await pieceStore(tabC, ih)).names.length === 0, "the next start didn't sweep the killed tab's pieces");
		// Watched and closed: nothing left in OPFS, nothing in the Saved list.
		await paste(tabC, magnet(ih, "show"));
		await tabC.getByRole("button", { name: /ep1\.mkv/ }).first().click({ timeout: 60_000 });
		await tabC.getByText("· complete", { exact: false }).waitFor({ timeout: 180_000 });
		check(has((await pieceStore(tabC, ih)).pieces, EP1), "ep1's pieces aren't in OPFS while it is open");
		await tabC.getByRole("button", { name: "Home" }).click();
		await waitUntil(async () => (await pieceStore(tabC, ih)).names.length === 0, 15_000, "pieces left after closing the video with saving off");
		await tabC.getByRole("button", { name: "Library" }).click();
		await tabC.getByText("Nothing saved yet. Turn on 'Save partial video chunks' in Preferences to keep what you watch.").waitFor({ timeout: 10_000 });
		await context.close();
		await browser.close();
		console.log(
			`resume: reload at ${before.toFixed(1)}% → complete with no /peers and no metadata request; cached file list in ${listMs} ms; delete cascades; ` +
				"saving off: ephemeral, kept across a file switch, spared by another tab's sweep, swept after a killed tab, gone once closed",
		);
	} finally {
		await Promise.all([...seeds, showPeer].map((p) => p.close()));
		await stub.close();
		site?.close();
		if (siteDir) rmSync(siteDir, { recursive: true, force: true });
		await dev?.stop();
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

/** "37.5% recovered" on the video page (0 until shown). */
async function percent(page: Page): Promise<number> {
	const text = await page
		.locator("p", { hasText: "recovered" })
		.first()
		.innerText({ timeout: 500 })
		.catch(() => "");
	const m = /([\d.]+)\s*%/.exec(text);
	return m ? Number(m[1]) : 0;
}

/** What the session memory (IndexedDB) holds for a torrent. */
function memory(page: Page, infoHash: string): Promise<{ info: boolean; saved: boolean; notes: number; delivering: number }> {
	return page.evaluate(async (ih) => {
		// Browser-side code: the DOM types aren't loaded here.
		type Req<T> = { result: T; onsuccess: (() => void) | null; onerror: (() => void) | null; onupgradeneeded?: (() => void) | null };
		type Store = { get(key: string): Req<unknown> };
		type Db = { objectStoreNames: { contains(name: string): boolean }; transaction(names: string[]): { objectStore(name: string): Store }; close(): void };
		const idb = (globalThis as unknown as { indexedDB: { open(name: string): Req<Db>; databases(): Promise<{ name?: string }[]> } }).indexedDB;
		// Opening a database that doesn't exist would create it, empty.
		if (!(await idb.databases()).some((d) => d.name === "magnet-stream-memory")) return { info: false, saved: false, notes: 0, delivering: 0 };
		const wait = <T>(req: Req<T>) =>
			new Promise<T>((resolve, reject) => {
				req.onsuccess = () => resolve(req.result);
				req.onerror = () => reject(new Error("idb"));
			});
		const db = await wait(idb.open("magnet-stream-memory"));
		try {
			if (!db.objectStoreNames.contains("torrents")) return { info: false, saved: false, notes: 0, delivering: 0 };
			const tx = db.transaction(["torrents", "peers"]);
			const torrent = (await wait(tx.objectStore("torrents").get(ih))) as { info?: unknown; saved?: boolean } | undefined;
			const peers = (await wait(tx.objectStore("peers").get(ih))) as { notes?: { delivered?: number }[] } | undefined;
			const notes = peers?.notes ?? [];
			return {
				info: torrent?.info instanceof Uint8Array,
				saved: torrent?.saved === true,
				notes: notes.length,
				delivering: notes.filter((n) => (n.delivered ?? 0) > 0).length,
			};
		} finally {
			db.close();
		}
	}, infoHash);
}

/** Verified pieces in the torrent's OPFS map. */
function mapBits(page: Page, infoHash: string): Promise<number> {
	return page.evaluate(async (ih) => {
		type Dir = {
			getDirectoryHandle(name: string): Promise<Dir>;
			getFileHandle(name: string): Promise<{ getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer> }> }>;
		};
		const storage = (globalThis as unknown as { navigator: { storage: { getDirectory(): Promise<Dir> } } }).navigator.storage;
		try {
			const dir = await (await storage.getDirectory()).getDirectoryHandle("pieces");
			const map = new Uint8Array(await (await (await dir.getFileHandle(`${ih}.map`)).getFile()).arrayBuffer());
			let bits = 0;
			for (const byte of map) for (let i = 0; i < 8; i++) bits += (byte >> i) & 1;
			return bits;
		} catch {
			return 0;
		}
	}, infoHash);
}

/**
 * A new page of the site right after a tab crash. Its first navigation can land in the
 * crashed renderer while Chromium tears it down and never commit: give it a bounded
 * wait and, failing that, a fresh page (the storage is the context's, so nothing is lost).
 */
async function openAfterCrash(context: BrowserContext, url: string): Promise<Page> {
	for (let attempt = 1; ; attempt++) {
		const page = await context.newPage();
		try {
			await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
			if (attempt > 1) console.log(`after the crash: page opened on attempt ${attempt}`);
			return page;
		} catch (e) {
			await page.close().catch(() => {});
			if (attempt >= 4) throw e;
			await new Promise((resolve) => setTimeout(resolve, 2_000));
		}
	}
}

async function waitUntil(test: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
	const until = Date.now() + timeoutMs;
	while (Date.now() < until) {
		if (await test()) return;
		await new Promise((r) => setTimeout(r, 250));
	}
	throw new Error(what);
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
	.finally(() => process.exit(failed ? 1 : 0));
