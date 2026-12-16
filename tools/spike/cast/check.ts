// What can be checked of the Cast spike without a Cast device (U4-01,
// docs/decisions/cast.md › How the evidence was gathered). Throw-away, not
// shipped.
//
//   node tools/spike/cast/check.ts [--out results.json] [--keep-media <dir>]
//
// The run of 2026-12-15 is tools/spike/cast/results/check.json. It runs
// the spike pages in headless Chromium (CHROMIUM_PATH, else the system's)
// with Media Router left on. Playwright turns Media Router off by default,
// so Chromium is started here and driven over CDP.
//
// 0. the response headers of the Cast SDK scripts (CORP), fetched from Node;
// 1. isolation: the pages get the site's COOP/COEP (crossOriginIsolated);
// 2. the Cast Web Sender SDK in an isolated and a non-isolated page: does it
//    load, which scripts, any COEP block, what __onGCastApiAvailable says;
//    the CAF receiver SDK in the isolated receiver page, off a device;
// 3. the Remote Playback API on a <video> over the spike's service worker,
//    over a plain URL and over MSE: availability and what prompt() does;
//    again in a second Chromium with the Media Router features forced on;
// 4. MSE: which test files append (whole file, 1 MiB at a time);
// 5. B without Cast (`?loopback=1`): sender and receiver in two tabs,
//    WebRTC data channel, receiver playing through its service worker and
//    through MSE, a seek to 90 %, a throughput run.
//
// Needs ffmpeg (test media) and network access to www.gstatic.com. Prints
// a JSON summary (no addresses: candidate types only).

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { makeMedia } from "./media.ts";
import { parseHeadersFile, siteHeaders, startServer, PUBLIC_DIR } from "./server.ts";

type Json = Record<string, unknown>;
interface Launched {
	browser: Browser;
	child: ChildProcess;
}

const FORCED_FLAGS = "--enable-features=MediaRouter,DialMediaRouteProvider,CastMediaRouteProvider,MediaRemotingWithoutFullscreen";

function findChromium(): string {
	const found = [process.env.CHROMIUM_PATH, "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find((p) => p && existsSync(p));
	if (!found) throw new Error("no Chromium: set CHROMIUM_PATH");
	return found;
}

/** Chromium with its default features (Media Router on), driven over CDP. Killed if it can't be reached. */
async function launch(profile: string, extra: string[] = []): Promise<Launched> {
	const child = spawn(findChromium(), [
		"--headless",
		"--remote-debugging-port=0",
		`--user-data-dir=${profile}`,
		"--no-first-run",
		"--no-default-browser-check",
		"--no-sandbox",
		"--disable-dev-shm-usage",
		"--autoplay-policy=no-user-gesture-required",
		...extra,
		"about:blank",
	], { stdio: ["ignore", "ignore", "pipe"] });
	try {
		const ws = await new Promise<string>((ok, fail) => {
			let text = "";
			const timer = setTimeout(() => fail(new Error("Chromium did not print its DevTools URL")), 20000);
			const onData = (chunk: Buffer) => {
				text += chunk.toString();
				const m = /DevTools listening on (ws:\/\/\S+)/.exec(text);
				if (!m) return;
				clearTimeout(timer);
				// Found: stop collecting, but keep draining stderr so Chromium never blocks on a full pipe.
				child.stderr!.off("data", onData);
				child.stderr!.resume();
				text = "";
				ok(m[1]!);
			};
			child.stderr!.on("data", onData);
			child.once("error", (e) => {
				clearTimeout(timer);
				fail(e);
			});
			child.once("exit", (code) => {
				clearTimeout(timer);
				fail(new Error(`Chromium exited (${code})`));
			});
		});
		return { browser: await chromium.connectOverCDP(ws), child };
	} catch (e) {
		child.kill();
		throw e;
	}
}

async function shut(launched: Launched | null): Promise<void> {
	if (!launched) return;
	await launched.browser.close().catch(() => {});
	launched.child.kill();
}

async function spike(page: Page): Promise<Json> {
	return (await page.evaluate("JSON.parse(JSON.stringify(window.__spike?.results ?? null))")) as Json;
}

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 20000): Promise<T> {
	const t0 = Date.now();
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() - t0 > timeoutMs) throw new Error(`timed out: ${what}`);
		await new Promise((r) => setTimeout(r, 200));
	}
}

