// Casting from libmedia (docs/player.md › Casting and the libmedia player):
// whatever the page's player was doing when the cast started, and however the
// cast ends, the page's player takes playback back at the kept position,
// playing if it was, and never fails. Reported on a device: a cast that
// failed left the page's player on "This video can't be played here /
// player status is not loaded, please call load method first" (libmedia's
// `play()` called while its own `seek()` ran).
//
//   chromium (system or CHROMIUM_PATH) + a fake peer + /peers stub + wrangler dev + the site's production build (PUBLIC_CAST_TEST_HOOK=1)
//
// The video is tools/e2e/fixtures/clip-vp9.mp4 remuxed to Matroska
// (mkv-from-mp4.ts, 40 s): no native player for it, libmedia plays it. The
// Cast adapter is the fake of cast-fake.ts. Each row starts the cast from one
// state of the page's player and ends it every way, in turn:
//
//   rows:     before the first play (header read, Play not pressed), playing,
//             right after a seek (playing), paused, after the end;
//   endings:  connect timeout, load failed (error), load timeout, receiver
//             lost for good (lost, rejoin failed), Stop casting, load failed
//             (unsupported: no button for this file afterwards, so last; the
//             page is reloaded for the next row).
//
// After each: no error screen, the page's player at the position kept
// (where the cast started, or the receiver's last position), playing exactly
// when the cast was (or the receiver was).

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { makeTorrent, startFakePeer } from "@magnet-stream/fake-peer";
import { freePort, startPeersStub } from "@magnet-stream/harness";
import { fakeCast, installFakeCast } from "./cast-fake.ts";
import { mp4ToMkv } from "./mkv-from-mp4.ts";
import { ROOT, buildSite, findChromium, serveSite, startSiteGateway, waitFor, type SiteGateway } from "./site.ts";

const FIXTURE = new URL("../fixtures/clip-vp9.mp4", import.meta.url);
const DEVICE = "Living Room TV";
const DURATION_MS = 40_000;
/** Short timeouts: the failures come quickly (the error line too). */
const TIMEOUTS = { pickMs: 1_500, connectMs: 3_000, loadMs: 1_500, statusMs: 120_000, rejoinMs: 1_500, disconnectMs: 2_000, errorMs: 800 };
const ENDINGS = ["connect timeout", "load failed", "load timeout", "receiver lost", "stop", "unsupported"] as const;
type Ending = (typeof ENDINGS)[number];
type Row = "before play" | "playing" | "after seek" | "paused" | "ended";
const ROWS: Row[] = ["before play", "playing", "after seek", "paused", "ended"];
/** Where the receiver says it is, in the endings that reach it. */
const RECEIVER_AT = 24_000;
/** How far the page's player may be from where it should resume. */
const SLACK_MS = 2_500;

const chromiumPath = findChromium();
if (!chromiumPath) {
	console.log("skip cast libmedia e2e: no chromium (set CHROMIUM_PATH)");
	process.exit(process.env.REQUIRE_BROWSER_E2E ? 1 : 0);
}

let dev: SiteGateway | undefined;
let site: Server | undefined;
let siteDir: string | undefined;
let failed = false;

