import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { makeTorrent, startFakePeer } from "@magnet-stream/fake-peer";
import { freePort, startPeersStub } from "@magnet-stream/harness";
import { spreadSamples } from "./mp4-spread.ts";
import { ROOT, buildSite, findChromium, serveSite, startSiteGateway, waitFor, type SiteGateway } from "./site.ts";

const FIXTURE = new URL("../fixtures/clip-vp9.mp4", import.meta.url);
const DURATION_S = 40;
const SKIPS = 3;

const chromiumPath = findChromium();
if (!chromiumPath) {
	console.log("skip stream e2e: no chromium (set CHROMIUM_PATH)");
	process.exit(process.env.REQUIRE_BROWSER_E2E ? 1 : 0);
}

let dev: SiteGateway | undefined;
let site: Server | undefined;
let siteDir: string | undefined;
let failed = false;

type Video = { currentTime: number; paused: boolean; readyState: number; src: string; error: { code: number } | null };
type Win = {
	crossOriginIsolated: boolean;
	document: { querySelector(s: string): Video | null };
	navigator: { serviceWorker: { controller: { scriptURL: string } | null; getRegistrations(): Promise<{ active: { scriptURL: string } | null }[]> } };
	fetch(url: string, init?: { headers?: Record<string, string>; method?: string }): Promise<{
		status: number;
		headers: { get(name: string): string | null };
		arrayBuffer(): Promise<ArrayBuffer>;
	}>;
	crypto: { subtle: { digest(alg: string, data: ArrayBuffer): Promise<ArrayBuffer> } };
};

