// Cast UI (U4-05, docs/design.md §6.3, docs/player.md › Casting › The UI):
// the player's Cast button, status line and "Playing on <device>" frame,
// driven through every state of the Cast machine by a fake adapter that the
// test installs in the page. The site is built with PUBLIC_CAST_TEST_HOOK=1,
// so it takes its adapter from `window.__mwCastTestAdapter` instead of the
// Cast SDK (cast/test-hook.ts; a build without the variable has no hook:
// check-dist). Nothing reaches a Cast device or Google.
//
//   chromium (system or CHROMIUM_PATH) + a paced fake peer + /peers stub + wrangler dev + the site's production build
//
// The castable video is tools/e2e/fixtures/clip-vp9.mp4 remuxed to WebM
// (VP9, mkv-from-mp4.ts) with 16 KiB of Void per frame: about 16 MiB for 40 s,
// recovered in about 40 s, so the recovery still runs while casting. Steps:
//   1. no device: no button; devices that come late and flap (true, false,
//      true, false, true, as Chrome's discovery does on the Chromecast HD):
//      the button, without a reload (the adapter made only now the file is
//      known to be castable, `setCastable(true)`);
//   2. success: connecting (pulsing icon, "Connecting to <device>…"), loading,
//      playing ("Playing on <device>" over a dark frame); the local player
//      stays paused while the controls (play/pause, seek, back / forward
//      10 s, speed, a click on the picture) go to the adapter and the recovery goes on; the TV's own
//      remote (a pause and a seek made on the receiver, its statuses with the
//      current ack) moves the page's play button and time; the load names
//      no audio track for a file without a track menu; "Stop
//      casting": local playback resumes at the receiver's position, focus on
//      the play control; while casting, mute and the volume slider stay, in
//      place and the same size, aria-disabled with the tooltip "Volume is
//      set on the TV" (a click, `m` and the slider's keys do nothing) at
//      1280 px; at 375 px neither is in the bar (device volume);
//   3. connect timeout, 4. load failure: one status line for 5 s, playing
//      here from where the cast started; with the browser refusing sound
//      (the test hook), "Turn on sound" alone sits at the line's place, and
//      under the line (1280 px; 375 px with a 64-character device name)
//      with no overlap, both centred;
//   5. receiver lost then rejoined (reloaded at its position), then lost for
//      good: local playback resumes at the receiver's last position;
//      then "Cancel" in the connecting menu, the device picker closed, the
//      session ended elsewhere (a plain line, no alert), and a 64-character
//      device name (the line and the frame stay above the controls at
//      375×667). Positions resumed at are recovered first (the file is
//      complete before the first Stop), so no step waits on the peer's pace;
//   6. no device any more: no button; the receiver refuses the format: no
//      button for this file;
//   7. every file is tried: an MP4 with VP9 (not in the tested list) gets the
//      button and a new adapter; the receiver answers `loadFailed
//      unsupported`: playing here from where the cast started, a line, and
//      no button for that file;
//   8. the Diagnostics menu counts the casts, failures, fallbacks and
//      rejoins, and nothing anywhere names the device.
//
// CAST_SCREENSHOTS=<dir>: also save the page in each cast state at 1920×1080
// and 375×667.

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";
import { makeTorrent, startFakePeer } from "@magnet-stream/fake-peer";
import { freePort, startPeersStub } from "@magnet-stream/harness";
import { fakeCast, installFakeCast, type Call } from "./cast-fake.ts";
import { mp4ToMkv } from "./mkv-from-mp4.ts";
import { spreadSamples } from "./mp4-spread.ts";
import { ROOT, buildSite, findChromium, serveSite, startSiteGateway, waitFor, type SiteGateway } from "./site.ts";

const FIXTURE = new URL("../fixtures/clip-vp9.mp4", import.meta.url);
const DEVICE = "Living Room TV";
/** The longest name a label keeps (64 code points). */
const LONG_DEVICE = "Living Room TV on the second floor next to the big window, SonyX";
const SHOTS = process.env.CAST_SCREENSHOTS;
const VIEWPORTS = [
	{ width: 1920, height: 1080 },
	{ width: 375, height: 667 },
];
const DEFAULT_VIEWPORT = { width: 1280, height: 720 };
/** The machine's timeouts in this test (the error line keeps its 5 s). */
const TIMEOUTS = { pickMs: 8_000, connectMs: 8_000, loadMs: 8_000, statusMs: 120_000, rejoinMs: 8_000, disconnectMs: 5_000, errorMs: 5_000 };

const chromiumPath = findChromium();
if (!chromiumPath) {
	console.log("skip cast e2e: no chromium (set CHROMIUM_PATH)");
	process.exit(process.env.REQUIRE_BROWSER_E2E ? 1 : 0);
}

let dev: SiteGateway | undefined;
let site: Server | undefined;
let siteDir: string | undefined;
let failed = false;

