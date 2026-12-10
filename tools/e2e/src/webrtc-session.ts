// WebRTC peers in the browser (M5-03, docs/architecture.md §Chunk recovery ›
// Peer sources): the page finds a WebTorrent peer through the magnet's
// WebSocket tracker and fetches the file list and every piece over a WebRTC
// data channel, verifying each one, with no gateway at all (the tunnel
// gateway's address is a closed port, the VPS gateway is off).
//
//   chromium (system or CHROMIUM_PATH) + a fake seed + a test WebSocket tracker
//   + a WebSocket-to-TCP bridge + /peers stub (no peers) + the site's production build
//
// The remote WebTorrent peer is a second page of the same browser
// (fixtures/webrtc-remote-seed.js): it joins the tracker's swarm, answers
// the offer the tracker relays from the site with its own
// RTCPeerConnection, and pipes the data channel to the fake seed through
// the bridge (tools/harness/src/ws-tracker.ts). Hermetic: no
// ICE server (PUBLIC_WEBRTC_ICE_SERVERS=none), host candidates only.
//
// Checked: the file completes (every piece verified by SHA-1 in the page),
// the diagnostics menu counts its bytes on the WebRTC path and none through
// a gateway, the page contacts only the magnet's loopback `ws:` tracker
// (never its `udp:`, `https:` or non-loopback `ws:` ones), announces only
// this torrent, and shows no address or info-hash.
//
//   npm run e2e:webrtc -w tools/e2e

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { makeTorrent, startFakePeer, type FakePeer } from "@magnet-stream/fake-peer";
import { closedPort, freePort, startFakeWsTracker, startPeersStub, startWsTcpBridge, type FakeWsTracker, type WsTcpBridge } from "@magnet-stream/harness";
import { ROOT, buildSite, findChromium, serveSite, waitFor } from "./site.ts";

/** The remote WebTorrent peer's page script. */
const REMOTE_SEED = new URL("../fixtures/webrtc-remote-seed.js", import.meta.url).pathname;

const chromiumPath = findChromium();
if (!chromiumPath) {
	console.log("skip WebRTC e2e: no chromium (set CHROMIUM_PATH)");
	process.exit(process.env.REQUIRE_BROWSER_E2E ? 1 : 0);
}

let browser: Browser | undefined;
let tracker: FakeWsTracker | undefined;
let bridge: WsTcpBridge | undefined;
let seed: FakePeer | undefined;
let site: Server | undefined;
let siteDir: string | undefined;
let failed = false;