/** Requests of the page: what was fetched from gstatic, and what failed (with Chromium's reason). */
function watchRequests(page: Page): { gstatic: Json[]; failed: Json[]; console: string[] } {
	const out = { gstatic: [] as Json[], failed: [] as Json[], console: [] as string[] };
	page.on("response", (r) => {
		const url = new URL(r.url());
		if (url.hostname.endsWith("gstatic.com")) out.gstatic.push({ path: url.pathname, status: r.status(), corp: r.headers()["cross-origin-resource-policy"] ?? null });
	});
	page.on("requestfailed", (r) => {
		const url = new URL(r.url());
		out.failed.push({ host: url.protocol === "chrome-extension:" ? "chrome-extension" : url.hostname, path: url.pathname, error: r.failure()?.errorText ?? null });
	});
	page.on("console", (m) => {
		if (m.type() === "error" || m.type() === "warning") out.console.push(m.text().slice(0, 300));
	});
	return out;
}

/** 0 · The Cast SDK scripts' response headers, as Chromium would get them (CORP decides under COEP). */
async function sdkHeaders(chromeMajor: string): Promise<Json[]> {
	const urls = [
		"https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1",
		"https://www.gstatic.com/cast/sdk/libs/sender/1.0/cast_framework.js",
		`https://www.gstatic.com/eureka/clank/${chromeMajor}/cast_sender.js`,
		"https://www.gstatic.com/eureka/clank/cast_sender.js",
		"https://www.gstatic.com/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js",
	];
	const out: Json[] = [];
	for (const url of urls) {
		try {
			const r = await fetch(url);
			await r.arrayBuffer();
			out.push({ path: new URL(url).pathname, status: r.status, corp: r.headers.get("cross-origin-resource-policy"), contentType: r.headers.get("content-type") });
		} catch (e) {
			out.push({ path: new URL(url).pathname, error: e instanceof Error ? e.message : String(e) });
		}
	}
	return out;
}

/** 3 · Remote Playback on the A page: service-worker URL, plain URL, MSE. */
async function remotePlayback(context: BrowserContext, base: string, mediaDir: string): Promise<Json> {
	const rp: Json = {};
	const page = await context.newPage();
	await page.goto(`${base}/remote-playback.html`);
	const outcome = async (label: string, kind: string) => {
		await waitFor(`${label}: availability`, async () => {
			const sources = ((await spike(page))?.sources ?? []) as Json[];
			const s = sources.at(-1);
			return s && s.kind === kind && s.availability !== null ? s : null;
		}, 20000).catch(() => null);
		await page.click("#prompt");
		const s = await waitFor(`${label}: prompt`, async () => {
			const last = (((await spike(page))?.sources ?? []) as Json[]).at(-1);
			return last && last.prompt ? last : null;
		}, 15000).catch(async () => (((await spike(page))?.sources ?? []) as Json[]).at(-1) ?? null);
		const playback = (await page.evaluate("({ time: video.currentTime, readyState: video.readyState, error: video.error && video.error.code, remote: video.remote ? video.remote.state : null })")) as Json;
		rp[label] = { availability: s?.availability ?? null, prompt: s?.prompt ?? "no answer within 15 s (a device picker may be open)", playback };
	};
	await page.setInputFiles("#file-sw", join(mediaDir, "h264-aac.mp4"));
	await page.evaluate("video.muted = true; video.play().catch(() => {})");
	await waitFor("SW video plays", async () => (await page.evaluate("video.currentTime > 1")) as boolean, 20000).catch(() => null);
	await outcome("serviceWorkerUrl", "service-worker");
	await page.selectOption("#media", "h264-aac.mp4");
	await page.click("#load-media");
	await page.evaluate("video.play().catch(() => {})");
	await outcome("plainUrl", "http-url");
	// Fragmented MP4: a source MSE takes (ffmpeg's VP9/Opus WebM doesn't, § 4).
	await page.fill("#mse-type", 'video/mp4; codecs="avc1.64001f, mp4a.40.2"');
	await page.setInputFiles("#file-mse", join(mediaDir, "h264-aac-frag.mp4"));
	await page.evaluate("video.play().catch(() => {})");
	await waitFor("MSE video plays", async () => (await page.evaluate("video.currentTime > 1")) as boolean, 20000).catch(() => null);
	await outcome("mse", "mse");
	const results = await spike(page);
	rp.environment = results?.environment ?? null;
	rp.codecs = results?.codecs ?? null;
	await page.close();
	return rp;
}

