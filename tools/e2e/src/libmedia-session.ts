// libmedia playback (M3-06): an MKV recovered through the tunnel plays in
// libmedia (no native player for Matroska), from the file's bytes only:
// playback starts once its index is read and ~10 s are verified, a seek
// ahead to data not recovered yet holds playback until 5 s are verified
// there (the peer is paced, a slow one), and the picker's window in bytes
// follows the bitrate read from the container; reopened, a seek before the
// first play starts playback there, never from the start of the file
// (the path a remembered position takes; "Save partial video chunks" is on,
// so the reopened video has its pieces, as a saved one does). The page requests nothing
// outside the site (libmedia's wasm decoders included), the gateway and
// the discovery service.
//
//   chromium (system or CHROMIUM_PATH) + a paced fake peer + /peers stub + wrangler dev + the site's production build
//
// The video is tools/e2e/fixtures/clip-vp9.mp4 remuxed to Matroska with
// 16 KiB of Void before each frame (mkv-from-mp4.ts): 40 s in about 16 MiB,
// cues at the end, and an SRT track compressed with zlib as mkvmerge writes
// it (libmedia stopped on it: "analyze stream failed, ret: -2"; the site
// patches its demuxer, apps/web/scripts/matroska-zlib.mjs).

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { makeTorrent, startFakePeer } from "@magnet-stream/fake-peer";
import { freePort, startPeersStub } from "@magnet-stream/harness";
import { mp4ToMkv } from "./mkv-from-mp4.ts";
import { ROOT, buildSite, findChromium, serveSite, startSiteGateway, waitFor, type SiteGateway } from "./site.ts";

const FIXTURE = new URL("../fixtures/clip-vp9.mp4", import.meta.url);
const DURATION_S = 40;
/** ArrowRight skips 10 s: three times, from the first seconds. */
const SKIPS = 3;

const chromiumPath = findChromium();
if (!chromiumPath) {
	console.log("skip libmedia e2e: no chromium (set CHROMIUM_PATH)");
	process.exit(process.env.REQUIRE_BROWSER_E2E ? 1 : 0);
}

let dev: SiteGateway | undefined;
let site: Server | undefined;
let siteDir: string | undefined;
let failed = false;