async function main(): Promise<void> {
	const torrent = makeTorrent({ seed: 530, name: "webrtc.mkv", size: 6 * 1024 * 1024, pieceLength: 256 * 1024 });
	seed = await startFakePeer({ torrent });
	tracker = await startFakeWsTracker();
	bridge = await startWsTcpBridge(seed.addr);
	// Discovery answers, with nobody: the peer comes only through WebRTC.
	const stub = await startPeersStub([]);
	try {
		const port = await freePort();
		const origin = `http://localhost:${port}`;
		const PAGE = `${origin}/`;
		// No gateway: nothing listens at the tunnel's address; the VPS gateway is off.
		const nowhere = `http://127.0.0.1:${await closedPort()}`;
		mkdirSync(join(ROOT, "tools/e2e/results"), { recursive: true });
		siteDir = mkdtempSync(join(ROOT, "tools/e2e/results", "site-"));
		buildSite(stub.url, { env: { PUBLIC_DEFAULT_GATEWAY: "cloudflare", PUBLIC_WORKER_URL: nowhere } }, siteDir, {
			PUBLIC_VPS_GATEWAY_URL: "off",
			// Hermetic: no STUN server, host candidates only.
			PUBLIC_WEBRTC_ICE_SERVERS: "none",
		});
		site = await serveSite(siteDir, port);
		await waitFor(PAGE, 30_000);

		browser = await chromium.launch({
			executablePath: chromiumPath,
			// Plain host candidates (no mDNS names), loopback included: both pages are on this machine.
			args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-features=WebRtcHideLocalIpsWithMdns", "--allow-loopback-in-peer-connection"],
		});
		// 1. The remote WebTorrent peer joins the tracker's swarm first.
		const remote = await browser.newPage();
		await remote.goto(tracker.pageUrl);
		await remote.addScriptTag({ path: REMOTE_SEED });
		await remote.evaluate("remoteSeed(" + JSON.stringify({ tracker: tracker.url, bridge: bridge.url, infoHash: binary(torrent.infoHash) }) + ")");
		await waitUntil(() => tracker!.announces.length >= 1, 10_000, "the remote peer never announced");

		// 2. The site, with a magnet listing the test tracker and trackers it must never contact.
		const page = await browser.newPage();
		const sockets: string[] = [];
		page.on("websocket", (ws) => sockets.push(ws.url()));
		await page.goto(PAGE, { waitUntil: "domcontentloaded" });
		const never = ["udp://127.0.0.1:1/announce", "https://127.0.0.1:1/announce", "ws://192.0.2.1:9/announce"];
		const magnet = `magnet:?xt=urn:btih:${torrent.infoHashHex}&dn=${torrent.name}&tr=${encodeURIComponent(tracker.url)}${never.map((t) => `&tr=${encodeURIComponent(t)}`).join("")}`;
		const started = Date.now();
		await paste(page, magnet);
		await complete(page, 90_000);
		const ms = Date.now() - started;

		// Every piece came from the WebRTC peer, through no gateway.
		check(seed.stats.served >= torrent.pieceCount, `the seed served ${seed.stats.served} blocks`);
		check(bridge.stats.connections === 1, `the bridge carried ${bridge.stats.connections} data channels`);
		const fromPage = tracker.announces.filter((a) => a.origin === origin);
		check(fromPage.length >= 1 && fromPage.some((a) => a.offers > 0 && a.event === "started"), `the page's announces: ${JSON.stringify(fromPage)}`);
		check(fromPage.every((a) => a.infoHash === torrent.infoHashHex), "the page announced another torrent");
		check(tracker.relayed.offers >= 1 && tracker.relayed.answers >= 1, `tracker relays: ${JSON.stringify(tracker.relayed)}`);
		// Only the magnet's loopback ws: tracker, and the (closed) gateway.
		const trackerHost = new URL(tracker.url).host;
		const gatewayHost = new URL(nowhere).host;
		const other = sockets.filter((u) => ![trackerHost, gatewayHost].includes(new URL(u).host));
		check(other.length === 0, `WebSockets to other hosts: ${other.join(" ")}`);
		check(sockets.some((u) => new URL(u).host === trackerHost), "no WebSocket to the tracker");

		// The diagnostics menu: the last session's bytes are on the WebRTC path.
		await page.getByRole("button", { name: "Home" }).click();
		await page.locator('textarea[aria-label="Magnet link"]').waitFor({ timeout: 10_000 });
		await page.waitForTimeout(5_500);
		await page.getByRole("button", { name: "Diagnostics" }).click();
		const paths = page.getByTestId("path-metrics");
		await paths.waitFor({ timeout: 10_000 });
		const bytes = async (name: string) => Number(await paths.locator(`[data-metric="path-${name}-mb"]`).getAttribute("data-bytes"));
		const [webrtc, cloudflare, vps] = [await bytes("webrtc"), await bytes("cloudflare"), await bytes("vps")];
		check(webrtc >= torrent.totalLength && cloudflare === 0 && vps === 0, `the menu's data path: ${webrtc} B WebRTC, ${cloudflare} B Cloudflare, ${vps} B VPS`);
		await page.keyboard.press("Escape");
		const body = await page.locator("body").innerText();
		check(!/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/.test(body), "the page shows a peer address");
		check(!body.includes(torrent.infoHashHex), "the page shows the info-hash");
		console.log(
			`WebRTC: ${torrent.totalLength} B in ${(ms / 1000).toFixed(1)} s from a WebTorrent peer, no gateway; ` +
				`${fromPage.length} announces, ${tracker.relayed.offers} offers and ${tracker.relayed.answers} answers relayed; menu ${webrtc} B on the WebRTC path`,
		);
	} finally {
		await stub.close();
	}
}

/** 20 bytes as a "binary string" (one char per byte), as WebSocket trackers take them. */
function binary(bytes: Uint8Array): string {
	return String.fromCharCode(...bytes);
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
		console.log("tracker:", JSON.stringify({ announces: tracker?.announces.length, relayed: tracker?.relayed }), "bridge:", JSON.stringify(bridge?.stats));
		throw e;
	}
}

async function waitUntil(ok: () => boolean, timeoutMs: number, what: string): Promise<void> {
	const until = Date.now() + timeoutMs;
	while (!ok()) {
		if (Date.now() > until) throw new Error(what);
		await new Promise((r) => setTimeout(r, 100));
	}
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
	.finally(async () => {
		await browser?.close();
		await seed?.close();
		await tracker?.close();
		await bridge?.close();
		site?.close();
		if (siteDir) rmSync(siteDir, { recursive: true, force: true });
		process.exit(failed ? 1 : 0);
	});