/** 4 · Each file appended whole to a SourceBuffer of its type: does MSE take it? */
async function mseProbe(context: BrowserContext, base: string): Promise<Json> {
	const cases: [string, string][] = [
		["vp9-opus.webm", 'video/webm; codecs="vp9, opus"'],
		["vp9-opus-zero.webm", 'video/webm; codecs="vp9, opus"'],
		["vp9-only.webm", 'video/webm; codecs="vp9"'],
		["opus-only.webm", 'audio/webm; codecs="opus"'],
		["h264-aac-frag.mp4", 'video/mp4; codecs="avc1.64001f, mp4a.40.2"'],
		["h264-aac.mp4", 'video/mp4; codecs="avc1.64001f, mp4a.40.2"'],
		["h264-aac.mkv", 'video/x-matroska; codecs="avc1.64001f, mp4a.40.2"'],
	];
	const page = await context.newPage();
	await page.goto(`${base}/index.html`);
	const out: Json = {};
	for (const [file, type] of cases) {
		out[file] = await page.evaluate(async ([url, type]) => {
			const result: Record<string, unknown> = { type, isTypeSupported: MediaSource.isTypeSupported(type) };
			const video = document.createElement("video");
			const ms = new MediaSource();
			video.src = URL.createObjectURL(ms);
			await new Promise((ok) => ms.addEventListener("sourceopen", ok, { once: true }));
			let sb: SourceBuffer;
			try {
				sb = ms.addSourceBuffer(type);
			} catch (e) {
				result.addSourceBuffer = String(e);
				return result;
			}
			const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
			try {
				for (let i = 0; i < bytes.length; i += 1 << 20) {
					sb.appendBuffer(bytes.subarray(i, i + (1 << 20)));
					await new Promise((ok, fail) => {
						sb.onupdateend = ok;
						sb.onerror = () => fail(new Error("SourceBuffer error"));
					});
				}
				result.appended = true;
				result.buffered = sb.buffered.length ? [sb.buffered.start(0), sb.buffered.end(sb.buffered.length - 1)] : null;
			} catch {
				await new Promise((ok) => setTimeout(ok, 100));
				result.appended = false;
				result.error = video.error ? video.error.message : "SourceBuffer error";
			}
			return result;
		}, [`${base}/media/${file}`, type] as const);
	}
	await page.close();
	return out;
}