async function main(): Promise<void> {
	const content = spreadSamples(new Uint8Array(readFileSync(FIXTURE)), 16 * 1024);
	const torrent = makeTorrent({ content, name: "clip.mp4", pieceLength: 256 * 1024 });
	const sha = createHash("sha256").update(content).digest("hex");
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
		const context = await browser.newContext({ acceptDownloads: true, viewport: DESKTOP });
		const page = await context.newPage();
		const allowed = new Set([new URL(PAGE).origin, new URL(dev.url).origin, new URL(stub.url).origin]);
		const foreign: string[] = [];
		context.on("request", (req) => {
			const url = new URL(req.url());
			if (url.protocol !== "data:" && url.protocol !== "blob:" && !allowed.has(url.origin)) foreign.push(url.origin);
		});
		const streamed: { status: number; range: string | null; contentRange: string | null; type: string | null; ranges: string | null }[] = [];
		const logs: string[] = [];
		page.on("console", (m) => logs.push(`${m.type()}: ${m.text()}`));
		page.on("pageerror", (e) => logs.push(`pageerror: ${e.message}`));
		page.on("response", (res) => {
			if (!new URL(res.url()).pathname.startsWith("/stream/")) return;
			const h = res.headers();
			streamed.push({ status: res.status(), range: res.request().headers()["range"] ?? null, contentRange: h["content-range"] ?? null, type: h["content-type"] ?? null, ranges: h["accept-ranges"] ?? null });
		});

		await page.goto(PAGE, { waitUntil: "domcontentloaded" });
		check(await page.evaluate(() => (globalThis as unknown as Win).crossOriginIsolated), "the page isn't cross-origin isolated on its first load");
		await waitUntil(() => page.evaluate(() => (globalThis as unknown as Win).navigator.serviceWorker.controller !== null), 10_000, "the streaming worker never took control");
		const workers = await page.evaluate(async () => {
			const sw = (globalThis as unknown as Win).navigator.serviceWorker;
			return { controller: sw.controller?.scriptURL ?? "", all: (await sw.getRegistrations()).map((r) => r.active?.scriptURL ?? "") };
		});
		check(workers.controller.endsWith("/stream-sw.js"), `controlled by ${workers.controller}`);
		check(workers.all.length === 1 && workers.all[0].endsWith("/stream-sw.js"), `service workers: ${workers.all.join(" ")}`);

		const box = page.locator('textarea[aria-label="Magnet link"]');
		await box.waitFor({ timeout: 30_000 });
		await box.click();
		await page.keyboard.insertText(torrent.magnet);
		await page.evaluate(watchLine, DESKTOP.width);
		await page.locator('button[aria-label="Search"]').click();
		const openedAt = Date.now();
		await page.locator('[data-testid="progress-block"] [aria-label^="Piece map"]').waitFor({ state: "attached", timeout: 60_000 });
		const watcher = watchBlockHeight(page);
		await page.evaluate(watchTag);
		const video = page.locator('video[src^="/stream/"]');
		await video.waitFor({ state: "attached", timeout: 60_000 });
		const src = await video.getAttribute("src");
		check(src === `/stream/${torrent.infoHashHex}/0`, `video src ${src}`);
		await page.locator('button.size-16[aria-label="Play"]').click();
		try {
			await waitUntil(async () => (await state(page)).time > 1, 60_000, "the native player never played");
		} catch (e) {
			console.log("VIDEO", JSON.stringify(await state(page)), "\nSTREAMED", JSON.stringify(streamed), "\nLOGS", logs.join("\n"));
			console.log("PAGE:\n", (await page.locator("body").innerText()).slice(0, 1500));
			throw e;
		}

		const startMs = Date.now() - openedAt;
		const mobile: { when: string; height: number }[] = [{ when: "playing", height: await blockHeightAt(page, MOBILE, watcher) }];
		const region = page.locator('[aria-label="Video player"]');
		check((await region.getAttribute("data-player")) === "native", `player: ${await region.getAttribute("data-player")}`);
		const startHold = ((await region.getAttribute("data-buffered")) ?? "").split(" ")[0];
		check(/^start:(end|\d+\.\d)$/.test(startHold) && (startHold === "start:end" || Number(startHold.slice(6)) >= 9.9), `start hold: ${startHold}`);
		const downloadLink = page.getByRole("link", { name: "Download clip.mp4" });
		check((await downloadLink.getAttribute("aria-disabled")) === "true", "the download control isn't aria-disabled before the file is complete");
		check((await downloadLink.getAttribute("href")) === null, "the pending download control already has a link target");
		await page.locator('[aria-label="Video player"]').hover();
		await downloadLink.hover();
		await page.getByRole("tooltip").waitFor({ timeout: 5_000 });
		const tooltip = (await page.getByRole("tooltip").first().innerText()).trim();
		check(/^Available when fully downloaded · \d{1,3} %$/.test(tooltip), `the pending download tooltip: ${tooltip}`);
		check((await page.getByRole("button", { name: "Search another magnet" }).count()) === 0, "the player page still has the search button");
		check((await page.locator('[aria-label="Video player"] [role="tooltip"]').count()) === 1, "the download tooltip isn't portaled into the player frame");
		await page.mouse.move(2, 2);
		await page.getByRole("tooltip").waitFor({ state: "hidden", timeout: 5_000 });
		await downloadLink.focus();
		await page.keyboard.press("Shift+Tab");
		await page.keyboard.press("Tab");
		check((await downloadLink.evaluate((el) => el === el.ownerDocument.activeElement)), "the pending download control can't be focused with the keyboard");
		await page.getByRole("tooltip").waitFor({ timeout: 5_000 });
		await downloadLink.blur();
		const before = await percent(page);
		const from = (await state(page)).time;
		for (let i = 0; i < SKIPS; i++) await page.keyboard.press("ArrowRight");
		const target = Math.min(DURATION_S - 4, from + SKIPS * 10);
		const seekedAt = Date.now();
		await new Promise((r) => setTimeout(r, 1_000));
		const cdp = await context.newCDPSession(page);
		await cdp.send("ServiceWorker.enable");
		await cdp.send("ServiceWorker.stopAllWorkers");
		await waitUntil(async () => (await state(page)).time >= target + 2, 90_000, `playback didn't resume past ${target + 2} s after the seek`);
		const after = await state(page);
		check(!after.paused && after.error === null, `after the seek: ${JSON.stringify(after)}`);
		check(before < (100 * target) / DURATION_S - 10, `the seek target was probably recovered already (${before}% at the seek, target ${target} s)`);
		const resumeMs = Date.now() - seekedAt;
		const resumes = ((await region.getAttribute("data-buffered")) ?? "").split(" ").filter((h) => h.startsWith("resume:"));
		check(resumes.length >= 1 && resumes.every((h) => h === "resume:end" || Number(h.slice(7)) >= 4.9), `resume holds: ${resumes.join(" ")}`);
		const bitrate = Math.round(torrent.totalLength / DURATION_S);
		const windowLine = page.getByTestId("playback-window");
		await waitUntil(async () => Number(await windowLine.getAttribute("data-bitrate")) > 0, 10_000, "the bitrate never reached the recovery");
		const windowBytes = Number(await windowLine.getAttribute("data-window-bytes"));
		check(Math.abs(windowBytes - 30 * bitrate) <= 30 * bitrate * 0.02, `window ${windowBytes} B, expected about ${30 * bitrate} B (30 s at ${bitrate} B/s)`);

		const partial = streamed.filter((r) => r.status === 206);
		check(partial.length >= 2, `expected range responses, got ${JSON.stringify(streamed)}`);
		for (const r of partial) {
			check(r.ranges === "bytes" && r.type === "video/mp4" && /^bytes \d+-\d+\/\d+$/.test(r.contentRange ?? ""), `a 206 without its headers: ${JSON.stringify(r)}`);
		}
		await page.getByText("· complete", { exact: false }).waitFor({ timeout: 120_000 });
		const polled = await watcher.stop();
		check(polled.length >= 20, `only ${polled.length} height samples of the progress block from the first snapshot to complete`);
		const spread = Math.max(...polled) - Math.min(...polled);
		check(spread <= 0.5, `the progress block's height changed at ${DESKTOP.width}x${DESKTOP.height}: ${Math.min(...polled)} to ${Math.max(...polled)} px over ${polled.length} samples`);
		await page.waitForFunction(() => (globalThis as unknown as { __line: LineSample[] }).__line.some((l) => l.percent === "100.0"), undefined, { timeout: 5_000 });
		const line = await page.evaluate(() => (globalThis as unknown as { __line: LineSample[] }).__line);
		check(new Set(line.map((l) => l.percent.length)).size >= 3, `the percent was seen only as ${line.map((l) => l.percent).join(" ")}`);
		check(line.every((l) => Math.abs(l.percentLeft) <= 0.5), `the percent left the video's left edge: ${JSON.stringify(line.filter((l) => Math.abs(l.percentLeft) > 0.5))}`);
		const speedLefts = line.map((l) => l.speedLeft);
		check(Math.max(...speedLefts) - Math.min(...speedLefts) <= 0.5, `the speed moved as the percent grew: ${JSON.stringify(line)}`);
		mobile.push({ when: "complete", height: await blockHeightAt(page, MOBILE) });
		check(mobile.every((h) => h.height > 0 && Math.abs(h.height - mobile[0].height) <= 0.5), `the progress block's height changed at ${MOBILE.width}x${MOBILE.height}: ${mobile.map((h) => `${h.when} ${h.height}`).join(", ")}`);
		const tag = page.locator('[data-testid="progress-block"] [data-testid="progress-headline"] [data-testid="speed-tag"]');
		await page.locator('[data-testid="speed-tag"][data-state="complete"]').waitFor({ timeout: 5_000 });
		const tags = await tagLog(page);
		const rated = tags.filter((t) => t.state === "rate");
		const greenAt = tags.findIndex((t) => t.state === "rate" && t.level >= 0.6);
		const completeAt = tags.findIndex((t) => t.state === "complete");
		check(greenAt >= 0 && greenAt < completeAt, `the tag never went green before complete: ${JSON.stringify(tags)}`);
		check(tags.at(-1)?.state === "complete" && tags.at(-1)?.level === 1, `the tag at the end: ${JSON.stringify(tags.at(-1))}`);
		check((await tag.count()) === 1, "the speed tag isn't on line 1 of the progress block");
		check((await tag.innerText()).trim() === "Complete", `the complete tag reads ${await tag.innerText()}`);
		const tagBesides = await tagPlacement(page);
		await page.setViewportSize(MOBILE);
		await new Promise((r) => setTimeout(r, 300));
		const tagMobile = await tagPlacement(page);
		await page.setViewportSize(DESKTOP);
		check(tagBesides === "right", `at ${DESKTOP.width}x${DESKTOP.height} the tag is ${tagBesides} of the percent`);
		check(tagMobile === "right", `at ${MOBILE.width}x${MOBILE.height} the tag is ${tagMobile} of the percent`);
		const tagSummary = `tag: ${rated.length} rate samples, highest level ${Math.max(...rated.map((t) => t.level)).toFixed(2)} (ratio ${Math.max(...rated.map((t) => t.ratio)).toFixed(2)}), then complete`;

		const ih = torrent.infoHashHex;
		const size = torrent.totalLength;
		const answers = await page.evaluate(
			async ({ ih, size }) => {
				const w = globalThis as unknown as Win;
				const hex = async (b: ArrayBuffer) => [...new Uint8Array(await w.crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
				const url = `/stream/${ih}/0`;
				const full = await w.fetch(url);
				const fullBody = await full.arrayBuffer();
				const range = await w.fetch(url, { headers: { Range: "bytes=100-199" } });
				const rangeBody = new Uint8Array(await range.arrayBuffer());
				const past = await w.fetch(url, { headers: { Range: `bytes=${size}-` } });
				const head = await w.fetch(`${url}?download=1`, { method: "HEAD" });
				const status = async (u: string) => (await w.fetch(u)).status;
				return {
					full: { status: full.status, length: fullBody.byteLength, sha: await hex(fullBody), type: full.headers.get("content-type"), nosniff: full.headers.get("x-content-type-options") },
					range: { status: range.status, contentRange: range.headers.get("content-range"), bytes: [...rangeBody.slice(0, 4)], length: rangeBody.length },
					past: { status: past.status, contentRange: past.headers.get("content-range") },
					disposition: head.headers.get("content-disposition"),
					invalidHash: await status(`/stream/${ih.slice(0, 39)}x/0`),
					shortHash: await status(`/stream/${ih.slice(2)}/0`),
					badIndex: await status(`/stream/${ih}/x1`),
					notOpen: await status(`/stream/${ih}/1`),
					otherTorrent: await status(`/stream/${"ab".repeat(20)}/0`),
				};
			},
			{ ih, size },
		);
		check(answers.full.status === 200 && answers.full.length === size && answers.full.sha === sha, `200: ${JSON.stringify(answers.full)}`);
		check(answers.full.type === "video/mp4" && answers.full.nosniff === "nosniff", `200 headers: ${JSON.stringify(answers.full)}`);
		check(
			answers.range.status === 206 && answers.range.contentRange === `bytes 100-199/${size}` && answers.range.length === 100 && answers.range.bytes.join() === [...content.slice(100, 104)].join(),
			`206: ${JSON.stringify(answers.range)}`,
		);
		check(answers.past.status === 416 && answers.past.contentRange === `bytes */${size}`, `416: ${JSON.stringify(answers.past)}`);
		check(answers.disposition === `attachment; filename="clip.mp4"; filename*=UTF-8''clip.mp4`, `download disposition: ${answers.disposition}`);
		for (const k of ["invalidHash", "shortHash", "badIndex", "notOpen", "otherTorrent"] as const) check(answers[k] === 404, `${k}: ${answers[k]}, expected 404`);

		await waitUntil(
			async () => {
				await region.hover();
				return (await downloadLink.getAttribute("aria-disabled")) === null && (await downloadLink.getAttribute("href")) === `/stream/${ih}/0?download=1`;
			},
			10_000,
			"the download control never became enabled",
		);
		await region.hover();
		const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), downloadLink.click()]);
		const failure = await download.failure();
		check(failure === null, `download failed: ${failure}`);
		const saved = failure ? null : await download.path();
		const savedSha = saved ? createHash("sha256").update(readFileSync(saved)).digest("hex") : "";
		check(download.suggestedFilename() === "clip.mp4", `download named ${download.suggestedFilename()}`);
		check(savedSha === sha, "the downloaded file differs from the video");
		await downloadLink.dispatchEvent("click");
		await downloadLink.dispatchEvent("click");
		check((await page.locator('iframe[hidden][src^="/stream/"]').count()) <= 1, "pressing Download again started another save");
		console.log(`stream: subtitles from a piece shared with the video: ${await subtitleChecks(browser, PAGE, content, (addrs) => (peers = addrs))}`);
		const slow = await startFakePeer({ torrent, blockGapMs: 50 });
		peers = [slow.addr];
		try {
			const speed = await speedChecks(browser, PAGE, torrent.magnet, Math.round(torrent.totalLength / DURATION_S));
			console.log(`stream: playback speed ${speed}`);
		} finally {
			await slow.close();
		}
		await browser.close();
		check(foreign.length === 0, `requests outside the site and its services: ${[...new Set(foreign)].join(" ")}`);
		console.log(
			`stream: native <video> over /stream/ playing ${startMs} ms after the paste (${startHold}), ${partial.length} range responses, seek from ${from.toFixed(1)} s to ${target.toFixed(1)} s at ${before.toFixed(1)}% recovered resumed in ${resumeMs} ms (${resumes.join(" ")}), window ${windowBytes} B, progress block ${polled[0]} px at ${DESKTOP.width}x${DESKTOP.height} (${polled.length} polls) and ${mobile[0].height} px at ${MOBILE.width}x${MOBILE.height} from the first snapshot to complete; 200/206/416/404 and download ok; ${tagSummary}`,
		);
	} finally {
		await peer.close();
		await stub.close();
		site?.close();
		if (siteDir) rmSync(siteDir, { recursive: true, force: true });
		await dev?.stop();
	}
}

