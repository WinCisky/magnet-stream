// Swarms with few seeders in the browser (M4-06, docs/architecture.md
// §Chunk recovery › Swarms with few seeders):
//
// 1. A single seed that unchokes only after ~30 s: the page stays connected
//    and interested, waits it out (one connection, never dropped nor
//    redialled) and recovers the whole file.
// 2. A swarm whose only seed sits behind NAT (it only dials out, finding
//    peers through the magnet's tracker): with nobody delivering, the page
//    opens the VPS tunnel and asks it to join the swarm; the VPS gateway
//    announces itself to the tracker, the seed connects in, and the file
//    comes through the VPS. The seed is slower than the video (a real MP4):
//    the speed tag (design §5.4, U3-03) goes red, reflects the escalation
//    (its detail names the relay and the peer it brought), and reads
//    "Complete" once the file is.
//
//   chromium (system or CHROMIUM_PATH) + fake peers + fake tracker + /peers stub
//   + wrangler dev (primary) + the VPS gateway (escalation, inbound peers)
//   + the site's production build with short escalation thresholds
//
// 3. The diagnostics (menu and exported report) give the bytes of each
//    path: the late seed's session through Cloudflare, the NAT seed's
//    through the VPS (M4-08).
//
//   npm run e2e:few -w tools/e2e

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { makeTorrent, startFakePeer, type FakePeer, type FakeTorrent } from "@magnet-stream/fake-peer";
import { freePort, startFakeTracker, startPeersStub, startVpsGateway, startWranglerDev, type FakeTracker, type StubLine, type WranglerDev } from "@magnet-stream/harness";
import { spreadSamples } from "./mp4-spread.ts";
import { ROOT, buildSite, findChromium, serveSite, waitFor, type SiteGateway } from "./site.ts";

const FIXTURE = new URL("../fixtures/clip-vp9.mp4", import.meta.url);
/** A short threshold for the test (the default is 90 s). */
const ESCALATE_AFTER_S = 6;
/** The late seed unchokes after this long (an optimistic rotation is ~30 s). */
const UNCHOKE_DELAY_MS = 30_000;

const chromiumPath = findChromium();
if (!chromiumPath) {
	console.log("skip few-seeders e2e: no chromium (set CHROMIUM_PATH)");
	process.exit(process.env.REQUIRE_BROWSER_E2E ? 1 : 0);
}

let primary: WranglerDev | undefined;
let vps: WranglerDev | undefined;
let tracker: FakeTracker | undefined;
let site: Server | undefined;
let siteDir: string | undefined;
const peers: FakePeer[] = [];
let failed = false;