/** 5 · B in loopback: receiver tab + sender tab, WebRTC, service-worker and MSE playback. */
async function loopback(context: BrowserContext, base: string, mediaDir: string): Promise<Json> {
	const loop: Json = {};
	const receiver = await context.newPage();
	await receiver.goto(`${base}/receiver.html?loopback=1`);
	const sender = await context.newPage();
	await sender.goto(`${base}/sender.html?loopback=1`);
	const runCase = async (label: string, mode: string, file: string, type: string) => {
		await sender.setInputFiles("#file", join(mediaDir, file));
		await sender.selectOption("#mode", mode);
		await sender.fill("#type", type);
		const before = (((await spike(sender))?.sessions ?? []) as Json[]).length;
		await sender.click("#start");
		const events = async () => ((((await spike(sender))?.sessions ?? []) as Json[])[before]?.events ?? []) as Json[];
		await waitFor(`${label}: playing`, async () => (await events()).find((e) => e.name === "playing" || e.name === "playback failed" || e.name === "media error"), 30000).catch(() => null);
		// 90 %: past what the receiver has (it buffers 30 s ahead), so MSE has to jump.
		await sender.evaluate("window.__spike.command({ t: 'cmd', cmd: 'seek', frac: 0.9 })");
		await waitFor(`${label}: seek`, async () => (await events()).find((e) => e.name === "seek"), 30000).catch(() => null);
		await sender.click("#throughput");
		await waitFor(`${label}: throughput`, async () => (await events()).find((e) => e.name === "throughput" || e.name === "throughput failed"), 60000).catch(() => null);
		const session = (((await spike(sender))?.sessions ?? []) as Json[])[before] ?? null;
		loop[label] = session
			? {
					connectMs: session.connectMs,
					pair: session.pair,
					events: ((session.events ?? []) as Json[]).filter((e) => ["connected", "playing", "seek", "throughput", "MSE jump", "playback failed", "media error", "throughput failed", "start failed"].includes(String(e.name))),
				}
			: null;
	};
	await runCase("serviceWorker-mp4", "sw", "h264-aac.mp4", 'video/mp4; codecs="avc1.64001f, mp4a.40.2"');
	await runCase("serviceWorker-webm", "sw", "vp9-opus.webm", 'video/webm; codecs="vp9, opus"');
	await runCase("serviceWorker-mkv", "sw", "h264-aac.mkv", 'video/x-matroska; codecs="avc1.64001f, mp4a.40.2"');
	await runCase("mse-webm", "mse", "vp9-opus.webm", 'video/webm; codecs="vp9, opus"');
	await runCase("mse-webm-zero", "mse", "vp9-opus-zero.webm", 'video/webm; codecs="vp9, opus"');
	await runCase("mse-fmp4", "mse", "h264-aac-frag.mp4", 'video/mp4; codecs="avc1.64001f, mp4a.40.2"');
	loop.receiverEnvironment = (await spike(receiver))?.environment ?? null;
	await sender.close();
	await receiver.close();
	return loop;
}

function remux(mediaDir: string, from: string, to: string, args: string[]): void {
	const out = join(mediaDir, to);
	if (existsSync(out)) return;
	const run = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", join(mediaDir, from), ...args, out]);
	if (run.status !== 0) throw new Error(`ffmpeg could not make ${to}`);
}