const DESKTOP = { width: 1280, height: 720 };
const MOBILE = { width: 375, height: 667 };

type TagSample = { state: string; level: number; ratio: number; escalation: string; at: number };

function watchTag(): void {
	type El = { getAttribute(n: string): string | null };
	const w = globalThis as unknown as {
		__tagLog: TagSample[];
		document: { body: unknown; querySelector(s: string): El | null };
		MutationObserver: new (cb: () => void) => { observe(node: unknown, opts: object): void };
	};
	w.__tagLog = [];
	const record = () => {
		const el = w.document.querySelector('[data-testid="speed-tag"]');
		if (!el) return;
		const t = { state: el.getAttribute("data-state") ?? "", level: Number(el.getAttribute("data-level")), ratio: Number(el.getAttribute("data-ratio") || Number.NaN), escalation: el.getAttribute("data-escalation") ?? "", at: Date.now() };
		const last = w.__tagLog.at(-1);
		if (!last || JSON.stringify({ ...last, at: 0 }) !== JSON.stringify({ ...t, at: 0 })) w.__tagLog.push(t);
	};
	new w.MutationObserver(record).observe(w.document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state", "data-level", "data-ratio", "data-escalation"] });
	record();
}

type LineSample = { percent: string; percentLeft: number; speedLeft: number };

/** Keeps, for each width the percent takes ("—", "0.0", "10.0", "100.0"), where it and the speed start, from the video's left edge. */
function watchLine(viewportWidth: number): void {
	type Box = { left: number };
	type Node = { textContent: string | null };
	type El = Node & { getBoundingClientRect(): Box; querySelector(s: string): El | null };
	const w = globalThis as unknown as {
		__line: LineSample[];
		innerWidth: number;
		document: {
			querySelector(s: string): El | null;
			createTreeWalker(root: El, show: number): { nextNode(): Node | null };
			createRange(): { setStart(n: Node, at: number): void; setEnd(n: Node, at: number): void; getBoundingClientRect(): Box };
		};
		requestAnimationFrame(f: () => void): void;
	};
	w.__line = [];
	const sample = () => {
		w.requestAnimationFrame(sample);
		const text = w.document.querySelector('[data-testid="progress-headline"] p');
		const speed = text?.querySelector('[data-testid="speed-tag"]');
		const frame = w.document.querySelector(".aspect-video");
		if (!text || !speed || !frame || w.innerWidth !== viewportWidth) return;
		const nodes = w.document.createTreeWalker(text, 4);
		let first = nodes.nextNode();
		while (first && !/\S/.test(first.textContent ?? "")) first = nodes.nextNode();
		const percent = /[\d.]+|—/.exec(first?.textContent ?? "");
		if (!first || !percent) return;
		const range = w.document.createRange();
		range.setStart(first, percent.index);
		range.setEnd(first, percent.index + percent[0].length);
		const edge = frame.getBoundingClientRect().left;
		const now = { percent: percent[0], percentLeft: range.getBoundingClientRect().left - edge, speedLeft: speed.getBoundingClientRect().left - edge };
		const same = w.__line.some((l) => l.percent.length === now.percent.length && l.percentLeft === now.percentLeft && l.speedLeft === now.speedLeft);
		if (!same) w.__line.push(now);
	};
	sample();
}

async function tagLog(page: Page): Promise<TagSample[]> {
	return page.evaluate(() => (globalThis as unknown as { __tagLog?: TagSample[] }).__tagLog ?? []);
}

async function tagPlacement(page: Page): Promise<string> {
	const line = page.getByTestId("progress-headline");
	const word = line.getByText("recovered", { exact: true });
	const speed = line.getByTestId("speed-tag");
	const r = await word.boundingBox();
	const t = await speed.boundingBox();
	if (!r || !t) return "missing";
	type Styled = { ownerDocument: { defaultView: { getComputedStyle(e: unknown): { fontSize: string; color: string } } } };
	const look = (el: unknown) => {
		const c = (el as Styled).ownerDocument.defaultView.getComputedStyle(el);
		return `${c.fontSize} ${c.color}`;
	};
	const [wordLook, speedLook] = [await word.evaluate(look), await speed.evaluate(look)];
	if (wordLook !== speedLook) return `styled differently (${speedLook} vs ${wordLook})`;
	// Same font size, so the same baseline means the same vertical centre (the speed's box is taller only by its line-height).
	if (t.x >= r.x + r.width && Math.abs(t.y + t.height / 2 - (r.y + r.height / 2)) <= 1) return "right";
	return `elsewhere (${JSON.stringify(t)} vs ${JSON.stringify(r)})`;
}

async function blockHeight(page: Page): Promise<number> {
	return (await page.getByTestId("progress-block").boundingBox())?.height ?? -1;
}

function watchBlockHeight(page: Page): { pause(): void; resume(): void; stop(): Promise<number[]> } {
	const heights: number[] = [];
	let epoch = 0;
	let paused = false;
	let running = true;
	const loop = (async () => {
		while (running) {
			const started = epoch;
			const height = await blockHeight(page).catch(() => -1);
			if (!paused && epoch === started && running && height > 0) heights.push(height);
			await new Promise((r) => setTimeout(r, 200));
		}
	})();
	return {
		pause: () => {
			paused = true;
			epoch++;
		},
		resume: () => {
			paused = false;
			epoch++;
		},
		stop: async () => {
			running = false;
			await loop;
			return heights;
		},
	};
}

async function blockHeightAt(page: Page, size: { width: number; height: number }, watcher?: { pause(): void; resume(): void }): Promise<number> {
	const before = page.viewportSize() ?? DESKTOP;
	watcher?.pause();
	await page.setViewportSize(size);
	await new Promise((r) => setTimeout(r, 1_200));
	const height = await blockHeight(page);
	await page.setViewportSize(before);
	await new Promise((r) => setTimeout(r, 300));
	watcher?.resume();
	return height;
}

async function state(page: Page): Promise<{ time: number; paused: boolean; error: number | null; ready: number }> {
	return page.evaluate(() => {
		const v = (globalThis as unknown as Win).document.querySelector('video[src^="/stream/"]');
		return { time: v?.currentTime ?? 0, paused: v?.paused ?? true, error: v?.error?.code ?? null, ready: v?.readyState ?? -1 };
	});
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

/** The subtitle file ends in the video's last piece, which the session has verified once the video is complete. */
async function subtitleChecks(browser: Browser, pageUrl: string, content: Uint8Array, serve: (peers: string[]) => void): Promise<string> {
	const LIMIT_MS = 15_000;
	type Cues = { document: { querySelector(s: string): { textTracks: Iterable<{ mode: string; cues: ArrayLike<{ text: string }> | null }> } | null } };
	const shared = async (line: string) => {
		const text = new TextEncoder().encode(`1\n00:00:00,000 --> 00:00:39,000\n${line}\n`);
		const both = new Uint8Array(content.length + text.length);
		both.set(content);
		both.set(text, content.length);
		const files = [
			{ path: ["film.mp4"], length: content.length },
			{ path: ["film.srt"], length: text.length },
		];
		const torrent = makeTorrent({ name: line, content: both, files, pieceLength: 256 * 1024 });
		check(content.length % torrent.pieceLength !== 0 && Math.floor(content.length / torrent.pieceLength) === torrent.pieceCount - 1, "the subtitle file doesn't share its piece with the video");
		return { line, torrent, peer: await startFakePeer({ torrent }) };
	};
	const [saved, unsaved] = await Promise.all([shared("saved with no peer left"), shared("not saved")]);
	serve([saved.peer.addr, unsaved.peer.addr]);
	const show = async ({ line, torrent, peer }: Awaited<ReturnType<typeof shared>>, keeps: boolean): Promise<string> => {
		const context = await browser.newContext({ viewport: DESKTOP });
		try {
			if (!keeps) await context.addInitScript(() => void delete (globalThis as unknown as { StorageManager: { prototype: { getDirectory?: unknown } } }).StorageManager.prototype.getDirectory);
			const page = await context.newPage();
			await page.goto(pageUrl, { waitUntil: "domcontentloaded" });
			await waitUntil(() => page.evaluate(() => (globalThis as unknown as Win).navigator.serviceWorker.controller !== null), 10_000, "subtitles: the streaming worker never took control");
			const box = page.locator('textarea[aria-label="Magnet link"]');
			await box.waitFor({ timeout: 30_000 });
			await box.click();
			await page.keyboard.insertText(torrent.magnet);
			await page.locator('button[aria-label="Search"]').click();
			await page.getByText("· complete", { exact: false }).waitFor({ timeout: 60_000 });
			if (keeps) await peer.close();
			await page.locator('[aria-label="Video player"]').hover();
			await page.locator('button[aria-label^="Subtitles ("]').click({ timeout: 10_000 });
			const from = Date.now();
			await page.getByRole("menuitemradio", { name: /film/ }).click({ timeout: 10_000 });
			const cues = () =>
				page.evaluate(() => {
					const video = (globalThis as unknown as Cues).document.querySelector('video[src^="/stream/"]');
					return [...(video?.textTracks ?? [])].filter((t) => t.mode === "showing").flatMap((t) => Array.from(t.cues ?? [], (c) => c.text));
				});
			await waitUntil(async () => (await cues()).join() === line, LIMIT_MS, `subtitles (${line}): not shown in ${LIMIT_MS / 1000} s`);
			return `${line} in ${Date.now() - from} ms`;
		} finally {
			await context.close();
		}
	};
	try {
		return (await Promise.all([show(saved, true), show(unsaved, false)])).join(", ");
	} finally {
		await Promise.all([saved.peer.close().catch(() => {}), unsaved.peer.close()]);
	}
}

async function speedChecks(browser: Browser, pageUrl: string, magnet: string, bitrate: number): Promise<string> {
	type RateVideo = { playbackRate: number; defaultPlaybackRate: number; preservesPitch: boolean; currentTime: number };
	type RateWin = {
		document: { querySelector(s: string): RateVideo | null; activeElement: { tagName: string } | null; fullscreenElement: unknown; exitFullscreen(): Promise<void> };
		sessionStorage: { getItem(k: string): string | null };
	};
	const flag = process.argv.indexOf("--speed-screenshots");
	const shots = flag > 0 ? process.argv[flag + 1] : undefined;
	if (shots) mkdirSync(shots, { recursive: true });
	const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
	const page = await context.newPage();
	const shoot = async (name: string) => {
		if (shots) await page.waitForTimeout(400).then(() => page.screenshot({ path: join(shots, name) }));
	};
	try {
		await page.goto(pageUrl, { waitUntil: "domcontentloaded" });
		await waitUntil(() => page.evaluate(() => (globalThis as unknown as Win).navigator.serviceWorker.controller !== null), 10_000, "speed: the streaming worker never took control");
		const box = page.locator('textarea[aria-label="Magnet link"]');
		await box.waitFor({ timeout: 30_000 });
		await box.click();
		await page.keyboard.insertText(magnet);
		await page.locator('button[aria-label="Search"]').click();
		const region = page.locator('[aria-label="Video player"]');
		await page.locator('video[src^="/stream/"]').waitFor({ state: "attached", timeout: 60_000 });
		const media = () =>
			page.evaluate(() => {
				const w = globalThis as unknown as RateWin;
				const v = w.document.querySelector('video[src^="/stream/"]');
				return { rate: v?.playbackRate ?? 0, defaultRate: v?.defaultPlaybackRate ?? 0, pitch: v?.preservesPitch ?? false, time: v?.currentTime ?? 0, kept: w.sessionStorage.getItem("mw-playback-rate") };
			});
		const focused = () => page.evaluate(() => (globalThis as unknown as RateWin).document.activeElement?.tagName ?? "none");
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
			check(ok, `speed ${rate}×: ${last}, expected the window ${30 * bitrate * rate} B at ${bitrate * rate} B/s`);
			windows.push(`${rate}×: ${last}`);
		};
		const atRate = async (rate: number, how: string) => {
			const m = await media();
			check(m.rate === rate && m.defaultRate === rate && m.pitch, `speed after ${how}: ${JSON.stringify(m)}, expected ${rate}× with the pitch kept`);
			check(m.kept === String(rate), `speed after ${how}: sessionStorage has ${m.kept}`);
			check((await region.getAttribute("data-rate")) === String(rate), `speed after ${how}: the player reports ${await region.getAttribute("data-rate")}`);
		};
		const inFrame = async (where: string) => {
			const frameBox = await region.boundingBox();
			const menus = page.locator('[data-slot="dropdown-menu-content"], [data-slot="dropdown-menu-sub-content"]');
			for (let i = 0; i < (await menus.count()); i++) {
				const b = await menus.nth(i).boundingBox();
				const ok = !!frameBox && !!b && b.x >= frameBox.x - 1 && b.y >= frameBox.y - 1 && b.x + b.width <= frameBox.x + frameBox.width + 1 && b.y + b.height <= frameBox.y + frameBox.height + 1;
				check(ok, `${where}: a settings menu lies outside the player frame: ${JSON.stringify(b)} in ${JSON.stringify(frameBox)}`);
			}
		};
		const inViewport = async (where: string) => {
			const size = page.viewportSize();
			const menus = page.locator('[data-slot="dropdown-menu-content"]');
			for (let i = 0; i < (await menus.count()); i++) {
				const b = await menus.nth(i).boundingBox();
				const whole = await menus.nth(i).evaluate((el) => el.scrollHeight <= el.clientHeight + 1);
				const ok = !!size && !!b && whole && b.x >= -1 && b.y >= -1 && b.x + b.width <= size.width + 1 && b.y + b.height <= size.height + 1;
				check(ok, `${where}: the settings menu isn't whole in the viewport: ${JSON.stringify(b)} (scrolls: ${!whole})`);
			}
		};

		await windowAt(1, 40_000);
		check((await media()).rate === 1, "speed: not 1× at first");
		await page.keyboard.press("Shift+Period");
		await page.keyboard.press("Shift+Period");
		await atRate(1.5, "Shift+> twice");
		await windowAt(1.5);

		await region.hover();
		await page.getByRole("button", { name: "Settings" }).click();
		const speedRow = page.getByRole("menuitem", { name: /^Speed/ });
		check((await speedRow.innerText()).replace(/\s+/g, " ").trim() === "Speed 1.5×", `the settings row reads ${await speedRow.innerText()}`);
		await speedRow.click();
		const panel = page.getByTestId("playback-speed");
		await panel.waitFor({ timeout: 5_000 });
		check((await page.locator('[aria-label="Video player"] [data-testid="playback-speed"]').count()) === 1, "the speed panel isn't inside the player frame");
		check((await page.getByRole("radio", { name: "1.5", exact: true }).getAttribute("aria-checked")) === "true", "preset 1.5 isn't highlighted at 1.5×");
		await page.getByRole("radio", { name: "3", exact: true }).click();
		await atRate(3, "the preset 3");
		await windowAt(3);
		check((await page.getByTestId("playback-speed-value").innerText()).trim() === "3×", `the panel shows ${await page.getByTestId("playback-speed-value").innerText()}`);
		check((await page.getByRole("button", { name: "Faster" }).isDisabled()) && !(await page.getByRole("button", { name: "Slower" }).isDisabled()), "+ isn't disabled at 3× (or − is)");
		await inFrame("1920x1080");
		await shoot("speed-panel-1920x1080.png");
		await page.locator('[data-testid="playback-speed"] [role="slider"]').focus();
		await page.keyboard.press("ArrowLeft");
		await atRate(2.95, "← on the slider");
		check((await page.getByRole("radio", { name: "3", exact: true }).getAttribute("aria-checked")) === "false", "preset 3 still highlighted at 2.95×");
		await page.getByRole("button", { name: "Faster" }).click();
		await atRate(3, "+ to 3×");
		check((await focused()) !== "BODY", "focus fell to the page when + reached 3×");
		await page.getByRole("menuitem", { name: "Back to settings" }).click();
		await panel.waitFor({ state: "detached", timeout: 5_000 });
		check((await speedRow.evaluate((el) => el === el.ownerDocument.activeElement)), "Back didn't focus the Speed row");
		await page.keyboard.press("Escape");
		await speedRow.waitFor({ state: "detached", timeout: 5_000 });

		await page.setViewportSize({ width: 375, height: 667 });
		await region.hover();
		await page.getByRole("button", { name: "Settings" }).click();
		await speedRow.click();
		await panel.waitFor({ timeout: 5_000 });
		check((await speedRow.count()) === 0, "on mobile the speed panel didn't replace the list");
		await page.getByRole("radio", { name: "2", exact: true }).click();
		await atRate(2, "the preset 2 on mobile");
		await inViewport("375x667");
		await shoot("speed-panel-375x667.png");
		await page.getByRole("menuitem", { name: "Back to settings" }).click();
		await speedRow.waitFor({ timeout: 5_000 });
		check((await speedRow.innerText()).replace(/\s+/g, " ").trim() === "Speed 2×", "the back row doesn't lead to the list with 2×");
		check((await speedRow.evaluate((el) => el === el.ownerDocument.activeElement)), "Back didn't focus the Speed row on mobile");
		await page.keyboard.press("Escape");
		await page.setViewportSize({ width: 1920, height: 1080 });

		await page.mouse.move(5, 5);
		await page.keyboard.press("f");
		await waitUntil(() => page.evaluate(() => (globalThis as unknown as RateWin).document.fullscreenElement !== null), 5_000, "speed: full screen didn't start");
		await region.hover();
		await page.getByRole("button", { name: "Settings" }).click();
		await speedRow.click();
		await panel.waitFor({ timeout: 5_000 });
		await inFrame("full screen");
		await shoot("speed-panel-fullscreen-1920x1080.png");
		await page.keyboard.press("Escape");
		await page.evaluate(() => (globalThis as unknown as RateWin).document.exitFullscreen());

		await region.hover();
		await page.locator('button.size-16[aria-label="Play"]').click();
		await waitUntil(async () => (await media()).time > 1, 60_000, "speed: the native player never played");
		await atRate(2, "the first play");
		const before = (await media()).time;
		await page.keyboard.press("ArrowRight");
		await waitUntil(async () => (await media()).time >= before + 9, 10_000, "speed: the seek didn't happen");
		await atRate(2, "a seek");

		// Volume: the seek bar's look, and the level kept across a reload.
		type VolumeWin = {
			document: { querySelector(s: string): { volume: number } | null };
			localStorage: { getItem(k: string): string | null };
			getComputedStyle(el: unknown): { backgroundColor: string };
		};
		const volumeOf = () =>
			page.evaluate(() => {
				const w = globalThis as unknown as VolumeWin;
				return { volume: w.document.querySelector('video[src^="/stream/"]')?.volume ?? -1, kept: w.localStorage.getItem("mw-volume") };
			});
		await region.hover();
		const fills = await page.evaluate(() => {
			const w = globalThis as unknown as VolumeWin;
			const bg = (s: string) => {
				const el = w.document.querySelector(s);
				return el ? w.getComputedStyle(el).backgroundColor : "none";
			};
			return { range: bg('[data-testid="volume"] [data-slot="slider-range"]'), thumb: bg('[data-testid="volume"] [data-slot="slider-thumb"]') };
		});
		check(fills.range === "rgb(255, 255, 255)" && fills.thumb === "rgb(255, 255, 255)", `the volume slider isn't white like the seek bar: ${JSON.stringify(fills)}`);
		check((await volumeOf()).volume === 1, "volume: not 1 at first");
		await page.locator('[data-testid="volume"] [role="slider"]').focus();
		for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowLeft");
		const lowered = await volumeOf();
		check(Math.abs(lowered.volume - 0.7) < 1e-9 && lowered.kept === "0.7", `volume after ← ×6: ${JSON.stringify(lowered)}, expected 0.7 kept`);
		await page.goto(pageUrl, { waitUntil: "domcontentloaded" });
		await box.waitFor({ timeout: 30_000 });
		await box.click();
		await page.keyboard.insertText(magnet);
		await page.locator('button[aria-label="Search"]').click();
		await page.locator('video[src^="/stream/"]').waitFor({ state: "attached", timeout: 60_000 });
		await waitUntil(async () => Math.abs((await volumeOf()).volume - 0.7) < 1e-9, 10_000, `volume after a reload: ${JSON.stringify(await volumeOf())}, expected 0.7`);
		return windows.join(", ");
	} finally {
		await context.close();
	}
}
