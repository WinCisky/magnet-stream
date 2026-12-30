import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { makeTorrent, startFakePeer } from "@magnet-stream/fake-peer";
import { freePort, startPeersStub } from "@magnet-stream/harness";
import { mp4ToMkv } from "./mkv-from-mp4.ts";
import { ROOT, buildSite, findChromium, serveSite, startSiteGateway, waitFor, type SiteGateway } from "./site.ts";
import { PGS_BOX, PGS_CLIP } from "./pgs-clip.ts";
import { trueHdClip } from "./truehd-clip.ts";

const FIXTURE = new URL("../fixtures/clip-vp9.mp4", import.meta.url);
/** Keeps the loudest sample the page plays in `__peak`. */
const HEAR = `
	globalThis.__peak = 0;
	const connect = AudioNode.prototype.connect;
	AudioNode.prototype.connect = function (to, ...rest) {
		if (to instanceof AudioDestinationNode) {
			const analyser = this.context.createAnalyser();
			const samples = new Float32Array(analyser.fftSize);
			connect.call(this, analyser);
			setInterval(() => {
				analyser.getFloatTimeDomainData(samples);
				for (const s of samples) globalThis.__peak = Math.max(globalThis.__peak, Math.abs(s));
			}, 100);
		}
		return connect.call(this, to, ...rest);
	};
`;
const DURATION_S = 40;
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
	const peer = await startFakePeer({ torrent, blockGapMs: 20 });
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
		await page.addInitScript(() => globalThis.localStorage.setItem("mw-save-pieces", "on"));
		// A recording Screen Wake Lock: what the page asks for, whatever headless Chromium would grant.
		await page.addInitScript(() => {
			type Sentinel = { released: boolean; release(): Promise<void>; addEventListener(t: string, l: () => void): void };
			const w = globalThis as unknown as { __wake: { requests: number; held: number }; navigator: object };
			w.__wake = { requests: 0, held: 0 };
			Object.defineProperty(w.navigator, "wakeLock", {
				configurable: true,
				value: {
					request: async (): Promise<Sentinel> => {
						w.__wake.requests++;
						w.__wake.held++;
						const s: Sentinel = {
							released: false,
							release: async () => {
								if (s.released) return;
								s.released = true;
								w.__wake.held--;
							},
							addEventListener: () => {},
						};
						return s;
					},
				},
			});
		});
		await page.goto(PAGE, { waitUntil: "domcontentloaded" });
		const box = page.locator('textarea[aria-label="Magnet link"]');
		await box.waitFor({ timeout: 30_000 });
		await box.click();
		await page.keyboard.insertText(torrent.magnet);
		await page.locator('button[aria-label="Search"]').click();
		const openedAt = Date.now();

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
		const wake = () => page.evaluate(() => (globalThis as unknown as { __wake: { requests: number; held: number } }).__wake);
		await waitUntil(async () => (await wake()).held === 1, 5_000, `the screen wake lock isn't held while playing: ${JSON.stringify(await wake())}`);
		await page.keyboard.press("k");
		await waitUntil(async () => (await wake()).held === 0, 5_000, `the screen wake lock isn't released on pause: ${JSON.stringify(await wake())}`);
		await page.keyboard.press("k");
		await waitUntil(async () => (await wake()).held === 1, 5_000, `the screen wake lock isn't taken again on play: ${JSON.stringify(await wake())}`);
		const wakeRequests = (await wake()).requests;
		check(wakeRequests === 2, `${wakeRequests} wake lock requests for two plays`);
		await region.hover();
		await page.locator('button[aria-label^="Subtitles ("]').click({ timeout: 10_000 });
		await page.getByRole("menuitemradio", { name: "English" }).click({ timeout: 10_000 });
		await page.keyboard.press("Escape");
		const subtitledFrom = await position(page);
		await waitUntil(async () => (await position(page)) >= subtitledFrom + 2, 30_000, "playback stopped once the zlib subtitles were shown");
		check((await page.locator('button[aria-label="Subtitles (on)"]').count()) === 1, "the zlib subtitles aren't on");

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

		const bitrate = Math.round(torrent.totalLength / DURATION_S);
		const windowLine = page.getByTestId("playback-window");
		await waitUntil(async () => Number(await windowLine.getAttribute("data-bitrate")) > 0, 10_000, "the bitrate never reached the recovery");
		const windowBytes = Number(await windowLine.getAttribute("data-window-bytes"));
		check(Math.abs(windowBytes - 30 * bitrate) <= 30 * bitrate * 0.02, `window ${windowBytes} B, expected about ${30 * bitrate} B`);

		for (let i = 0; i < 9; i++) await page.keyboard.press("Shift+Period");
		check((await region.getAttribute("data-rate")) === "3", `libmedia's rate after Shift+> nine times: ${await region.getAttribute("data-rate")}`);
		const downloadControl = page.locator('[aria-label="Video player"] [aria-label="Download clip.mkv"]').first();
		await waitUntil(async () => (await downloadControl.getAttribute("aria-disabled")) === null, 120_000, "the MKV was never complete");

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
		check((await region.getAttribute("data-rate")) === "3", `the reopened video's rate: ${await region.getAttribute("data-rate")}`);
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
		const slow = await startFakePeer({ torrent, blockGapMs: 50 });
		peers = [slow.addr];
		let speed: string;
		try {
			speed = await speedChecks(browser, PAGE, torrent.magnet, Math.round(torrent.totalLength / DURATION_S));
		} finally {
			await slow.close();
		}
		const decoders = await decoderChecks(browser, PAGE, (addr) => (peers = [addr]));
		await browser.close();
		check(foreign.length === 0, `requests outside the site and its services: ${[...new Set(foreign)].join(" ")}`);
		console.log(
			`libmedia: MKV playing ${startMs} ms after the paste (${startHold}), seek from ${from} s to ${target} s at ${before.toFixed(1)}% recovered resumed in ${resumeMs} ms (${resumes.join(" ")}), screen kept awake while playing (released on pause), reopened and sought to 20 s before playing: at 22 s in ${preSeekMs} ms, window ${windowBytes} B, clock at 3× ${clock.map((c) => c.toFixed(2)).join(" / ")} s/s, ${speed}, ${decoders}, wasm from the site: ${[...new Set(wasm)].join(" ") || "none"}`,
		);
	} finally {
		await peer.close();
		await stub.close();
		site?.close();
		if (siteDir) rmSync(siteDir, { recursive: true, force: true });
		await dev?.stop();
	}
}

