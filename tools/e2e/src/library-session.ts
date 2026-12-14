// The Library page (U2-04, docs/design.md §5.2, UX-05): tabs Saved | History
// on one screen, the tab in the URL (`?library=saved|history`, the old
// `?saved` opens Saved), a tab switch replacing the URL so back/forward
// leave and re-enter the Library.
//
// - History: a magnet looked up appears; the search filters by name and by
//   info-hash, with "No match for '…'." otherwise; a row reopens the magnet
//   at the file last opened; remove one entry, then "Clear history"; with
//   Incognito on a new lookup adds nothing and the empty state says so.
// - Saved ("Save partial video chunks" on): two videos recovered in full
//   and one partial (planted in OPFS); "Complete only" hides the partial one.
//
//   chromium (system or CHROMIUM_PATH) + fake peers + /peers stub + wrangler dev + the site's production build
//
// LIBRARY_SCREENSHOTS=<dir>: also save screenshots of both tabs, with data
// and empty, at 375×667 and 1920×1080, light and dark.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";
import { makeTorrent, startFakePeer } from "@magnet-stream/fake-peer";
import { freePort, startPeersStub } from "@magnet-stream/harness";
import { plantSaved } from "./opfs-probe.ts";
import { ROOT, buildSite, findChromium, serveSite, startSiteGateway, waitFor, type SiteGateway } from "./site.ts";

const chromiumPath = findChromium();
if (!chromiumPath) {
	console.log("skip library e2e: no chromium (set CHROMIUM_PATH)");
	process.exit(process.env.REQUIRE_BROWSER_E2E ? 1 : 0);
}

const SHOTS = process.env.LIBRARY_SCREENSHOTS;
const VIEWPORTS = [
	{ width: 375, height: 667 },
	{ width: 1920, height: 1080 },
] as const;
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

let dev: SiteGateway | undefined;
let site: Server | undefined;
let siteDir: string | undefined;
let failed = false;