async function main(): Promise<void> {
	const webm = mp4ToMkv(new Uint8Array(readFileSync(FIXTURE)), 16 * 1024, { docType: "webm" });
	const torrent = makeTorrent({ content: webm, name: "clip.webm", pieceLength: 256 * 1024 });
	const mp4 = makeTorrent({ content: spreadSamples(new Uint8Array(readFileSync(FIXTURE)), 1024), name: "clip.mp4", pieceLength: 256 * 1024 });
	// One 16 KiB block every 40 ms: about 40 s for the WebM, so the recovery runs during the first casts.
	const peer = await startFakePeer({ torrent, blockGapMs: 40 });
	const mp4Peer = await startFakePeer({ torrent: mp4 });
	const stub = await startPeersStub(({ ih }) => [ih.toLowerCase() === mp4.infoHashHex ? mp4Peer.addr : peer.addr]);
	try {
		const port = await freePort();
		const PAGE = `http://localhost:${port}/`;
		dev = await startSiteGateway(`http://localhost:${port}`);
		mkdirSync(join(ROOT, "tools/e2e/results"), { recursive: true });
		siteDir = mkdtempSync(join(ROOT, "tools/e2e/results", "site-"));
		buildSite(stub.url, dev, siteDir, { PUBLIC_CAST_TEST_HOOK: "1" });
		site = await serveSite(siteDir, port);
		await waitFor(PAGE, 30_000);
		if (SHOTS) mkdirSync(SHOTS, { recursive: true });

		const browser = await chromium.launch({ executablePath: chromiumPath, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
		const context = await browser.newContext({ viewport: DEFAULT_VIEWPORT });
		await context.addInitScript(installFakeCast, TIMEOUTS);
		const page = await context.newPage();
		const allowed = new Set([new URL(PAGE).origin, new URL(dev.url).origin, new URL(stub.url).origin]);
		const foreign: string[] = [];
		context.on("request", (req) => {
			const url = new URL(req.url());
			if (url.protocol !== "data:" && url.protocol !== "blob:" && !allowed.has(url.origin)) foreign.push(url.origin);
		});
		const logs: string[] = [];
		page.on("console", (m) => logs.push(`${m.type()}: ${m.text()}`));
		page.on("pageerror", (e) => logs.push(`pageerror: ${e.message}`));

		const region = page.locator('[aria-label="Video player"]');
		const control = page.getByTestId("cast-control");
		const castButton = region.getByRole("button", { name: "Cast to a device" });
		const castMenu = region.getByRole("button", { name: /: cast menu$/ });
		const line = page.getByTestId("cast-line");
		const castFrame = page.getByTestId("cast-frame");
		const fake = fakeCast(page);
		const castState = async () => (await region.getAttribute("data-cast")) ?? "";
		const localMs = async () => Number((await region.getAttribute("data-current-ms")) ?? -1);
		const waitState = (name: string, ms = 10_000) => waitUntil(async () => (await castState()) === name, ms, async () => `the cast machine never reached ${name} (at ${await castState()})`);
		/** The page's player plays: its clock moves on (it may first wait for data: up to 30 s). */
		const localPlays = async () => {
			const a = await localMs();
			return eventually(async () => (await localMs()) > a + 500, 30_000);
		};
		const activeElement = () => page.evaluate(() => ((globalThis as unknown as { document: { activeElement: { outerHTML: string } | null } }).document.activeElement?.outerHTML ?? "none").slice(0, 160));
		/**
		 * Focus didn't fall to the page when the cast button went: it is on a button of the player (the
		 * play control, or where it was before the cast menu opened, e.g. the picture after a click on it).
		 */
		const focusOnPlay = () =>
			eventually(
				() =>
					page.evaluate(() => {
						type El = { tagName: string; closest(s: string): unknown };
						const active = (globalThis as unknown as { document: { activeElement: El | null } }).document.activeElement;
						return !!active && active.tagName === "BUTTON" && !!active.closest('[aria-label="Video player"]');
					}),
				3_000,
			);
		/** At 375×667 the cast frame's text stays above the seek bar, inside the frame; the status line too. */
		const clearOfControls = async (where: string) => {
			await page.setViewportSize({ width: 375, height: 667 });
			await page.waitForTimeout(300);
			const frameBox = await region.boundingBox();
			const seek = await region.getByRole("slider", { name: "Seek" }).boundingBox();
			for (const [name, el] of [["title", page.getByTestId("cast-title")], ["detail", page.getByTestId("cast-detail")], ["line", line]] as const) {
				if ((await el.count()) === 0) continue;
				const b = await el.boundingBox();
				const inside = !!b && !!frameBox && b.x >= frameBox.x - 0.5 && b.x + b.width <= frameBox.x + frameBox.width + 0.5 && b.y >= frameBox.y - 0.5;
				check(inside && !!seek && b!.y + b!.height <= seek.y, `${where} at 375x667: the ${name} ${JSON.stringify(b)} overlaps the controls (seek bar ${JSON.stringify(seek)}) or leaves the frame ${JSON.stringify(frameBox)}`);
			}
			await page.setViewportSize(DEFAULT_VIEWPORT);
			await page.waitForTimeout(300);
		};
		/** The browser "refused sound" (the test build's hook): the player's "Turn on sound" shows while it plays here. */
		const soundPill = (on: boolean) => page.evaluate((v) => ((globalThis as unknown as { __mwCastTestSoundPill?: boolean }).__mwCastTestSoundPill = v), on);
		const sound = region.getByRole("button", { name: "Turn on sound" });
		/** The frame's top slot (design §6.3): "Turn on sound" alone sits where the line would; with a line, one under the other, centred, no overlap. */
		const topSlot = async (where: string, withLine: boolean, shot?: string) => {
			await sound.waitFor({ timeout: 4_000 });
			const frameBox = await region.boundingBox();
			const soundBox = await sound.boundingBox();
			const lineBox = withLine ? await line.boundingBox() : null;
			const vp = page.viewportSize();
			check(!!frameBox && !!soundBox && (!withLine || !!lineBox), `${where}: a pill is missing (frame ${JSON.stringify(frameBox)}, sound ${JSON.stringify(soundBox)}, line ${JSON.stringify(lineBox)})`);
			if (!frameBox || !soundBox) return;
			const centred = (b: { x: number; width: number }) => Math.abs(b.x + b.width / 2 - (frameBox.x + frameBox.width / 2)) <= 2;
			const inside = (b: { x: number; width: number; y: number }) => b.x >= frameBox.x - 0.5 && b.x + b.width <= frameBox.x + frameBox.width + 0.5 && b.y >= frameBox.y - 0.5;
			check(centred(soundBox) && inside(soundBox), `${where}: "Turn on sound" ${JSON.stringify(soundBox)} isn't centred inside the frame ${JSON.stringify(frameBox)}`);
			if (!withLine) {
				check(Math.abs(soundBox.y - frameBox.y - 12) <= 2, `${where}: "Turn on sound" alone sits ${soundBox.y - frameBox.y}px from the top, the line's place is 12px`);
			} else if (lineBox) {
				check(centred(lineBox) && inside(lineBox), `${where}: the line ${JSON.stringify(lineBox)} isn't centred inside the frame ${JSON.stringify(frameBox)}`);
				const apart = lineBox.x + lineBox.width <= soundBox.x || soundBox.x + soundBox.width <= lineBox.x || lineBox.y + lineBox.height <= soundBox.y || soundBox.y + soundBox.height <= lineBox.y;
				check(apart, `${where} (${vp?.width}x${vp?.height}): the line ${JSON.stringify(lineBox)} and "Turn on sound" ${JSON.stringify(soundBox)} overlap`);
				check(lineBox.y < soundBox.y, `${where}: the cast line isn't first (line y ${lineBox.y}, sound y ${soundBox.y})`);
			}
			if (SHOTS && shot) await page.screenshot({ path: join(SHOTS, `${shot}-${vp?.width}.png`) });
		};
		/** The page's player stays where it is (after its last clock report, a moment after the pause). */
		const localStill = async () => {
			await page.waitForTimeout(500);
			const a = await localMs();
			await page.waitForTimeout(1_000);
			return (await localMs()) === a;
		};
		/** The last load the fake got, and its seq. */
		const lastLoad = async () => (await fake.calls("load")).at(-1) as (Call & { at: number; play: boolean; rate: number; seq: number; format: string }) | undefined;
		/** Start a cast from the idle button (the controls shown first: they hide while playing). */
		const clickCast = async () => {
			await region.hover();
			await castButton.click();
		};
		/** Connected, loaded and playing on the "TV" at `at` ms of 40 s. */
		const connectAndPlay = async (at: number) => {
			await fake.session("sessionStarting", { device: DEVICE });
			await fake.session("sessionStarted", { device: DEVICE });
			await waitState("loading");
			const load = await lastLoad();
			await fake.session("mediaStatus", { state: "playing", at, duration: 40_000, rate: load?.rate ?? 1, ack: load?.seq ?? 0 });
			await waitState("playing");
		};
		/** The error line: shown at once, gone after about 5 s, the button back (or not, for a refused file). */
		const errorLine = async (text: string, kind = "error") => {
			// Not the "Connecting…" line: the one that says why the cast ended.
			await page.locator('[data-testid="cast-line"]:not([data-kind="progress"])').waitFor({ timeout: 12_000 });
			const shownAt = Date.now();
			const got = ((await line.textContent()) ?? "").trim();
			check(got === text, `the status line reads "${got}", expected "${text}"`);
			check((await line.getAttribute("data-kind")) === kind, `the status line is ${await line.getAttribute("data-kind")}, expected ${kind}`);
			check((await castButton.count()) === 0 && (await castMenu.count()) === 0, "the Cast button shows during the error line");
			check((await castFrame.count()) === 0, "the dark frame stays over the picture after a failure");
			return async (buttonBack = true) => {
				await line.waitFor({ state: "detached", timeout: 10_000 });
				const shownMs = Date.now() - shownAt;
				check(shownMs >= 4_000 && shownMs <= 7_500, `the status line showed for ${shownMs} ms, expected about 5 s`);
				if (buttonBack) await waitUntil(async () => (await castState()) === "available" && (await control.getAttribute("data-cast-button")) === "idle", 5_000, "the Cast button didn't come back after the error line");
			};
		};

		// 0. Open the WebM and play it here.
		await page.goto(PAGE, { waitUntil: "domcontentloaded" });
		await waitUntil(() => page.evaluate(() => (globalThis as unknown as { navigator: { serviceWorker: { controller: unknown } } }).navigator.serviceWorker.controller !== null), 10_000, "the streaming worker never took control");
		await paste(page, torrent.magnet);
		await page.locator('button.size-16[aria-label="Play"]').click({ timeout: 60_000 });
		await waitUntil(async () => (await localMs()) > 2_000, 60_000, "the page's player never played");

		// 1. No device: no button (the adapter is there: the file can be cast). A device: the button.
		await waitUntil(async () => (await fake.calls("setCastable")).some((c) => c.value === true), 30_000, "the adapter never heard the file can be cast");
		check((await fake.view()).created === 1, `adapters made: ${(await fake.view()).created}`);
		check((await castState()) === "unavailable" && (await control.getAttribute("data-cast-button")) === "hidden", "a Cast button without a device");
		await region.hover();
		check((await castButton.count()) === 0, "the Cast button shows while no device is around");
		// The devices come late and flap before they settle (no reload).
		for (const available of [true, false, true, false]) {
			await fake.emit({ type: "devices", available });
			await page.waitForTimeout(150);
		}
		await fake.emit({ type: "devices", available: true });
		await region.hover();
		await castButton.waitFor({ timeout: 5_000 });
		await shoot(page, "cast-available");

		// 2. Success.
		const percentAtCast = await percent(page);
		const atCast = await localMs();
		// Mute and the volume slider: where they sit before casting (they must not move while casting).
		const mute = region.getByTestId("mute");
		const volume = region.getByTestId("volume");
		/** The volume Slider's thumb: what takes focus and keys, and carries the state. */
		const volumeThumb = region.getByRole("slider", { name: "Volume" });
		await region.hover();
		type Box = { x: number; y: number; width: number; height: number };
		/** Where a control sits in the frame (the page may scroll between the two measures). */
		const inFrame = async (el: Locator): Promise<Box | null> => {
			const [b, f] = [await el.boundingBox(), await region.boundingBox()];
			return b && f ? { x: b.x - f.x, y: b.y - f.y, width: b.width, height: b.height } : null;
		};
		const muteBefore = await inFrame(mute);
		const volumeBefore = await inFrame(volume);
		const bar = region.locator("div.bg-gradient-to-t");
		const barBefore = await inFrame(bar);
		check((await mute.getAttribute("aria-disabled")) === null && (await volumeThumb.getAttribute("aria-disabled")) === null, "mute or the volume is disabled while not casting");
		await clickCast();
		check((await fake.calls("connect")).length === 1 && (await fake.view()).cast === 1, "the click didn't ask the adapter for a session (cast 1)");
		await waitState("connecting");
		check((await line.innerText()).trim() === "Connecting…", `connecting reads "${await line.innerText()}"`);
		const pulse = (await castMenu.locator("svg").getAttribute("class")) ?? "";
		check(pulse.includes("animate-pulse") && pulse.includes("motion-reduce:animate-none"), `the connecting icon: class "${pulse}"`);
		check(await localStill(), "the page's player kept playing while connecting");
		const paused = await localMs();
		await fake.session("sessionStarting", { device: DEVICE });
		await waitUntil(async () => (await line.innerText()).trim() === `Connecting to ${DEVICE}…`, 5_000, async () => `connecting to the device reads "${await line.innerText()}"`);
		await shoot(page, "cast-connecting", true);
		await castMenu.click();
		const menuItem = page.getByRole("menuitem", { name: "Cancel" });
		await menuItem.waitFor({ timeout: 5_000 });
		check((await page.getByRole("menu").innerText()).includes(`Connecting to ${DEVICE}…`), "the cast menu doesn't say whom it connects to");
		await page.keyboard.press("Escape");
		await fake.session("sessionStarted", { device: DEVICE });
		await waitState("loading");
		const load = await lastLoad();
		check(!!load && Math.abs(load.at - atCast) <= 1_500 && load.play === true && load.rate === 1 && load.format === "webm", `the load: ${JSON.stringify(load)} (local position ${atCast} ms at the click)`);
		check(load?.audio === null, `the load names an audio track for a file without a track menu: ${JSON.stringify(load?.audio)}`);
		await waitUntil(async () => (await fake.view()).loads.length === 1, 10_000, "the fake receiver couldn't read the page's bytes");
		const read = (await fake.view()).loads[0];
		check(read.size === torrent.totalLength && read.head.join() === "26,69,223,163", `the bytes cast: ${JSON.stringify(read)} (size ${torrent.totalLength}, EBML magic)`);
		await castFrame.waitFor({ timeout: 5_000 });
		check((await page.getByTestId("cast-title").innerText()).trim() === `Playing on ${DEVICE}`, `the frame reads "${await page.getByTestId("cast-title").innerText()}"`);
		check((await page.getByTestId("cast-detail").innerText()).trim() === "Loading…", `loading reads "${await page.getByTestId("cast-detail").innerText()}"`);
		check((await line.count()) === 0, "a status line stays while casting");
		await shoot(page, "cast-loading", true);
		await fake.session("mediaStatus", { state: "playing", at: 8_000, duration: 40_000, rate: 1, ack: load?.seq ?? 0 });
		await waitState("playing");
		check((await page.getByTestId("cast-detail").innerText()).trim() === "", "the frame has a detail while playing");
		check(/^0:08 \/ 0:40$/.test((await region.locator("span.tabular-nums").first().innerText()).trim()), `the time shows ${await region.locator("span.tabular-nums").first().innerText()}`);
		await shoot(page, "cast-playing");
		// Casting: mute and the volume stay, in place and the same size, but are off, with a tooltip (design §6.3).
		await region.hover();
		check((await mute.getAttribute("aria-disabled")) === "true" && (await volumeThumb.getAttribute("aria-disabled")) === "true", "mute or the volume isn't aria-disabled while casting");
		const sameBox = (a: Box | null, b: Box | null) => !!a && !!b && ["x", "y", "width", "height"].every((k) => Math.abs(a[k as "x"] - b[k as "x"]) <= 0.5);
		const [muteNow, volumeNow, barNow] = [await inFrame(mute), await inFrame(volume), await inFrame(bar)];
		check(sameBox(muteBefore, muteNow) && sameBox(volumeBefore, volumeNow), `the controls moved while casting: mute ${JSON.stringify(muteBefore)} → ${JSON.stringify(muteNow)}, volume ${JSON.stringify(volumeBefore)} → ${JSON.stringify(volumeNow)}`);
		check(sameBox(barBefore, barNow), `the control bar changed while casting: ${JSON.stringify(barBefore)} → ${JSON.stringify(barNow)}`);
		const muteName = await mute.getAttribute("aria-label");
		const volumeValue = await volumeThumb.getAttribute("aria-valuenow");
		await mute.click({ force: true });
		await page.getByRole("tooltip").filter({ hasText: "Volume is set on the TV" }).first().waitFor({ timeout: 3_000 });
		check((await mute.getAttribute("aria-label")) === muteName, "a click on mute changed the page's mute while casting");
		await page.mouse.move(0, 0);
		await page.keyboard.press("m");
		await volumeThumb.focus();
		await page.keyboard.press("ArrowLeft");
		await page.keyboard.press("Home");
		check((await volumeThumb.getAttribute("aria-valuenow")) === volumeValue && (await mute.getAttribute("aria-label")) === muteName, `the volume or mute moved while casting (${volumeValue} → ${await volumeThumb.getAttribute("aria-valuenow")}, ${muteName} → ${await mute.getAttribute("aria-label")})`);
		await volume.hover();
		await page.getByRole("tooltip").filter({ hasText: "Volume is set on the TV" }).first().waitFor({ timeout: 3_000 });
		if (SHOTS) await page.screenshot({ path: join(SHOTS, "cast-volume-off-1280.png") });
		await page.evaluate(() => (globalThis as unknown as { document: { activeElement: { blur(): void } } }).document.activeElement.blur());
		await page.mouse.move(0, 0);
		// At 375×667 the bar has the mobile set (design §6): no mute and no slider (the device's volume).
		await page.setViewportSize({ width: 375, height: 667 });
		await page.waitForTimeout(300);
		await region.hover();
		check((await mute.isHidden()) && (await volume.isHidden()), "at 375px: mute or the volume slider is in the bar");
		if (SHOTS) await page.screenshot({ path: join(SHOTS, "cast-bar-375.png") });
		await page.setViewportSize(DEFAULT_VIEWPORT);
		await page.mouse.move(0, 0);
		await page.waitForTimeout(300);
		// The controls drive the receiver: pause, +10 s (→), back and forward 10 s (the buttons), Shift+> (1.25×), a click on the picture (play).
		await region.locator('button.control[aria-label="Pause"]').click();
		await page.keyboard.press("ArrowRight");
		await region.locator('button.control[aria-label="Back 10 seconds"]').click();
		await region.locator('button.control[aria-label="Forward 10 seconds"]').click();
		await page.keyboard.press("Shift+Period");
		const box = await region.boundingBox();
		if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 3);
		await waitUntil(async () => (await fake.calls("play")).length === 1, 5_000, "a click on the picture didn't reach the receiver");
		const driven = (await fake.view()).calls.filter((c) => ["play", "pause", "seek", "setRate"].includes(c.type)).map((c) => ({ ...c, seq: undefined }));
		check(
			JSON.stringify(driven) === JSON.stringify([{ type: "pause" }, { type: "seek", at: 18_000 }, { type: "seek", at: 8_000 }, { type: "seek", at: 18_000 }, { type: "setRate", rate: 1.25 }, { type: "play" }].map((c) => ({ ...c, seq: undefined }))),
			`the controls sent ${JSON.stringify(driven)}`,
		);
		await fake.session("mediaStatus", { state: "playing", at: 19_000, duration: 40_000, rate: 1.25, ack: 99 });
		// The TV's own remote: a pause, a seek while paused, then play again from 0:19. Its statuses carry
		// the current ack (no command of the page pending): the page's controls follow each at once.
		const time = region.locator("span.tabular-nums").first();
		await fake.session("mediaStatus", { state: "paused", at: 25_000, duration: 40_000, rate: 1.25, ack: 99 });
		await waitState("paused");
		await region.hover();
		await region.locator('button.control[aria-label="Play"]').waitFor({ timeout: 5_000 });
		check(/^0:25 \/ 0:40$/.test((await time.innerText()).trim()), `after a pause on the TV the time shows ${await time.innerText()}`);
		await fake.session("mediaStatus", { state: "paused", at: 33_000, duration: 40_000, rate: 1.25, ack: 99 });
		await waitUntil(async () => /^0:33 \/ 0:40$/.test((await time.innerText()).trim()), 5_000, async () => `after a seek on the TV the time shows ${await time.innerText()}`);
		await fake.session("mediaStatus", { state: "playing", at: 19_000, duration: 40_000, rate: 1.25, ack: 99 });
		await waitState("playing");
		await region.locator('button.control[aria-label="Pause"]').waitFor({ timeout: 5_000 });
		check((await fake.view()).calls.filter((c) => ["play", "pause", "seek"].includes(c.type)).length === 5, "the TV's own pause or seek was sent back to it");
		check((await localMs()) === paused, `the page's player moved while casting (${paused} → ${await localMs()} ms)`);
		check(await localStill(), "the page's player plays while casting");
		// The recovery goes on.
		await page.waitForTimeout(2_000);
		const percentNow = await percent(page);
		check(percentNow > percentAtCast || percentNow === 100, `the recovery stopped while casting (${percentAtCast} → ${percentNow} %)`);
		await clearOfControls("playing");
		// Every position the page's player resumes at from here on is recovered: resuming never waits for the peer.
		await page.getByText("· complete", { exact: false }).waitFor({ timeout: 120_000 });
		// Stop casting: the page plays on from the receiver's position.
		await castMenu.click();
		await page.getByRole("menuitem", { name: "Stop casting" }).click();
		check((await fake.calls("disconnect")).length === 1, "Stop casting didn't disconnect");
		await waitState("available");
		await waitUntil(async () => (await localMs()) >= 19_000, 30_000, async () => `the page's player didn't resume at 19 s after Stop (at ${await localMs()} ms)`);
		check((await localMs()) < 27_000, `the page's player resumed at ${await localMs()} ms, not at 19 s`);
		check(await localPlays(), "the page's player isn't playing after Stop");
		check(await focusOnPlay(), `focus didn't stay in the player after Stop casting: ${await activeElement()}`);
		check((await castFrame.count()) === 0 && (await line.count()) === 0, "the cast UI stayed after Stop");
		check((await region.getAttribute("data-rate")) === "1.25", `the rate asked while casting isn't kept here: ${await region.getAttribute("data-rate")}`);

		// 3. Connect timeout: playing here again from where the cast started.
		await region.hover();
		await castButton.waitFor({ timeout: 5_000 });
		// The browser refuses sound here from now until step 5: "Turn on sound" alone, where the cast line will be.
		await soundPill(true);
		await topSlot("sound pill alone", false, "cast-sound-alone");
		let at = await localMs();
		await clickCast();
		await waitState("connecting");
		const timedOut = await errorLine("The Chromecast didn't answer: playing here");
		await shoot(page, "cast-error", true);
		check((await fake.calls("disconnect")).length === 2, "the connect timeout didn't give the session up");
		check(Math.abs((await localMs()) - at) <= 2_500, `after the connect timeout the page's player is at ${await localMs()} ms, the cast started at ${at} ms`);
		check(await localPlays(), "the page's player isn't playing after the connect timeout");
		await topSlot("connect timeout line + sound", true, "cast-pills");
		await timedOut();

		// 4. Load failure, at 375×667 with a 64-character device name: the line (cut) and "Turn on sound" stack, no overlap.
		await page.setViewportSize({ width: 375, height: 667 });
		await page.waitForTimeout(300);
		at = await localMs();
		await clickCast();
		await waitState("connecting");
		await fake.session("sessionStarting", { device: LONG_DEVICE });
		await fake.session("sessionStarted", { device: LONG_DEVICE });
		await waitState("loading");
		await fake.session("loadFailed", { reason: "error" });
		const loadFailed = await errorLine(`${LONG_DEVICE} couldn't play this video: playing here`);
		check(Math.abs((await localMs()) - at) <= 2_500, `after the load failure the page's player is at ${await localMs()} ms, the cast started at ${at} ms`);
		await topSlot("load failure, long device name", true, "cast-pills-long");
		check(await localPlays(), "the page's player isn't playing after the load failure");
		await loadFailed();
		await soundPill(false);
		await page.setViewportSize(DEFAULT_VIEWPORT);
		await page.waitForTimeout(300);

		// 5. Receiver lost, rejoined (the media reloaded at its position), then lost for good.
		await clickCast();
		await waitState("connecting");
		await connectAndPlay(25_000);
		await fake.emit({ type: "receiverGone", cast: (await fake.view()).cast });
		await waitState("reconnecting");
		check((await fake.calls("rejoin")).length === 1, "the lost receiver wasn't asked back");
		check((await page.getByTestId("cast-detail").innerText()).trim() === "Reconnecting…", `reconnecting reads "${await page.getByTestId("cast-detail").innerText()}"`);
		await shoot(page, "cast-reconnecting", true);
		await fake.session("sessionStarted", { device: DEVICE });
		await waitState("loading");
		const reload = await lastLoad();
		check(reload?.at === 25_000, `the rejoined receiver was loaded at ${reload?.at} ms, not at its position 25 s`);
		await fake.session("mediaStatus", { state: "playing", at: 30_000, duration: 40_000, rate: reload?.rate ?? 1, ack: reload?.seq ?? 0 });
		await waitState("playing");
		check(await localStill(), "the page's player plays while casting again");
		await fake.emit({ type: "receiverGone", cast: (await fake.view()).cast });
		const lost = await errorLine(`Lost the connection to ${DEVICE}: playing here`);
		await waitUntil(async () => (await localMs()) >= 30_000, 20_000, async () => `the page's player didn't resume at the receiver's 30 s (at ${await localMs()} ms)`);
		check((await localMs()) < 36_000, `the page's player resumed at ${await localMs()} ms, not at 30 s`);
		check(await localPlays(), "the page's player isn't playing after the receiver was lost");
		await lost();

		// 5b. "Cancel" in the connecting menu: back here at once, no error line.
		at = await localMs();
		await clickCast();
		await waitState("connecting");
		await castMenu.click();
		await page.getByRole("menuitem", { name: "Cancel" }).click();
		await waitState("available");
		check((await line.count()) === 0, "a status line after Cancel");
		check(Math.abs((await localMs()) - at) <= 2_500, `after Cancel the page's player is at ${await localMs()} ms, the cast started at ${at} ms`);
		check(await localPlays(), "the page's player isn't playing after Cancel");
		check(await focusOnPlay(), `focus didn't stay in the player after Cancel: ${await activeElement()}`);

		// 5c. The device picker closed without a pick: back here, no error line.
		await clickCast();
		await waitState("connecting");
		await fake.session("sessionFailed", { reason: "cancelled" });
		await waitState("available");
		check((await line.count()) === 0, "a status line after the picker was closed");
		check(await localPlays(), "the page's player isn't playing after the picker was closed");

		// 5d. The session ended elsewhere (Chrome's Cast menu, the TV): a plain line, no alert, playing here at its position.
		await clickCast();
		await waitState("connecting");
		await connectAndPlay(12_000);
		await fake.session("sessionEnded");
		const endedElsewhere = await errorLine("Casting ended: playing here", "info");
		check((await line.locator("svg").count()) === 0, "the 'Casting ended' line has an icon");
		await waitUntil(async () => (await localMs()) >= 12_000, 20_000, async () => `the page's player didn't resume at 12 s after the session ended (at ${await localMs()} ms)`);
		check((await localMs()) < 18_000, `the page's player resumed at ${await localMs()} ms, not at 12 s`);
		check(await localPlays(), "the page's player isn't playing after the session ended elsewhere");
		await endedElsewhere();

		// 5e. A device name of 64 characters: the line and the frame stay inside the frame, above the controls.
		await clickCast();
		await waitState("connecting");
		await fake.session("sessionStarting", { device: LONG_DEVICE });
		await waitUntil(async () => (await line.innerText()).includes(LONG_DEVICE.slice(0, 10)), 5_000, "the long device name isn't in the line");
		await clearOfControls("connecting, a 64-character device name");
		await fake.session("sessionStarted", { device: LONG_DEVICE });
		await waitState("loading");
		const longLoad = await lastLoad();
		await fake.session("mediaStatus", { state: "buffering", at: 5_000, duration: 40_000, rate: longLoad?.rate ?? 1, ack: longLoad?.seq ?? 0 });
		await waitState("buffering");
		await clearOfControls("casting, a 64-character device name");
		await shoot(page, "cast-long-name", true);
		await castMenu.click();
		await page.getByRole("menuitem", { name: "Stop casting" }).click();
		await waitState("available");

		// 6. No device any more: no button; back. The receiver refuses the format: no button for this file.
		await fake.emit({ type: "devices", available: false });
		await waitState("unavailable");
		await region.hover();
		check((await castButton.count()) === 0, "the Cast button shows with no device");
		await fake.emit({ type: "devices", available: true });
		await castButton.waitFor({ timeout: 5_000 });
		await clickCast();
		await waitState("connecting");
		await fake.session("sessionStarted", { device: DEVICE });
		await waitState("loading");
		await fake.session("loadFailed", { reason: "unsupported" });
		const refused = await errorLine(`This video can't play on ${DEVICE}: playing here`);
		await refused(false);
		await waitState("available");
		await region.hover();
		check((await castButton.count()) === 0, "the Cast button shows for a file the receiver refused");

		// 7. Every file is tried: an MP4 with VP9 (outside the tested formats) gets the button and its own adapter;
		// the TV can't play it (`loadFailed` unsupported): back here at the kept position, no button for this file.
		const made = (await fake.view()).created;
		await page.getByRole("button", { name: "Home" }).click();
		check((await fake.calls("dispose")).length === 1, "leaving the video didn't dispose of its adapter");
		await paste(page, mp4.magnet);
		await page.locator('video[src^="/stream/"]').waitFor({ state: "attached", timeout: 60_000 });
		await page.locator('button.size-16[aria-label="Play"]').click({ timeout: 60_000 });
		await waitUntil(async () => (await localMs()) > 1_000, 60_000, "the MP4 never played");
		await waitUntil(async () => (await fake.view()).created === made + 1, 30_000, async () => `no adapter was made for the MP4 (made ${(await fake.view()).created}, expected ${made + 1})`);
		await waitUntil(async () => (await fake.calls("setCastable")).filter((c) => c.value === true).length === 2, 10_000, "the MP4's adapter never heard the file may be cast");
		check((await castState()) === "unavailable" && (await control.getAttribute("data-cast-button")) === "hidden", "a Cast button without a device for the MP4");
		await fake.emit({ type: "devices", available: true });
		await region.hover();
		await castButton.waitFor({ timeout: 5_000 });
		at = await localMs();
		await clickCast();
		await waitState("connecting");
		await fake.session("sessionStarting", { device: DEVICE });
		await fake.session("sessionStarted", { device: DEVICE });
		await waitState("loading");
		const mp4Load = await lastLoad();
		check(mp4Load?.format === "mp4", `the MP4 was loaded as ${mp4Load?.format}`);
		await fake.session("loadFailed", { reason: "unsupported" });
		const refusedMp4 = await errorLine(`This video can't play on ${DEVICE}: playing here`);
		check(Math.abs((await localMs()) - at) <= 2_500, `after the TV refused the MP4 the page's player is at ${await localMs()} ms, the cast started at ${at} ms`);
		check(await localPlays(), "the page's player isn't playing after the TV refused the MP4");
		await refusedMp4(false);
		await waitState("available");
		await region.hover();
		check((await control.getAttribute("data-cast-button")) === "hidden" && (await castButton.count()) === 0, "the Cast button shows for an MP4 the receiver refused");

		// 8. Diagnostics: counts only, and nothing names the device.
		await page.getByRole("button", { name: "Home" }).click();
		await page.getByRole("button", { name: "Diagnostics" }).click();
		const metrics = page.getByTestId("cast-metrics");
		await metrics.waitFor({ timeout: 10_000 });
		const metric = (name: string) => metrics.locator(`[data-metric="${name}"]`);
		const started = (await metric("cast-started").innerText()).trim();
		const failures = await metric("cast-failures").getAttribute("data-count");
		const fallbacks = (await metric("cast-fallbacks").innerText()).trim();
		const rejoins = `${await metric("cast-rejoins").getAttribute("data-rejoined")}/${await metric("cast-rejoins").getAttribute("data-rejoins")}`;
		const causes = (await metric("cast-failures").innerText()).trim();
		const elsewhere = (await metric("cast-ended-elsewhere").innerText()).trim();
		check(
			started === "10" && failures === "5" && fallbacks === "5" && elsewhere === "1" && rejoins === "1/1",
			`cast diagnostics: started ${started}, failures ${failures} (${causes}), fallbacks ${fallbacks}, ended elsewhere ${elsewhere}, rejoins ${rejoins}`,
		);
		check(!causes.includes("session ended"), `a session ended elsewhere counted as a failure: ${causes}`);
		for (const cause of ["connect timeout ×1", "load failed ×1", "receiver lost ×1", "unsupported ×2"]) check(causes.includes(cause), `cast failures read "${causes}", missing "${cause}"`);
		const menuText = await page.getByRole("menu").innerText();
		check(!menuText.includes(DEVICE), "the Diagnostics menu names the device");
		await page.keyboard.press("Escape");
		const stored = await page.evaluate(() => JSON.stringify((globalThis as unknown as { localStorage: { length: number; key(i: number): string | null; getItem(k: string): string | null } }).localStorage));
		check(!stored.includes(DEVICE), "localStorage names the device");
		check(!logs.some((l) => l.includes(DEVICE)), `the console names the device: ${logs.filter((l) => l.includes(DEVICE)).join(" | ")}`);
		check(foreign.length === 0, `requests outside the site and its services: ${[...new Set(foreign)].join(" ")}`);

		await browser.close();
		if (failed) console.log("LOGS\n" + logs.slice(-40).join("\n"));
		console.log(
			`cast: 10 casts through a fake adapter (success with the controls driving it and the recovery at ${percentAtCast.toFixed(1)} → ${percentNow.toFixed(1)} %, connect timeout, load failure, lost + rejoined + lost for good, Cancel, picker closed, ended elsewhere, a 64-character device name, refused format, then VP9 in MP4 tried and refused: no button for it afterwards), no button without a device; diagnostics ${started} started, ${causes}` +
				(SHOTS ? `; screenshots in ${SHOTS}` : ""),
		);
	} finally {
		await peer.close();
		await mp4Peer.close();
		await stub.close();
		site?.close();
		if (siteDir) rmSync(siteDir, { recursive: true, force: true });
		await dev?.stop();
	}
}

async function paste(page: Page, magnet: string): Promise<void> {
	const box = page.locator('textarea[aria-label="Magnet link"]');
	await box.waitFor({ timeout: 30_000 });
	await box.click();
	await page.keyboard.insertText(magnet);
	await page.locator('button[aria-label="Search"]').click();
}

/** "37.5 % recovered" on the video page (0 until shown). */
async function percent(page: Page): Promise<number> {
	const text = await page
		.locator("p", { hasText: "recovered" })
		.first()
		.innerText({ timeout: 500 })
		.catch(() => "");
	const m = /([\d.]+)\s*%/.exec(text);
	return m ? Number(m[1]) : 0;
}

/**
 * With CAST_SCREENSHOTS: the page at both reference viewports, light and
 * dark (`quick`: light only, for states a timer ends soon), the controls shown.
 */
async function shoot(page: Page, name: string, quick = false): Promise<void> {
	if (!SHOTS) return;
	const region: Locator = page.locator('[aria-label="Video player"]');
	for (const viewport of VIEWPORTS) {
		await page.setViewportSize(viewport);
		for (const colorScheme of quick ? (["light"] as const) : (["light", "dark"] as const)) {
			await page.emulateMedia({ colorScheme });
			await region.scrollIntoViewIfNeeded();
			await region.hover();
			await page.waitForTimeout(250);
			await page.screenshot({ path: join(SHOTS, `${name}-${viewport.width}-${colorScheme}.png`) });
		}
	}
	await page.setViewportSize(DEFAULT_VIEWPORT);
	await page.emulateMedia({ colorScheme: "light" });
}

/** `what`: the failure's text, or a function that reads it from the page when it fails. */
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