async function clockRate(page: Page): Promise<number> {
	const region = page.locator('[aria-label="Video player"]');
	const from = Number(await region.getAttribute("data-current-ms"));
	const at = Date.now();
	await new Promise((r) => setTimeout(r, 5_000));
	return (Number(await region.getAttribute("data-current-ms")) - from) / (Date.now() - at);
}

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

/**
 * A container only the site's own demuxer opens (apps/web/codecs), with a key frame every 2 s:
 * ffmpeg -f lavfi -i testsrc2=s=320x180:r=25:d=16 -f lavfi -i sine=f=440:r=44100:d=16 -c:v wmv2 -b:v 90k -g 50
 *   -c:a wmav2 -b:a 48k -ac 2 -fflags +bitexact -flags +bitexact -map_metadata -1 clip.wmv
 */
const WMV_CLIP = new Uint8Array(readFileSync(new URL("../fixtures/clip.wmv", import.meta.url)));

/**
 * TrueHD plays with the decoder of our own; a track nothing decodes is passed over, or named when it's the only sound;
 * WMV opens with FFmpeg's demuxer.
 */
async function decoderChecks(browser: Browser, pageUrl: string, usePeer: (addr: string) => void): Promise<string> {
	const play = async (name: string, content: Uint8Array, test: (page: Page, wasm: string[]) => Promise<void>) => {
		const torrent = makeTorrent({ content, name, pieceLength: 64 * 1024 });
		const peer = await startFakePeer({ torrent });
		usePeer(peer.addr);
		const context = await browser.newContext();
		try {
			const page = await context.newPage();
			const wasm: string[] = [];
			context.on("request", (req) => {
				const { pathname } = new URL(req.url());
				if (pathname.endsWith(".wasm")) wasm.push(pathname);
			});
			await page.addInitScript(HEAR);
			await page.goto(pageUrl, { waitUntil: "domcontentloaded" });
			const box = page.locator('textarea[aria-label="Magnet link"]');
			await box.waitFor({ timeout: 30_000 });
			await box.click();
			await page.keyboard.insertText(torrent.magnet);
			await page.locator('button[aria-label="Search"]').click();
			await page.locator('[aria-label="Video player"][data-player="libmedia"]').waitFor({ state: "attached", timeout: 60_000 });
			await page.locator('button.size-16[aria-label="Play"]').click({ timeout: 60_000 });
			await waitUntil(async () => (await position(page)) >= 2, 60_000, `${name} never played`);
			await page.keyboard.press("k");
			await test(page, wasm);
		} finally {
			await context.close();
			await peer.close();
		}
	};
	const peak = (page: Page) => page.evaluate(() => (globalThis as unknown as { __peak: number }).__peak);
	const notice = (page: Page) => page.getByTestId("undecodable");

	let heard = 0;
	await play("two-tracks.mkv", trueHdClip(1), async (page, wasm) => {
		heard = await peak(page);
		check(heard > 0.01, `TrueHD: no sound (peak ${heard})`);
		check(wasm.some((path) => path.endsWith("/mlp-simd.wasm")), `TrueHD without its decoder: ${wasm.join(" ")}`);
		check((await notice(page).count()) === 0, "a notice about sound that plays");
		await page.locator('button[aria-label="Audio track"]').click({ timeout: 10_000 });
		const [first, second] = [/First/, /Second/].map((name) => page.getByRole("menuitemradio", { name }));
		check((await second.getAttribute("aria-checked")) === "true", "the playable track isn't the selected one");
		check((await first.getAttribute("aria-disabled")) === "true", "a track nothing decodes can be selected");
	});
	await play("no-sound.mkv", trueHdClip(2), async (page) => {
		await notice(page).waitFor({ timeout: 5_000 });
		const text = (await notice(page).innerText()).trim();
		check(text === "This file's audio can't be played here.", `the notice about the sound: ${text}`);
	});
	await play("clip.wmv", WMV_CLIP, async (page, wasm) => {
		const sound = await peak(page);
		check(sound > 0.01, `WMV: no sound (peak ${sound})`);
		for (const file of ["/demux/demux.wasm", "/wmv-simd.wasm", "/wma-simd.wasm"]) {
			check(wasm.some((path) => path.endsWith(file)), `WMV without ${file}: ${wasm.join(" ")}`);
		}
		// Back to the start first: 10 s on from a late start would be the end of the clip.
		await page.keyboard.press("ArrowLeft");
		await page.keyboard.press("ArrowRight");
		await page.keyboard.press("k");
		await waitUntil(async () => (await position(page)) >= 11, 20_000, "WMV: nothing plays after a seek");
	});
	await play("clip-pgs.mkv", PGS_CLIP, async (page, wasm) => {
		const frame = page.locator('[aria-label="Video player"]');
		const picture = page.getByTestId("image-subtitles").locator("canvas");
		const text = page.locator(".ASS-dialogue [data-text]");
		await picture.waitFor({ timeout: 5_000 });
		check(wasm.some((path) => path.endsWith("/subtitle/subtitle.wasm")), `PGS without its decoder: ${wasm.join(" ")}`);
		const [box, all] = [(await picture.boundingBox())!, (await frame.boundingBox())!];
		const off = [(box.x - all.x) / all.width - PGS_BOX.x / 1920, box.width / all.width - PGS_BOX.width / 1920, box.height / all.height - PGS_BOX.height / 1080];
		check(off.every((v) => Math.abs(v) < 0.01), `the PGS picture is out of place: ${JSON.stringify({ box, all })}`);
		check(box.y + box.height <= all.y + (all.height * (PGS_BOX.y + PGS_BOX.height)) / 1080 + 1, `the PGS picture is too low: ${JSON.stringify({ box, all })}`);

		const choose = async (name: RegExp) => {
			await page.locator('button[aria-label^="Subtitles ("]').click({ timeout: 10_000 });
			await page.getByRole("menuitemradio", { name }).click();
			await page.keyboard.press("Escape");
		};
		await choose(/English/);
		await page.keyboard.press("k");
		const shows = async (why: string) =>
			waitUntil(
				async () => {
					const line = Number((await text.first().getAttribute("data-text", { timeout: 1_000 }).catch(() => ""))?.match(/^line (\d+)$/)?.[1] ?? Number.NaN);
					return Math.abs(line - (await position(page))) <= 2.2;
				},
				4_000,
				`subtitles ${why}: not the line of the moment`,
			);
		await shows("after a change of track");
		check((await picture.count()) === 0, "the PGS picture stays after a change of track");
		await page.keyboard.press("ArrowRight");
		await shows("after a seek");
		await choose(/Off/);
		await waitUntil(async () => (await text.count()) === 0, 5_000, "subtitles stay when turned off");
	});
	return `TrueHD heard (peak ${heard.toFixed(2)}), undecodable sound announced, WMV played and sought, PGS shown, subtitles changed and sought`;
}

async function position(page: Page): Promise<number> {
	const value = await page
		.locator('[role="slider"][aria-label="Seek"]')
		.getAttribute("aria-valuenow", { timeout: 500 })
		.catch(() => null);
	return Number(value ?? 0);
}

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