async function main(): Promise<void> {
	const show = makeTorrent({
		seed: 160,
		name: "show",
		pieceLength: 64 * 1024,
		files: [
			{ path: ["ep1.mkv"], length: 1024 * 1024 },
			{ path: ["ep2.mkv"], length: 1024 * 1024 },
		],
	});
	const clip = makeTorrent({ seed: 161, name: "clip.mkv", size: 1024 * 1024, pieceLength: 64 * 1024 });
	const peers = await Promise.all([startFakePeer({ torrent: show }), startFakePeer({ torrent: clip })]);
	const stub = await startPeersStub(peers.map((p) => p.addr));
	const magnet = (ih: string, name: string) => `magnet:?xt=urn:btih:${ih}&dn=${name}`;
	const showMagnet = magnet(show.infoHashHex, "show");
	const clipMagnet = magnet(clip.infoHashHex, "clip.mkv");
	const PARTIAL = "e".repeat(40);
	try {
		const port = await freePort();
		const PAGE = `http://localhost:${port}/`;
		dev = await startSiteGateway(`http://localhost:${port}`);
		mkdirSync(join(ROOT, "tools/e2e/results"), { recursive: true });
		siteDir = mkdtempSync(join(ROOT, "tools/e2e/results", "site-"));
		buildSite(stub.url, dev, siteDir);
		site = await serveSite(siteDir, port);
		await waitFor(PAGE, 30_000);
		if (SHOTS) mkdirSync(SHOTS, { recursive: true });

		const browser = await chromium.launch({ executablePath: chromiumPath, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
		const page = await browser.newPage({ viewport: DEFAULT_VIEWPORT });
		// "Save partial video chunks" on (the Preferences menu's key): the Saved tab needs videos kept.
		await page.addInitScript(() => globalThis.localStorage.setItem("mw-save-pieces", "on"));
		await page.goto(PAGE, { waitUntil: "domcontentloaded" });

		const tab = (name: "Saved" | "History") => page.getByRole("tab", { name, exact: true });
		const selected = async (name: "Saved" | "History") => (await tab(name).getAttribute("aria-selected")) === "true";
		const params = () => new URL(page.url()).searchParams;
		const historyLength = () => page.evaluate(() => (globalThis as unknown as { history: { length: number } }).history.length);
		const showRow = page.getByRole("button", { name: /^show/ });
		const clipRow = page.getByRole("button", { name: /^clip\.mkv/ });
		const search = page.getByRole("searchbox", { name: "Search the history" });

		// 1. Empty: the home button "Library" (icon only on mobile) opens the Saved tab; History says it has nothing.
		await page.getByRole("button", { name: "Library" }).waitFor({ timeout: 30_000 });
		await shoot(page, "home");
		await openLibrary(page);
		check(params().get("library") === "saved", `the Library button opened ${page.url()}`);
		check(await selected("Saved"), "the Saved tab isn't selected");
		await page.getByText("Nothing saved yet. Turn on 'Save partial video chunks' in Preferences to keep what you watch.").waitFor({ timeout: 15_000 });
		await shoot(page, "saved-empty");
		const before = await historyLength();
		await tab("History").click();
		await waitUntil(async () => params().get("library") === "history", 5_000, "the History tab didn't put ?library=history in the URL");
		check((await historyLength()) === before, "switching tab added a history entry");
		await page.getByText("Nothing here yet.").waitFor({ timeout: 10_000 });
		check(!(await page.getByText("Incognito is on").isVisible()), "the incognito hint shows with Incognito off");
		await shoot(page, "history-empty");
		await page.getByRole("button", { name: "Back" }).click();

		// 2. Two lookups: the show (two videos, ep1 picked) and the clip (one video). Both recovered and saved.
		await paste(page, showMagnet);
		await page.getByRole("button", { name: /ep1\.mkv/ }).first().click({ timeout: 60_000 });
		await page.getByText("· complete", { exact: false }).waitFor({ timeout: 120_000 });
		await page.getByRole("button", { name: "Home" }).click();
		await paste(page, clipMagnet);
		await page.getByText("· complete", { exact: false }).waitFor({ timeout: 120_000 });
		await page.getByRole("button", { name: "Home" }).click();
		// A partial video: one piece of four.
		await plantSaved(page, PARTIAL, { name: "partial.mkv", pieceLength: 64 * 1024, pieces: 4, have: [0] });

		// 3. Saved: three videos, one partial; "Complete only" hides it.
		await openLibrary(page);
		const partialRow = page.getByRole("button", { name: /^partial\.mkv/ });
		await partialRow.waitFor({ timeout: 15_000 });
		check(await page.getByRole("button", { name: /^ep1\.mkv/ }).isVisible(), "ep1.mkv isn't in Saved");
		check(await clipRow.isVisible(), "clip.mkv isn't in Saved");
		const summary = await page.getByTestId("saved-summary").innerText();
		check(/3 videos/.test(summary) && /1 partial/.test(summary), `the summary reads "${summary}"`);
		await shoot(page, "saved-data");
		await page.getByRole("switch", { name: "Complete only" }).click();
		await partialRow.waitFor({ state: "hidden", timeout: 5_000 });
		check(await clipRow.isVisible(), "Complete only hid a complete video");
		await shoot(page, "saved-complete-only");

		// 4. History: both lookups, most recent first; the show's last file named.
		await tab("History").click();
		await showRow.waitFor({ timeout: 10_000 });
		await clipRow.waitFor({ timeout: 10_000 });
		const showText = await showRow.innerText();
		check(/opened (just now|\d+ min ago)/.test(showText) && /last: ep1\.mkv/.test(showText), `the show's row reads "${showText.replace(/\s+/g, " ")}"`);
		const order = await page.getByRole("listitem").allInnerTexts();
		check(order.length === 2 && order[0].startsWith("clip.mkv"), "History isn't most recent first");
		await shoot(page, "history-data");

		// 5. Search: by name, by info-hash, no match.
		await search.fill("SHO");
		await clipRow.waitFor({ state: "hidden", timeout: 5_000 });
		check(await showRow.isVisible(), "searching the name hid its row");
		await search.fill(clip.infoHashHex.slice(0, 10));
		await showRow.waitFor({ state: "hidden", timeout: 5_000 });
		check(await clipRow.isVisible(), "searching the info-hash hid its row");
		await search.fill("nothing-like-it");
		await page.getByText("No match for 'nothing-like-it'.").waitFor({ timeout: 5_000 });
		await shoot(page, "history-no-match");
		await search.fill("");
		await showRow.waitFor({ timeout: 5_000 });

		// 6. A row opens its magnet at the file last opened; back returns to History, forward to the video.
		await showRow.click();
		await waitUntil(async () => params().get("magnet") === showMagnet, 10_000, "the History row didn't open its magnet");
		check(params().get("file") === "0", `the History row opened file ${params().get("file")}, not the last one`);
		await page.getByRole("button", { name: "Home" }).waitFor({ timeout: 30_000 });
		await page.getByText("ep1.mkv").first().waitFor({ timeout: 30_000 });
		await page.goBack();
		await waitUntil(async () => params().get("library") === "history", 10_000, "back didn't return to the History tab");
		await showRow.waitFor({ timeout: 10_000 });
		check(await selected("History"), "back returned to the Library on another tab");
		await page.goForward();
		await waitUntil(async () => params().get("magnet") === showMagnet && params().get("file") === "0", 10_000, "forward didn't return to the video");
		await page.goBack();
		await showRow.waitFor({ timeout: 10_000 });

		// 7. Remove one entry, then clear the history (both confirmed).
		// A double click arms the confirmation and goes no further.
		await page.getByRole("button", { name: "Remove clip.mkv from History" }).dblclick();
		await page.waitForTimeout(500);
		check(await clipRow.isVisible(), "a double click removed a History entry without confirmation");
		// Arming another confirmation disarms the first: one at a time.
		await page.getByRole("button", { name: "Clear history" }).click();
		check((await page.getByRole("button", { name: "Delete", exact: true }).count()) === 0, "two confirmations armed at once");
		await page.getByRole("button", { name: "Remove clip.mkv from History" }).click();
		// The confirm button ignores a click within 400 ms of appearing.
		await page.waitForTimeout(500);
		await page.getByRole("button", { name: "Delete", exact: true }).click();
		await clipRow.waitFor({ state: "hidden", timeout: 10_000 });
		check(await showRow.isVisible(), "removing one entry removed another");
		// Focus moves to the next row's remove button, not to the page.
		await waitUntil(
			() => page.evaluate(() => (globalThis as unknown as { document: { activeElement: { getAttribute(n: string): string | null } | null } }).document.activeElement?.getAttribute("aria-label") === "Remove show from History"),
			5_000,
			"focus didn't move to the remaining row after a remove",
		);
		await page.getByRole("button", { name: "Clear history" }).click();
		await page.waitForTimeout(500);
		await page.getByRole("button", { name: "Clear history" }).click();
		await page.getByText("Nothing here yet.").waitFor({ timeout: 10_000 });

		// 8. Incognito on: a lookup adds nothing, and the empty History says why.
		await page.evaluate(() => globalThis.localStorage.setItem("mw-incognito", "on"));
		await page.getByRole("button", { name: "Back" }).click();
		await paste(page, clipMagnet);
		await page.getByText("· complete", { exact: false }).waitFor({ timeout: 120_000 });
		await page.waitForTimeout(1_000);
		await page.getByRole("button", { name: "Home" }).click();
		await openLibrary(page);
		await tab("History").click();
		await page.getByText("Nothing here yet. Incognito is on: nothing is being added.").waitFor({ timeout: 10_000 });
		check(!(await clipRow.isVisible()), "a lookup in Incognito was added to History");
		check((await historyRows(page)) === 0, "a lookup in Incognito was written to the history database");
		await shoot(page, "history-empty-incognito");
		await page.evaluate(() => globalThis.localStorage.removeItem("mw-incognito"));

		// 9. The URL picks the tab: the old `?saved` opens Saved (and reads `?library=saved` after), `?library=history` History.
		await page.goto(`${PAGE}?saved`, { waitUntil: "domcontentloaded" });
		await waitUntil(async () => params().get("library") === "saved", 15_000, "?saved wasn't rewritten as ?library=saved");
		check(await selected("Saved"), "?saved didn't open the Saved tab");
		await page.goto(`${PAGE}?library=history`, { waitUntil: "domcontentloaded" });
		await tab("History").waitFor({ timeout: 15_000 });
		await waitUntil(() => selected("History"), 10_000, "?library=history didn't open the History tab");

		// 10. Home → Library (push) → History (replace): back goes home, forward to History.
		await page.goto(PAGE, { waitUntil: "domcontentloaded" });
		await openLibrary(page);
		const entered = await historyLength();
		await tab("History").click();
		await waitUntil(async () => params().get("library") === "history", 5_000, "the tab switch didn't reach the URL");
		check((await historyLength()) === entered, "the tab switch pushed a history entry");
		await page.goBack();
		await page.locator('textarea[aria-label="Magnet link"]').waitFor({ timeout: 10_000 });
		check(!params().has("library"), "back from the Library didn't go home");
		await page.goForward();
		await waitUntil(async () => params().get("library") === "history", 10_000, "forward didn't return to the Library");
		await waitUntil(() => selected("History"), 10_000, "forward returned to the Library on another tab");

		await browser.close();
		console.log(
			"library: History records a lookup, not in Incognito; search by name and info-hash; open at the last file; remove (no double-click delete, one confirmation armed at a time, focus kept) and clear; " +
				"Complete only hides a partial video; ?saved and ?library= pick the tab; tab switches replace the URL, back/forward work" +
				(SHOTS ? `; screenshots in ${SHOTS}` : ""),
		);
	} finally {
		await Promise.all(peers.map((p) => p.close()));
		await stub.close();
		site?.close();
		if (siteDir) rmSync(siteDir, { recursive: true, force: true });
		await dev?.stop();
	}
}

/** Click "Library" on home until the page (hydrated) shows the Library. */
async function openLibrary(page: Page): Promise<void> {
	const button = page.getByRole("button", { name: "Library" });
	await button.waitFor({ timeout: 30_000 });
	const by = Date.now() + 30_000;
	while (Date.now() < by) {
		await button.click().catch(() => {});
		if (await isVisible(page.getByRole("heading", { name: "Library" }), 1_000)) return;
	}
	throw new Error("the Library didn't open");
}

async function isVisible(locator: Locator, timeoutMs: number): Promise<boolean> {
	try {
		await locator.waitFor({ timeout: timeoutMs });
		return true;
	} catch {
		return false;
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

/** Rows in the history database (IndexedDB), read directly. */
function historyRows(page: Page): Promise<number> {
	return page.evaluate(async () => {
		type Req<T> = { result: T; onsuccess: (() => void) | null; onerror: (() => void) | null; error: unknown };
		const wait = <T>(req: Req<T>) =>
			new Promise<T>((ok, ko) => {
				req.onsuccess = () => ok(req.result);
				req.onerror = () => ko(req.error);
			});
		type Db = { objectStoreNames: { contains(n: string): boolean }; transaction(s: string): { objectStore(s: string): { count(): Req<number> } }; close(): void };
		const idb = (globalThis as unknown as { indexedDB: { open(name: string): Req<Db>; databases(): Promise<{ name?: string }[]> } }).indexedDB;
		if (!(await idb.databases()).some((d) => d.name === "magnet-stream-history")) return 0;
		const db = await wait(idb.open("magnet-stream-history"));
		try {
			if (!db.objectStoreNames.contains("history")) return 0;
			return await wait(db.transaction("history").objectStore("history").count());
		} finally {
			db.close();
		}
	});
}

/** With LIBRARY_SCREENSHOTS: the page at both reference viewports, light and dark. */
async function shoot(page: Page, name: string): Promise<void> {
	if (!SHOTS) return;
	for (const viewport of VIEWPORTS) {
		await page.setViewportSize(viewport);
		for (const colorScheme of ["light", "dark"] as const) {
			await page.emulateMedia({ colorScheme });
			await page.waitForTimeout(200);
			await page.screenshot({ path: join(SHOTS, `${name}-${viewport.width}-${colorScheme}.png`), fullPage: true });
		}
	}
	await page.setViewportSize(DEFAULT_VIEWPORT);
	await page.emulateMedia({ colorScheme: "light" });
}

async function waitUntil(test: () => Promise<boolean>, timeoutMs: number, message: string): Promise<void> {
	const by = Date.now() + timeoutMs;
	while (Date.now() < by) {
		if (await test()) return;
		await new Promise((r) => setTimeout(r, 100));
	}
	check(await test(), message);
}

function check(ok: boolean, message: string): void {
	if (!ok) throw new Error(message);
}

main()
	.catch((e) => {
		failed = true;
		console.error(`library e2e: FAIL ${e instanceof Error ? e.message : e}`);
	})
	.finally(() => process.exit(failed ? 1 : 0));