async function main(): Promise<void> {
	const content = mp4ToMkv(new Uint8Array(readFileSync(FIXTURE)), 16 * 1024);
	const torrent = makeTorrent({ content, name: "clip.mkv", pieceLength: 256 * 1024 });
	const peer = await startFakePeer({ torrent });
	const stub = await startPeersStub(() => [peer.addr]);
	try {
		const port = await freePort();
		const PAGE = `http://localhost:${port}/`;
		dev = await startSiteGateway(`http://localhost:${port}`);
		mkdirSync(join(ROOT, "tools/e2e/results"), { recursive: true });
		siteDir = mkdtempSync(join(ROOT, "tools/e2e/results", "site-"));
		buildSite(stub.url, dev, siteDir, { PUBLIC_CAST_TEST_HOOK: "1" });
		site = await serveSite(siteDir, port);
		await waitFor(PAGE, 30_000);

		const browser = await chromium.launch({ executablePath: chromiumPath, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
		const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
		await context.addInitScript(installFakeCast, TIMEOUTS);
		// The reloads between rows reopen the saved video at once.
		await context.addInitScript(() => globalThis.localStorage.setItem("mw-save-pieces", "on"));
		const page = await context.newPage();
		const logs: string[] = [];
		const t0 = Date.now();
		page.on("console", (m) => logs.push(`${((Date.now() - t0) / 1000).toFixed(1)} ${m.type()}: ${m.text()}`));
		page.on("pageerror", (e) => logs.push(`pageerror: ${e.message}`));

		const region = page.locator('[aria-label="Video player"]');
		const castButton = region.getByRole("button", { name: "Cast to a device" });
		const castMenu = region.getByRole("button", { name: /: cast menu$/ });
		const bigPlay = page.locator('button.size-16[aria-label="Play"]');
		const playAgain = page.locator('button.size-16[aria-label="Play again"]');
		const errorScreen = page.getByText("This video can't be played here");
		const fake = fakeCast(page);
		const castState = async () => (await region.getAttribute("data-cast")) ?? "";
		const localMs = async () => Number((await region.getAttribute("data-current-ms")) ?? -1);
		const waitState = (name: string, ms = 10_000) => waitUntil(async () => (await castState()) === name, ms, async () => `the cast machine never reached ${name} (at ${await castState()})`);
		/** The page's player plays: its clock moves on. */
		const localPlays = async () => {
			const a = await localMs();
			return eventually(async () => (await localMs()) > a + 500, 10_000);
		};
		/** The page's player stays where it is. */
		const localStill = async () => {
			await page.waitForTimeout(400);
			const a = await localMs();
			await page.waitForTimeout(1_200);
			return (await localMs()) === a;
		};
		const errorText = async () => (await errorScreen.count()) > 0 ? ((await region.innerText()).replace(/\s+/g, " ").slice(0, 200)) : null;
		const playerError = async (where: string) => {
			const text = await errorText();
			check(text === null, `${where}: the page's player failed: ${text}`);
			return text !== null;
		};
		/** A control of the bar (shown first: they hide while playing). */
		const control = async (label: string) => {
			await region.hover();
			await region.locator(`button.control[aria-label="${label}"]`).click({ timeout: 5_000 });
		};

		/** Open the video (or reopen it: a reload) and wait until libmedia read its header and every byte is in. */
		const open = async (first: boolean) => {
			if (first) {
				await page.goto(PAGE, { waitUntil: "domcontentloaded" });
				const box = page.locator('textarea[aria-label="Magnet link"]');
				await box.waitFor({ timeout: 30_000 });
				await box.click();
				await page.keyboard.insertText(torrent.magnet);
				await page.locator('button[aria-label="Search"]').click();
			} else {
				await page.reload({ waitUntil: "domcontentloaded" });
			}
			await page.locator('[aria-label="Video player"][data-player="libmedia"]').waitFor({ state: "attached", timeout: 60_000 });
			await waitUntil(
				async () => Number(await page.locator('[role="slider"][aria-label="Seek"]').getAttribute("aria-valuemax", { timeout: 500 }).catch(() => 0)) > 0,
				60_000,
				"libmedia never read the header",
			);
			await page.getByText("· complete", { exact: false }).waitFor({ timeout: 120_000 });
			await waitUntil(async () => (await fake.calls("setCastable")).some((c) => c.value === true), 30_000, "the adapter never heard the file can be cast");
			await fake.emit({ type: "devices", available: true });
			await region.hover();
			await castButton.waitFor({ timeout: 10_000 });
		};

		/** The page's player in the row's state; what a cast from there starts with. */
		const enter = async (row: Row): Promise<{ at: number; playing: boolean }> => {
			switch (row) {
				case "before play":
					check((await bigPlay.count()) === 1, "before play: no Play button");
					return { at: await localMs(), playing: false };
				case "playing":
				case "after seek":
				case "paused": {
					if ((await bigPlay.count()) > 0) await bigPlay.click();
					else if (!(await eventually(async () => (await region.locator('button.control[aria-label="Pause"]').count()) > 0, 500))) await control("Play");
					await waitUntil(async () => (await localPlays()) === true, 30_000, `${row}: the page's player never played`);
					if (row === "after seek") {
						// 10 s back (or to 0), then cast at once: libmedia may still be seeking.
						await waitUntil(async () => (await localMs()) >= 3_000, 30_000, "after seek: the page's player never reached 3 s");
						await page.keyboard.press("ArrowLeft");
						return { at: await localMs(), playing: true };
					}
					if (row === "paused") {
						await control("Pause");
						check(await localStill(), "paused: the page's player still plays");
						return { at: await localMs(), playing: false };
					}
					return { at: await localMs(), playing: true };
				}
				case "ended": {
					if ((await playAgain.count()) === 0) {
						if ((await bigPlay.count()) > 0) await bigPlay.click();
						else if ((await region.locator('button.control[aria-label="Pause"]').count()) === 0) await control("Play");
						await waitUntil(async () => (await localMs()) > 0 && (await localPlays()), 30_000, "ended: the page's player never played");
						// To 0:37 (the seek bar, as a click on it), then it plays to the end.
						const bar = await page.locator('[role="slider"][aria-label="Seek"]').boundingBox();
						if (bar) await page.mouse.click(bar.x + bar.width * (37 / 40), bar.y + bar.height / 2);
						await playAgain.waitFor({ timeout: 20_000 });
					}
					// From the end a cast starts at 0, paused.
					return { at: 0, playing: false };
				}
			}
		};

		/** Cast, end the cast with `ending`; where the page's player should resume, and whether it should play. */
		const castAndEnd = async (ending: Ending, start: { at: number; playing: boolean }): Promise<{ at: number; playing: boolean }> => {
			await region.hover();
			await castButton.click({ timeout: 10_000 });
			await waitState("connecting");
			if (ending === "connect timeout") {
				await waitState("error");
				return start;
			}
			await fake.session("sessionStarting", { device: DEVICE });
			await fake.session("sessionStarted", { device: DEVICE });
			await waitState("loading");
			if (ending === "load failed" || ending === "unsupported") {
				await fake.session("loadFailed", { reason: ending === "unsupported" ? "unsupported" : "error" });
				await waitState("error");
				return start;
			}
			if (ending === "load timeout") {
				await waitState("error");
				return start;
			}
			// The receiver plays (or holds paused) at its own position.
			const load = (await fake.calls("load")).at(-1) as { seq?: number; rate?: number } | undefined;
			const state = start.playing ? "playing" : "paused";
			await fake.session("mediaStatus", { state, at: RECEIVER_AT, duration: DURATION_MS, rate: load?.rate ?? 1, ack: load?.seq ?? 0 });
			await waitState(state);
			if (ending === "receiver lost") {
				await fake.emit({ type: "receiverGone", cast: (await fake.view()).cast });
				await waitState("reconnecting");
				await fake.session("sessionFailed", { reason: "error" });
				await waitState("error");
			} else {
				await castMenu.click();
				await page.getByRole("menuitem", { name: "Stop casting" }).click();
			}
			return { at: RECEIVER_AT, playing: start.playing };
		};

		const results: string[] = [];
		let first = true;
		for (const row of ROWS) {
			await open(first);
			first = false;
			const failures: string[] = [];
			for (const ending of ENDINGS) {
				const where = `${row}, ${ending}`;
				const start = await enter(row);
				const expected = await castAndEnd(ending, start);
				// The page's player has playback back.
				await waitUntil(async () => ["error", "available", "disconnecting"].includes(await castState()), 10_000, `${where}: the cast never ended (${await castState()})`);
				await page.waitForTimeout(1_500);
				if (await playerError(where)) {
					failures.push(ending);
					// Reopen: the rest of the row starts from a working player.
					await open(false);
					continue;
				}
				const at = await localMs();
				if (expected.playing) {
					check(await localPlays(), `${where}: the page's player isn't playing (at ${await localMs()} ms)`);
					// It played from the kept position (and kept going).
					check(at >= expected.at - SLACK_MS && at <= expected.at + SLACK_MS + 3_000, `${where}: the page's player resumed at ${at} ms, expected ${expected.at} ms`);
				} else {
					check(await localStill(), `${where}: the page's player plays, though the cast was paused`);
					check(Math.abs(at - expected.at) <= SLACK_MS, `${where}: the page's player waits at ${at} ms, expected ${expected.at} ms`);
					if (row === "before play") check((await bigPlay.count()) === 1, `${where}: the Play button is gone (the first play started?)`);
				}
				check((await playerError(`${where}, a moment later`)) === false, `${where}: failed later`);
				if (ending !== "unsupported") await waitState("available", 10_000);
			}
			// The page's player still plays when asked (the first play, from before play).
			if (!failures.length) {
				if (row === "before play") {
					const at = await localMs();
					await bigPlay.click();
					check(await localPlays(), "before play: the first play after the casts didn't play");
					const now = await localMs();
					check(now >= at - SLACK_MS, `before play: the first play started at ${now} ms, not at ${at} ms`);
				}
				await playerError(`${row}, at the end of the row`);
			}
			results.push(`${row}: ${failures.length ? `FAILED after ${failures.join(", ")}` : "ok"}`);
		}

		await browser.close();
		if (failed) console.log("LOGS\n" + logs.slice(-60).join("\n"));
		console.log(`cast from libmedia: ${ROWS.length} rows × ${ENDINGS.length} endings (${ENDINGS.join(", ")}): ${results.join("; ")}`);
	} finally {
		await peer.close();
		await stub.close();
		site?.close();
		if (siteDir) rmSync(siteDir, { recursive: true, force: true });
		await dev?.stop();
	}
}

/** Whether `test` holds within `timeoutMs` (polled). */
async function eventually(test: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
	const until = Date.now() + timeoutMs;
	while (Date.now() < until) {
		if (await test()) return true;
		await new Promise((r) => setTimeout(r, 150));
	}
	return test();
}

async function waitUntil(test: () => Promise<boolean>, timeoutMs: number, what: string | (() => Promise<string>)): Promise<void> {
	const until = Date.now() + timeoutMs;
	while (Date.now() < until) {
		if (await test()) return;
		await new Promise((r) => setTimeout(r, 150));
	}
	throw new Error(typeof what === "string" ? what : await what().catch(() => "timed out"));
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