async function main(): Promise<void> {
	const content = mp4ToMkv(new Uint8Array(readFileSync(FIXTURE)), 16 * 1024, { subtitles: "zlib" });
	const torrent = makeTorrent({ content, name: "clip.mkv", pieceLength: 256 * 1024 });
	// One 16 KiB block every 20 ms (~800 kB/s, about twice the video's
	// bitrate): a seek soon after the start lands on data not recovered yet.
	const peer = await startFakePeer({ torrent, blockGapMs: 20 });
	// The speed checks at the end swap in a slower peer for their own recovery.
	let peers = [peer.addr];
	const stub = await startPeersStub(() => peers);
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
		const context = await browser.newContext();
		const page = await context.newPage();
		const allowed = new Set([new URL(PAGE).origin, new URL(dev.url).origin, new URL(stub.url).origin]);
		const foreign: string[] = [];
		const wasm: string[] = [];
		context.on("request", (req) => {
			const url = new URL(req.url());
			if (url.pathname.endsWith(".wasm")) wasm.push(url.pathname);
			if (url.protocol !== "data:" && url.protocol !== "blob:" && !allowed.has(url.origin)) foreign.push(url.origin);
		});
		const logs: string[] = [];
		const t0 = Date.now();
		page.on("console", (m) => logs.push(`${((Date.now() - t0) / 1000).toFixed(1)} ${m.type()}: ${m.text()}`));
		page.on("pageerror", (e) => logs.push(`pageerror: ${e.message}`));

		if (process.env.E2E_DEBUG) await page.addInitScript(() => globalThis.localStorage.setItem("mw-debug", "1"));
		// The reload below reopens a saved video (OQ-13 revised: kept only with the option on).
		await page.addInitScript(() => globalThis.localStorage.setItem("mw-save-pieces", "on"));
		await page.goto(PAGE, { waitUntil: "domcontentloaded" });
		const box = page.locator('textarea[aria-label="Magnet link"]');
		await box.waitFor({ timeout: 30_000 });
		await box.click();
		await page.keyboard.insertText(torrent.magnet);
		await page.locator('button[aria-label="Search"]').click();
		const openedAt = Date.now();

		// libmedia, chosen for Matroska; play as soon as the button is there.
		const region = page.locator('[aria-label="Video player"]');
		await page.locator('[aria-label="Video player"][data-player="libmedia"]').waitFor({ state: "attached", timeout: 60_000 });
		await page.locator('button.size-16[aria-label="Play"]').click({ timeout: 60_000 });
		try {
			await waitUntil(async () => (await position(page)) >= 1, 90_000, "libmedia never played");
		} catch (e) {
			console.log("LOGS", logs.slice(-40).join("\n"));
			console.log("PAGE:\n", (await page.locator("body").innerText()).slice(0, 1500));
			throw e;
		}
		const startMs = Date.now() - openedAt;
		const startHold = ((await region.getAttribute("data-buffered")) ?? "").split(" ")[0];
		check(startHold === "start:end" || (startHold.startsWith("start:") && Number(startHold.slice(6)) >= 9.9), `start hold: ${startHold}`);
		check(!(await page.locator('[aria-label="Video player"] video[src^="/stream/"]').count()), "Matroska went to the native player");
		// The subtitle track is compressed with zlib (as mkvmerge writes them): listed, and shown without stopping playback.
		// (FlagDefault unset means default: they start on.)
		await region.hover();
		await page.locator('button[aria-label^="Subtitles ("]').click({ timeout: 10_000 });
		await page.getByRole("menuitemradio", { name: "English" }).click({ timeout: 10_000 });
		await page.keyboard.press("Escape");
		const subtitledFrom = await position(page);
		await waitUntil(async () => (await position(page)) >= subtitledFrom + 2, 30_000, "playback stopped once the zlib subtitles were shown");
		check((await page.locator('button[aria-label="Subtitles (on)"]').count()) === 1, "the zlib subtitles aren't on");

		// The seek bar's time comes from libmedia: seek ahead past what's recovered.
		const before = await percent(page);
		const from = await position(page);
		for (let i = 0; i < SKIPS; i++) await page.keyboard.press("ArrowRight");
		const target = Math.min(DURATION_S - 4, from + SKIPS * 10);
		const seekedAt = Date.now();
		await waitUntil(async () => (await position(page)) >= target + 2, 90_000, `playback didn't resume past ${target + 2} s after the seek`);
		const resumeMs = Date.now() - seekedAt;
		check(before < (100 * target) / DURATION_S - 10, `the seek target was probably recovered already (${before}% at the seek, target ${target} s)`);
		const resumes = ((await region.getAttribute("data-buffered")) ?? "").split(" ").filter((h) => h.startsWith("resume:"));
		check(resumes.length >= 1 && resumes.every((h) => h === "resume:end" || Number(h.slice(7)) >= 4.9), `resume holds: ${resumes.join(" ") || "none"}`);
		const error = await page.getByText("This video can't be played here").count();
		check(error === 0, "the player failed");

		// The picker's window: 30 s at the bitrate libmedia read (size over duration).
		const bitrate = Math.round(torrent.totalLength / DURATION_S);
		const windowLine = page.getByTestId("playback-window");
		await waitUntil(async () => Number(await windowLine.getAttribute("data-bitrate")) > 0, 10_000, "the bitrate never reached the recovery");
		const windowBytes = Number(await windowLine.getAttribute("data-window-bytes"));
		check(Math.abs(windowBytes - 30 * bitrate) <= 30 * bitrate * 0.02, `window ${windowBytes} B, expected about ${30 * bitrate} B`);

		// Playback speed (UX-04): Shift+> past 3× stays at 3×, kept for the browser session.
		for (let i = 0; i < 9; i++) await page.keyboard.press("Shift+Period");
		check((await region.getAttribute("data-rate")) === "3", `libmedia's rate after Shift+> nine times: ${await region.getAttribute("data-rate")}`);
		// The whole file in (and saved) first: the reopened video then plays at 3× without waiting for data.
		const downloadControl = page.locator('[aria-label="Video player"] [aria-label="Download clip.mkv"]').first();
		await waitUntil(async () => (await downloadControl.getAttribute("aria-disabled")) === null, 120_000, "the MKV was never complete");

		// Reopened, a seek before the first play picks where it starts (as a
		// remembered position does) and starts it: libmedia goes there before
		// decoding anything, so the clock never shows the start of the file.
		await page.reload({ waitUntil: "domcontentloaded" });
		await page.locator('[aria-label="Video player"][data-player="libmedia"]').waitFor({ state: "attached", timeout: 60_000 });
		await waitUntil(
			async () => Number(await page.locator('[role="slider"][aria-label="Seek"]').getAttribute("aria-valuemax", { timeout: 500 }).catch(() => 0)) > 0,
			60_000,
			"the reopened video never read its header",
		);
		await page.keyboard.press("ArrowRight");
		await page.keyboard.press("ArrowRight");
		const preSeekAt = Date.now();
		const seen: number[] = [];
		await waitUntil(
			async () => {
				seen.push(await position(page));
				return seen.at(-1)! >= 22;
			},
			60_000,
			"a seek before the first play didn't start playback there",
		);
		check(
			seen.every((s) => s >= 18),
			`a seek before the first play went through the start of the file: ${[...new Set(seen)].join(" ")}`,
		);
		const preSeekMs = Date.now() - preSeekAt;
		// The reopened video kept 3× (sessionStorage) and libmedia plays at it, past
		// its own 2× clamp (player.ts unclampRate): its clock runs about 3 s a second, after a seek too.
		check((await region.getAttribute("data-rate")) === "3", `the reopened video's rate: ${await region.getAttribute("data-rate")}`);
		// Measured over 5 s each, from seeks back (20+ s from 22 s at 3× would run past the end).
		const clock: number[] = [];
		for (const skips of [2, 1]) {
			const beforeBack = await position(page);
			for (let i = 0; i < skips; i++) await page.keyboard.press("ArrowLeft");
			await waitUntil(async () => (await position(page)) < beforeBack - 5, 10_000, "the seek back didn't happen");
			await new Promise((r) => setTimeout(r, 500));
			clock.push(await clockRate(page));
		}
		check(clock.every((c) => c >= 2.7 && c <= 3.3), `libmedia's clock at 3×: ${clock.map((c) => c.toFixed(2)).join(", ")} s per second`);

		if (failed || process.env.E2E_DEBUG) {
			console.log("SLIDER max", await page.locator('[role="slider"][aria-label="Seek"]').getAttribute("aria-valuemax"));
			console.log("LOGS", logs.slice(-40).join("\n"));
		}
		// The rate in a fresh recovery (its own browsing session) from a slower
		// peer (about 50 s for the file): the picker's window grows with it.
		const slow = await startFakePeer({ torrent, blockGapMs: 50 });
		peers = [slow.addr];
		let speed: string;
		try {
			speed = await speedChecks(browser, PAGE, torrent.magnet, Math.round(torrent.totalLength / DURATION_S));
		} finally {
			await slow.close();
		}
		await browser.close();
		check(foreign.length === 0, `requests outside the site and its services: ${[...new Set(foreign)].join(" ")}`);
		console.log(
			`libmedia: MKV playing ${startMs} ms after the paste (${startHold}), seek from ${from} s to ${target} s at ${before.toFixed(1)}% recovered resumed in ${resumeMs} ms (${resumes.join(" ")}), reopened and sought to 20 s before playing: at 22 s in ${preSeekMs} ms, window ${windowBytes} B, clock at 3× ${clock.map((c) => c.toFixed(2)).join(" / ")} s/s, ${speed}, wasm from the site: ${[...new Set(wasm)].join(" ") || "none"}`,
		);
	} finally {
		await peer.close();
		await stub.close();
		site?.close();
		if (siteDir) rmSync(siteDir, { recursive: true, force: true });
		await dev?.stop();
	}
}