async function main(): Promise<void> {
	const { values } = parseArgs({ options: { out: { type: "string" }, "keep-media": { type: "string" } } });
	const work = mkdtempSync(join(tmpdir(), "cast-spike-check-"));
	const mediaDir = values["keep-media"] ?? join(work, "media");
	const summary: Json = { date: new Date().toISOString().slice(0, 10), chromium: null, headersMatch: null };
	let server: Awaited<ReturnType<typeof startServer>> | null = null;
	let primary: Launched | null = null;
	let forced: Launched | null = null;
	try {
		summary.media = makeMedia(mediaDir, { seconds: 40, size: "640x360", only: ["h264-aac.mp4", "vp9-opus.webm", "h264-aac-frag.mp4", "h264-aac.mkv"] });
		// ffmpeg's WebM starts Opus at -7 ms: the same file with timestamps from 0, and each track alone, to tell MSE strictness from damage.
		remux(mediaDir, "vp9-opus.webm", "vp9-opus-zero.webm", ["-c", "copy", "-avoid_negative_ts", "make_zero"]);
		remux(mediaDir, "vp9-opus.webm", "vp9-only.webm", ["-an", "-c", "copy"]);
		remux(mediaDir, "vp9-opus.webm", "opus-only.webm", ["-vn", "-c", "copy"]);
		server = await startServer({ port: 0, host: "127.0.0.1", mediaDir, quiet: true });
		const base = server.url;
		// The spike's own _headers (for static hosting) must say what the site's says.
		const spikeHeaders = parseHeadersFile(readFileSync(join(PUBLIC_DIR, "_headers"), "utf8")).get("/*");
		summary.siteHeaders = siteHeaders();
		summary.headersMatch = JSON.stringify(spikeHeaders) === JSON.stringify(siteHeaders());

		primary = await launch(join(work, "profile"));
		summary.chromium = primary.browser.version();
		summary.sdkHeaders = await sdkHeaders(String(summary.chromium).split(".")[0]!);
		const context = primary.browser.contexts()[0]!;

		// 1 · isolation
		const iso: Json = {};
		for (const q of ["", "?isolation=off"]) {
			const page = await context.newPage();
			await page.goto(`${base}/index.html${q}`);
			iso[q || "default"] = await page.evaluate("crossOriginIsolated");
			await page.close();
		}
		summary.isolation = iso;

		// 2 · Cast Web Sender SDK, isolated and not
		const sdk: Json = {};
		for (const q of ["", "?isolation=off"]) {
			const page = await context.newPage();
			const requests = watchRequests(page);
			await page.goto(`${base}/sender.html${q}`);
			const results = await waitFor("SDK callback", async () => (await spike(page))?.sdk as Json | null, 30000);
			sdk[q || "isolated"] = {
				crossOriginIsolated: await page.evaluate("crossOriginIsolated"),
				...results,
				castContext: await page.evaluate("typeof cast !== 'undefined' && cast.framework ? cast.framework.CastContext.getInstance().getCastState() : null").catch((e: unknown) => String(e)),
				requests,
			};
			await page.close();
		}
		summary.senderSdk = sdk;

		// 2b · the CAF receiver SDK in the (isolated) receiver page, off a Cast device
		{
			const page = await context.newPage();
			const requests = watchRequests(page);
			await page.goto(`${base}/receiver.html`);
			const statusText = await waitFor("receiver status", async () => {
				const text = await page.textContent("#status");
				return text && !text.includes("loading") ? text : null;
			}, 30000).catch(() => "still loading after 30 s");
			summary.receiverOffDevice = {
				crossOriginIsolated: await page.evaluate("crossOriginIsolated"),
				status: statusText,
				caf: await page.evaluate("typeof cast !== 'undefined' && !!cast.framework && typeof cast.framework.CastReceiverContext === 'function'"),
				requests,
			};
			await page.close();
		}

		// 3 · Remote Playback, default flags, then Media Router features forced on
		summary.remotePlayback = await remotePlayback(context, base, mediaDir);
		forced = await launch(join(work, "profile-forced"), [FORCED_FLAGS]);
		const forcedRp = await remotePlayback(forced.browser.contexts()[0]!, base, mediaDir);
		summary.remotePlaybackForcedFlags = { flags: FORCED_FLAGS, serviceWorkerUrl: forcedRp.serviceWorkerUrl, plainUrl: forcedRp.plainUrl, mse: forcedRp.mse };
		await shut(forced);
		forced = null;

		// 4 · MSE
		summary.mse = await mseProbe(context, base);

		// 5 · B in loopback
		summary.loopback = await loopback(context, base, mediaDir);
	} finally {
		await shut(forced);
		await shut(primary);
		await server?.close();
		if (!values["keep-media"]) rmSync(work, { recursive: true, force: true });
	}
	const text = JSON.stringify(summary, null, 2);
	if (values.out) {
		mkdirSync(dirname(values.out), { recursive: true });
		writeFileSync(values.out, text + "\n");
	}
	console.log(text);
}

main().catch((e: unknown) => {
	console.error(e instanceof Error ? (e.stack ?? e.message) : e);
	process.exit(1);
});