async function main(): Promise<void> {
	// 1. One seed, late to unchoke (random bytes: no bitrate, nothing to play).
	const late = makeTorrent({ seed: 640, name: "late.mkv", size: 4 * 1024 * 1024, pieceLength: 256 * 1024 });
	const lateSeed = await startFakePeer({ torrent: late, unchokeDelayMs: UNCHOKE_DELAY_MS });
	peers.push(lateSeed);

	// 2. A real 40 s MP4 (samples spread apart: ~16 MiB, ~420 kB/s), seeded
	// only from behind "NAT", at ~270 kB/s: slower than the video.
	tracker = await startFakeTracker();
	const content = spreadSamples(new Uint8Array(readFileSync(FIXTURE)), 16 * 1024);
	const clip = makeTorrent({ content, name: "clip.mp4", pieceLength: 256 * 1024 });
	const natSeed = await startFakePeer({ torrent: clip, listen: false, tracker: tracker.url, announceIntervalMs: 300, blockGapMs: 60 });
	peers.push(natSeed);
	check(natSeed.addr === "", "the NAT seed does not listen");
	const bitrate = clip.totalLength / 40;

	const stub = await startPeersStub(({ ih }): StubLine[] => {
		if (ih === late.infoHashHex) return [{ info: late.info }, { peer: lateSeed.addr, score: 0.8, alive: true, seed: true, md: true }];
		// Nothing the VPS can reach: only the info dict (it could have come from session memory).
		if (ih === clip.infoHashHex) return [{ info: clip.info }];
		return [];
	});
	try {
		const port = await freePort();
		const origin = `http://localhost:${port}`;
		const PAGE = `${origin}/`;
		primary = await startWranglerDev({ vars: { ALLOW_PRIVATE_PEERS: "1", ALLOWED_ORIGINS: origin } });
		const inboundPort = await freePort();
		vps = await startVpsGateway({
			vars: {
				ALLOW_PRIVATE_PEERS: "1",
				ALLOWED_ORIGINS: origin,
				TUNNEL_INBOUND_ADDR: `127.0.0.1:${inboundPort}`,
				// Hermetic: no public DHT, no public trackers.
				TUNNEL_ANNOUNCE_DHT: "0",
				DEFAULT_TRACKERS: "",
			},
		});
		const gateway: SiteGateway = { ...primary, kind: "cloudflare", cloudflareUrl: primary.url, env: { PUBLIC_DEFAULT_GATEWAY: "cloudflare", PUBLIC_WORKER_URL: primary.url } };
		mkdirSync(join(ROOT, "tools/e2e/results"), { recursive: true });
		siteDir = mkdtempSync(join(ROOT, "tools/e2e/results", "site-"));
		buildSite(stub.url, gateway, siteDir, {
			PUBLIC_VPS_GATEWAY_URL: vps.url,
			PUBLIC_ESCALATION_AFTER_SECONDS: String(ESCALATE_AFTER_S),
		});
		site = await serveSite(siteDir, port);
		await waitFor(PAGE, 30_000);

		const browser = await chromium.launch({ executablePath: chromiumPath, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
		const page = await browser.newPage({ acceptDownloads: true });
		const sockets: string[] = [];
		page.on("websocket", (ws) => sockets.push(ws.url()));
		const vpsHost = new URL(vps.url).host;
		const toVps = () => sockets.filter((u) => new URL(u).host === vpsHost);
		await page.goto(PAGE, { waitUntil: "domcontentloaded" });

		// 1. The late seed is waited for.
		let started = Date.now();
		await paste(page, magnetOf(late));
		await complete(page, 120_000);
		const lateMs = Date.now() - started;
		check(lateMs >= UNCHOKE_DELAY_MS - 1_000, `the late seed's file completed in ${lateMs} ms, before it unchoked`);
		// One connection for the whole session (it closes with the session, once complete).
		check(lateSeed.stats.connections === 1, `the late seed was dropped and redialled (${lateSeed.stats.connections} connections)`);
		check(lateSeed.stats.served > 0, "the late seed served nothing");
		console.log(`late seed: waited ${(lateMs / 1000).toFixed(1)} s, 1 connection, ${lateSeed.stats.served} blocks`);
		await home(page);

		// 2. Only a NAT seed: escalation to the VPS, the speed tag red, then complete.
		const socketsBefore = toVps().length;
		started = Date.now();
		await paste(page, magnetOf(clip, tracker.url));
		// Every change of the tag, from the page (a state the poll could miss, as a short "joining").
		await page.evaluate(watchTag);
		// The big play button: the player reads the container and reports the bitrate.
		const play = page.locator('button.size-16[aria-label="Play"]');
		await play.waitFor({ timeout: 60_000 });
		const tag = page.getByTestId("speed-tag");
		const tagAt = async () => JSON.stringify(await tagLog(page).then((l) => l.at(-1)));
		try {
			await page.locator('[data-testid="speed-tag"][data-escalation="joined"]').waitFor({ timeout: 90_000 });
		} catch (e) {
			console.log(`tag: ${await tagAt()}\nPAGE:\n`, (await page.locator("body").innerText()).slice(0, 2000));
			throw e;
		}
		const escalatedMs = Date.now() - started;
		check(toVps().length > socketsBefore, "no WebSocket to the VPS gateway");
		check(toVps().every((u) => new URL(u).pathname === "/v1/tunnel"), `VPS WebSockets: ${toVps().join(" ")}`);
		await play.click();
		// Slower than the video: red (ratio under 0.8), judged only on what the tag showed from
		// RED_AFTER_MS after its first rate on (the start of a recovery proves nothing about the seed).
		const red = (t: TagSample) => t.state === "rate" && t.level <= 0.2 && t.ratio < 0.8;
		try {
			await waitUntil(async () => lateRates(await tagLog(page)).some(red), 90_000);
		} catch (e) {
			console.log(`tag: ${await tagAt()}\nPAGE:\n`, (await page.locator("body").innerText()).slice(0, 2000));
			throw e;
		}
		// The detail (hover on desktop): the rate, the rate needed and the relay with the peer it brought.
		await tag.getByRole("button").hover();
		const detail = page.getByTestId("speed-tag-detail");
		await detail.waitFor({ timeout: 5_000 });
		const shown = (await detail.innerText()).replace(/\s+/g, " ");
		check(/Download: \d+\.\d (KB|MB)\/s/.test(shown) && /Needed: \d+\.\d (KB|MB)\/s/.test(shown), `the tag's detail lacks the rates: ${shown}`);
		check(/Relay joined · 1 peer\b/.test(shown), `the tag's detail lacks the relay: ${shown}`);
		const name = (await tag.getByRole("button").getAttribute("aria-label")) ?? "";
		check(/^Download speed: \d+\.\d (KB|MB)\/s/.test(name), `the tag's accessible name: ${name}`);
		await page.mouse.move(2, 2);
		check((await page.getByTestId("below-bitrate").count()) === 0 && (await page.getByRole("button", { name: "Keep buffering" }).count()) === 0, "the old slower-than-the-video alert is still there");
		await complete(page, 180_000);
		await page.locator('[data-testid="speed-tag"][data-state="complete"]').waitFor({ timeout: 5_000 });
		const log = await tagLog(page);
		const lateTags = lateRates(log);
		const escalations = log.map((t) => t.escalation).filter((e, i, all) => e !== all[i - 1]);
		check(escalations.includes("joined"), `the tag's escalation: ${escalations.join(" → ")}`);
		// "joining" may last less than a snapshot (200 ms): reported, not required.
		const sawJoining = escalations.indexOf("joining") >= 0 && escalations.indexOf("joining") < escalations.indexOf("joined");
		check(log.at(-1)?.state === "complete" && log.at(-1)?.level === 1, `the tag at the end: ${JSON.stringify(log.at(-1))}`);
		const clipMs = Date.now() - started;
		const body = await page.locator("body").innerText();
		check(!/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/.test(body), "the page shows a peer address");
		check(!body.includes(clip.infoHashHex), "the page shows the info-hash");

		// The VPS joined the swarm for this torrent only, through the magnet's tracker, and the seed came in.
		const fromVps = tracker.announces.filter((a) => a.port === inboundPort);
		check(fromVps.some((a) => a.event === "started" && a.infoHash === clip.infoHashHex), "the VPS gateway never announced the torrent to the tracker");
		check(fromVps.every((a) => a.infoHash === clip.infoHashHex), "the VPS gateway announced another torrent");
		check(natSeed.stats.handshakes >= 1 && natSeed.stats.served > 0, `the NAT seed: ${natSeed.stats.handshakes} handshakes, ${natSeed.stats.served} blocks`);
		console.log(
			`NAT seed: escalated and joined after ${(escalatedMs / 1000).toFixed(1)} s (tag: ${escalations.join(" → ")}${sawJoining ? "" : ", joining not seen"}), ` +
				`tag red under the bitrate (${Math.round(bitrate)} B/s; from ${RED_AFTER_MS / 1000} s after its first rate: ${lateTags.length} states, ratio ${Math.min(...lateTags.map((t) => t.ratio)).toFixed(2)}–${Math.max(...lateTags.map((t) => t.ratio)).toFixed(2)}), ` +
				`complete in ${(clipMs / 1000).toFixed(1)} s, ${natSeed.stats.served} blocks through the VPS`,
		);
		// The diagnostics say which path carried the bytes (M4-08): the late seed's
		// session through Cloudflare, the NAT seed's through the VPS.
		await home(page);
		await page.waitForTimeout(5_500);
		await page.getByRole("button", { name: "Diagnostics" }).click();
		const shownPaths = page.getByTestId("path-metrics");
		await shownPaths.waitFor({ timeout: 10_000 });
		const shownVps = Number(await shownPaths.locator('[data-metric="path-vps-mb"]').getAttribute("data-bytes"));
		const shownCf = Number(await shownPaths.locator('[data-metric="path-cloudflare-mb"]').getAttribute("data-bytes"));
		check(shownVps >= clip.totalLength && shownCf === 0, `the menu's data path (last session): ${shownCf} B through Cloudflare, ${shownVps} B through the VPS`);
		// The VPS relay of the last escalated session (M4-10): joined, no failed attempt.
		const relay = page.getByTestId("escalation-metrics");
		await relay.waitFor({ timeout: 10_000 });
		const failedShown = await Promise.all(["vps-not-opened", "vps-closed", "vps-refused"].map((m) => relay.locator(`[data-metric="${m}"]`).getAttribute("data-count")));
		const relayState = await relay.getAttribute("data-state");
		check(["joined", "left"].includes(relayState ?? "") && failedShown.every((c) => c === "0"), `the menu's VPS relay: ${relayState}, failed attempts ${failedShown.join("/")}`);
		const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: "Export as JSON" }).click()]);
		await page.keyboard.press("Escape");
		const report = JSON.parse(readFileSync(await download.path(), "utf8")) as {
			visits: { sessions?: { tunnel: { paths?: Record<"cloudflare" | "vps", { downloaded: number }>; escalation?: { attempts?: Record<string, Record<string, number>> } } }[] }[];
			health: { tunnel: { details: { paths?: Record<string, { downloaded: number }>; escalation?: { failedAttempts?: { notOpened: number; closed: number; refused: number }; hint?: string } } } };
		};
		const records = report.visits.flatMap((v) => v.sessions ?? []);
		const pathsOf = (i: number) => records.at(i)?.tunnel.paths;
		check((pathsOf(-2)?.cloudflare.downloaded ?? 0) >= late.totalLength && pathsOf(-2)?.vps.downloaded === 0, `late seed's session paths: ${JSON.stringify(pathsOf(-2))}`);
		check((pathsOf(-1)?.vps.downloaded ?? 0) >= clip.totalLength && pathsOf(-1)?.cloudflare.downloaded === 0, `NAT seed's session paths: ${JSON.stringify(pathsOf(-1))}`);
		// Failed VPS attempts (M4-10): recorded per session, none here.
		check(JSON.stringify(records.at(-1)?.tunnel.escalation?.attempts) === JSON.stringify({ notOpened: {}, closed: {}, refused: {} }), `NAT seed's session VPS attempts: ${JSON.stringify(records.at(-1)?.tunnel.escalation)}`);
		const failedAttempts = report.health.tunnel.details.escalation?.failedAttempts;
		check(failedAttempts?.notOpened === 0 && failedAttempts.closed === 0 && failedAttempts.refused === 0 && report.health.tunnel.details.escalation?.hint === undefined, `the report's failed VPS attempts: ${JSON.stringify(report.health.tunnel.details.escalation)}`);
		const totals = report.health.tunnel.details.paths;
		check((totals?.cloudflare.downloaded ?? 0) > 0 && (totals?.vps.downloaded ?? 0) > 0, `the report's tunnel section by path: ${JSON.stringify(totals)}`);
		console.log(`diagnostics: ${shownCf} B through Cloudflare, ${shownVps} B through the VPS (last session); report totals ${JSON.stringify(totals)}`);
		await browser.close();
		const logs = vps.output();
		check(!logs.toLowerCase().includes(clip.infoHashHex), "info-hash in the VPS gateway's logs");
	} finally {
		await stub.close();
	}
}