/** Milliseconds of video per millisecond, over 5 s (the player's clock, read every 250 ms). */
async function clockRate(page: Page): Promise<number> {
	const region = page.locator('[aria-label="Video player"]');
	const from = Number(await region.getAttribute("data-current-ms"));
	const at = Date.now();
	await new Promise((r) => setTimeout(r, 5_000));
	return (Number(await region.getAttribute("data-current-ms")) - from) / (Date.now() - at);
}

/**
 * Playback speed (UX-04) in a new browsing session, a fresh recovery (the
 * picker reports its window while it runs): before the first play, ⚙ ›
 * Speed › preset 1.5, then Shift+> six times → 3×. libmedia's
 * `getPlaybackRate` (the player's `data-rate`) follows, and the picker's
 * window (30 s at the bitrate) grows with the rate; playback starts at it.
 */
async function speedChecks(browser: Browser, pageUrl: string, magnet: string, bitrate: number): Promise<string> {
	const context = await browser.newContext();
	const page = await context.newPage();
	try {
		await page.goto(pageUrl, { waitUntil: "domcontentloaded" });
		const box = page.locator('textarea[aria-label="Magnet link"]');
		await box.waitFor({ timeout: 30_000 });
		await box.click();
		await page.keyboard.insertText(magnet);
		await page.locator('button[aria-label="Search"]').click();
		const region = page.locator('[aria-label="Video player"]');
		await page.locator('[aria-label="Video player"][data-player="libmedia"]').waitFor({ state: "attached", timeout: 60_000 });
		const windowLine = page.getByTestId("playback-window");
		const windows: string[] = [];
		/** The picker's window and the bitrate it was given follow the rate (within 2 %). */
		const windowAt = async (rate: number, timeoutMs = 15_000) => {
			let last = "";
			const ok = await waitUntil(
				async () => {
					const bytes = Number(await windowLine.getAttribute("data-window-bytes"));
					const rateBytes = Number(await windowLine.getAttribute("data-bitrate"));
					last = `window ${bytes} B, bitrate ${rateBytes} B/s`;
					return Math.abs(bytes - 30 * bitrate * rate) <= 30 * bitrate * rate * 0.02 && Math.abs(rateBytes - bitrate * rate) <= bitrate * rate * 0.02;
				},
				timeoutMs,
				"",
			).then(
				() => true,
				() => false,
			);
			check(ok, `libmedia speed ${rate}×: ${last}, expected the window ${30 * bitrate * rate} B at ${bitrate * rate} B/s`);
			windows.push(`${rate}×: ${last}`);
		};
		const rate = async () => region.getAttribute("data-rate");

		await windowAt(1, 40_000);
		check((await rate()) === "1", `libmedia speed: ${await rate()} at first`);
		await region.hover();
		await page.getByRole("button", { name: "Settings" }).click();
		await page.getByRole("menuitem", { name: /^Speed/ }).click();
		await page.getByRole("radio", { name: "1.5", exact: true }).click();
		check((await rate()) === "1.5", `libmedia speed after the preset 1.5: ${await rate()}`);
		await page.keyboard.press("Escape");
		await page.getByTestId("playback-speed").waitFor({ state: "detached", timeout: 5_000 });
		await windowAt(1.5);
		for (let i = 0; i < 6; i++) await page.keyboard.press("Shift+Period");
		check((await rate()) === "3", `libmedia speed after Shift+> six times: ${await rate()}`);
		await windowAt(3);
		await page.locator('button.size-16[aria-label="Play"]').click();
		await waitUntil(async () => (await position(page)) >= 1, 90_000, "libmedia speed: never played");
		check((await rate()) === "3", `libmedia speed once playing: ${await rate()}`);
		return `speed windows ${windows.join(", ")}`;
	} finally {
		await context.close();
	}
}

/** Seconds played, from the seek bar. */
async function position(page: Page): Promise<number> {
	const value = await page
		.locator('[role="slider"][aria-label="Seek"]')
		.getAttribute("aria-valuenow", { timeout: 500 })
		.catch(() => null);
	return Number(value ?? 0);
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