/** A state of the tag and when it began (page clock, ms). */
type TagSample = { state: string; level: number; ratio: number; escalation: string; at: number };

/** In the page: records each new state of the speed tag (state, level, ratio, escalation) in `__tagLog`. */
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

/** The tag is judged red only from this long after its first rate on. */
const RED_AFTER_MS = 15_000;

/** The rate states in force from RED_AFTER_MS after the first one: the one current then, and every later one. */
function lateRates(log: TagSample[]): TagSample[] {
	const rates = log.filter((t) => t.state === "rate");
	if (rates.length === 0) return [];
	const from = rates[0].at + RED_AFTER_MS;
	const lastBefore = rates.filter((t) => t.at <= from).at(-1);
	const later = rates.filter((t) => t.at > from);
	// Nothing changed since: the state before is still in force (once the clock has passed the mark).
	return Date.now() >= from && lastBefore ? [lastBefore, ...later] : later;
}

async function tagLog(page: Page): Promise<TagSample[]> {
	return page.evaluate(() => (globalThis as unknown as { __tagLog?: TagSample[] }).__tagLog ?? []);
}

async function waitUntil(test: () => Promise<boolean>, timeoutMs: number): Promise<void> {
	const until = Date.now() + timeoutMs;
	while (Date.now() < until) {
		if (await test()) return;
		await new Promise((r) => setTimeout(r, 250));
	}
	throw new Error(`timed out after ${timeoutMs} ms`);
}

function magnetOf(t: FakeTorrent, trackerUrl?: string): string {
	return `magnet:?xt=urn:btih:${t.infoHashHex}&dn=${t.name}${trackerUrl ? `&tr=${encodeURIComponent(trackerUrl)}` : ""}`;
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

async function home(page: Page): Promise<void> {
	await page.getByRole("button", { name: "Home" }).click();
	await page.locator('textarea[aria-label="Magnet link"]').waitFor({ timeout: 10_000 });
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
		if (vps) console.error(vps.output().slice(-3000));
	})
	.finally(async () => {
		await Promise.all(peers.map((p) => p.close()));
		await tracker?.close();
		site?.close();
		if (siteDir) rmSync(siteDir, { recursive: true, force: true });
		await primary?.stop();
		await vps?.stop();
		process.exit(failed ? 1 : 0);
	});
