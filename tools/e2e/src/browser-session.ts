import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { dirname, join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { makeTorrent, startFakePeer } from "@magnet-stream/fake-peer";
import { closedPort, freePort, startPeersStub } from "@magnet-stream/harness";
import { DAMAGED, GENERIC, UNSUPPORTED } from "../../../apps/web/src/lib/player/errors.ts";
import { pieceStore, plantLeftover, sweepResult } from "./opfs-probe.ts";
import { ROOT, buildSite, cloudflareSockets, findChromium, serveSite, startSiteGateway, waitFor, type SiteGateway } from "./site.ts";

const BUDGET_PER_GB = 40;
const MESSAGES_PER_REQUEST = 20;
const FILE_BYTES = 256 * 1024 * 1024;

const chromiumPath = findChromium();
if (!chromiumPath) {
	console.log("skip browser e2e: no chromium (set CHROMIUM_PATH)");
	process.exit(process.env.REQUIRE_BROWSER_E2E ? 1 : 0);
}

let dev: SiteGateway | undefined;
let site: Server | undefined;
let siteDir: string | undefined;
let failed = false;

async function main(): Promise<void> {
	const torrent = makeTorrent({ seed: 90, name: "clip.mkv", size: FILE_BYTES, pieceLength: 256 * 1024 });
	const half = Array.from({ length: Math.floor(torrent.pieceCount / 2) }, (_, i) => i);
	const live = await Promise.all([
		startFakePeer({ torrent }),
		startFakePeer({ torrent }),
		startFakePeer({ torrent, blockGapMs: 20 }),
		startFakePeer({ torrent, have: half }),
		startFakePeer({ torrent, unchoke: false }),
		startFakePeer({ torrent, unchoke: false }),
		startFakePeer({ torrent, titForTat: true, have: Array.from({ length: torrent.pieceCount - half.length }, (_, i) => half.length + i) }),
	]);
	const leecher = live[6];
	const peer = live[0];
	const dead = await Promise.all([0, 1, 2].map(() => closedPort()));
	const addresses = [...dead.map((p) => `127.0.0.1:${p}`), leecher.addr, live[4].addr, live[5].addr, live[3].addr, live[2].addr, live[1].addr, live[0].addr];
	const stub = await startPeersStub(addresses);
	try {
		const port = await freePort();
		const PAGE = `http://localhost:${port}/`;
		dev = await startSiteGateway(`http://localhost:${port}`);
		mkdirSync(join(ROOT, "tools/e2e/results"), { recursive: true });
		siteDir = mkdtempSync(join(ROOT, "tools/e2e/results", "site-"));
		buildSite(stub.url, dev, siteDir, { PUBLIC_ESCALATION_AFTER_SECONDS: "20" });
		site = await serveSite(siteDir, port);
		await waitFor(PAGE, 30_000);

		const browser = await chromium.launch({ executablePath: chromiumPath, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
		const context = await browser.newContext();
		const page = await context.newPage();
		const urls: string[] = [];
		const sockets: { url: string; closed: boolean; sent: number }[] = [];
		page.on("request", (req) => urls.push(req.url()));
		page.on("websocket", (ws) => {
			const entry = { url: ws.url(), closed: false, sent: 0 };
			sockets.push(entry);
			ws.on("framesent", () => entry.sent++);
			ws.on("close", () => (entry.closed = true));
		});
		await page.goto(PAGE, { waitUntil: "domcontentloaded" });
		const KEYS = { share: "mw-share-with-peers", save: "mw-save-pieces", incognito: "mw-incognito" } as const;
		const ROWS = { share: /Share with peers/, save: /Save partial video chunks/, incognito: /Incognito/ } as const;
		type Pref = keyof typeof KEYS;
		const stored = (pref: Pref) => page.evaluate((key) => globalThis.localStorage.getItem(key), KEYS[pref]);
		const openMenu = async () => {
			await page.getByRole("button", { name: "Preferences" }).click({ timeout: 15_000 });
			await page.getByRole("menuitemcheckbox", { name: ROWS.share }).waitFor({ timeout: 10_000 });
		};
		const closeMenu = async () => {
			await page.keyboard.press("Escape");
			await page.getByRole("menuitemcheckbox", { name: ROWS.share }).waitFor({ state: "hidden", timeout: 5_000 });
		};
		const checkedOf = async (pref: Pref) => (await page.getByRole("menuitemcheckbox", { name: ROWS[pref] }).getAttribute("aria-checked")) === "true";
		const settle = async (pref: Pref, want: boolean) => {
			const by = Date.now() + 10_000;
			while ((await checkedOf(pref)) !== want && Date.now() < by) await page.waitForTimeout(100);
			return (await checkedOf(pref)) === want;
		};
		const turn = async (pref: Pref, on: boolean) => {
			const by = Date.now() + 15_000;
			while ((await stored(pref)) !== (on ? "on" : "off") && Date.now() < by) {
				if ((await checkedOf(pref)) !== on) await page.getByRole("menuitemcheckbox", { name: ROWS[pref] }).click();
				await page.waitForTimeout(200);
			}
			check((await stored(pref)) === (on ? "on" : "off"), `turning ${pref} ${on ? "on" : "off"} was not saved`);
		};
		for (const pref of Object.keys(KEYS) as Pref[]) check((await stored(pref)) === null, `a ${pref} value is already stored`);
		await openMenu();
		for (const pref of Object.keys(KEYS) as Pref[]) check(await settle(pref, false), `${pref} is not off by default`);
		await turn("share", true);
		await turn("save", true);
		await turn("incognito", true);
		await closeMenu();
		await page.reload({ waitUntil: "domcontentloaded" });
		await openMenu();
		for (const pref of Object.keys(KEYS) as Pref[]) check(await settle(pref, true), `the ${pref} setting (on) was not kept`);
		await turn("incognito", false);
		await closeMenu();
		await page.reload({ waitUntil: "domcontentloaded" });
		await openMenu();
		check(await settle("share", true), "the Share with peers setting (on) was not kept");
		check(await settle("save", true), "the save setting (on) was not kept");
		check(await settle("incognito", false), "the incognito setting (off) was not kept");
		await closeMenu();
		const box = page.locator('textarea[aria-label="Magnet link"]');
		await box.waitFor({ timeout: 30_000 });
		await box.click();
		await page.keyboard.insertText(peer.magnet);
		const started = Date.now();
		await page.locator('button[aria-label="Search"]').click();
		try {
			await page.getByText("· complete", { exact: false }).waitFor({ timeout: 180_000 });
		} catch (e) {
			console.log("URL", page.url());
			console.log("PAGE:\n", (await page.locator("body").innerText()).slice(0, 1500));
			throw e;
		}
		const recoveryMs = Date.now() - started;
		await page.waitForTimeout(1_000);
		const overlay = page.getByRole("region", { name: "Video player" });
		check((await overlay.getByText("This video can't be played here").count()) === 1, "the player shows no error for the unplayable fixture");
		const reason = ((await overlay.getByTestId("cant-play-reason").textContent()) ?? "").trim();
		check([UNSUPPORTED, DAMAGED, GENERIC].includes(reason), `the can't-play overlay's reason: "${reason}"`);
		const overlayText = await overlay.innerText();
		check(!/ret:|failed|demux|MEDIA_ERR|taskId|FFmpeg|\bnot support\b/i.test(overlayText), `the can't-play overlay shows the player's raw error: ${JSON.stringify(overlayText.slice(0, 300))}`);
		const downloadControl = overlay.getByRole("link", { name: "Download clip.mkv" });
		await downloadControl.waitFor({ timeout: 10_000 });
		check((await downloadControl.getAttribute("aria-disabled")) === null, "the download control in the error overlay is still aria-disabled with the file complete");
		check(/^\/stream\/[0-9a-f]{40}\/0\?download=1$/.test((await downloadControl.getAttribute("href")) ?? ""), `the download control's target: ${await downloadControl.getAttribute("href")}`);
		check((await page.getByRole("button", { name: "Search another magnet" }).count()) === 0, "the player page still has the search button");
		await page.getByRole("button", { name: "Home" }).click();
		await page.getByRole("button", { name: "Diagnostics" }).click();
		const shown = page.getByTestId("phase-metrics");
		await shown.waitFor({ timeout: 10_000 });
		const metric = async (name: string) => Number.parseFloat((await shown.locator(`[data-metric="${name}"]`).innerText()).trim());
		const page3 = { firstPieceSeconds: await metric("first-piece-s"), sustainedMBps: await metric("mbps"), billedRequestsPerGB: await metric("requests-per-gb") };
		const uploadShown = page.getByTestId("upload-metrics");
		await uploadShown.waitFor({ timeout: 10_000 });
		const uploaded = {
			bytes: Number(await uploadShown.locator('[data-metric="upload-mb"]').getAttribute("data-bytes")),
			unchoked: Number((await uploadShown.locator('[data-metric="upload-unchoked"]').innerText()).trim()),
			messages: Number((await uploadShown.locator('[data-metric="upload-messages"]').innerText()).trim()),
			setting: (await uploadShown.locator('[data-metric="upload-enabled"]').innerText()).trim(),
		};
		const pathsShown = page.getByTestId("path-metrics");
		await pathsShown.waitFor({ timeout: 10_000 });
		const paths = {
			cloudflare: Number(await pathsShown.locator('[data-metric="path-cloudflare-mb"]').getAttribute("data-bytes")),
			vps: Number(await pathsShown.locator('[data-metric="path-vps-mb"]').getAttribute("data-bytes")),
		};
		await page.keyboard.press("Escape");

		const opfs = (on = page) =>
			on.evaluate(async (ih) => {
				type Dir = {
					getDirectoryHandle(name: string): Promise<Dir>;
					getFileHandle(name: string): Promise<{ getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; text(): Promise<string> }> }>;
					keys(): AsyncIterable<string>;
				};
				const storage = (globalThis as unknown as { navigator: { storage: { getDirectory(): Promise<Dir> } } }).navigator.storage;
				const root = await storage.getDirectory();
				const names: string[] = [];
				let bits = 0;
				let ephemeral = false;
				try {
					const dir = await root.getDirectoryHandle("pieces");
					for await (const name of dir.keys()) names.push(name);
					if (names.includes(`${ih}.map`)) {
						const map = new Uint8Array(await (await (await dir.getFileHandle(`${ih}.map`)).getFile()).arrayBuffer());
						for (const byte of map) for (let i = 0; i < 8; i++) bits += (byte >> i) & 1;
					}
					if (names.includes(`${ih}.json`)) {
						const record = JSON.parse(await (await (await dir.getFileHandle(`${ih}.json`)).getFile()).text()) as { ephemeral?: unknown };
						ephemeral = record.ephemeral === true;
					}
				} catch {
				}
				return { names: names.sort(), bits, ephemeral };
			}, torrent.infoHashHex);
		const saved = await opfs();
		const ih = torrent.infoHashHex;
		check(saved.names.join() === [`${ih}.data`, `${ih}.json`, `${ih}.map`].join(), `OPFS files: ${saved.names.join(" ")}`);
		check(saved.bits === torrent.pieceCount, `OPFS map has ${saved.bits} of ${torrent.pieceCount} pieces`);
		check(!saved.ephemeral, "the video opened with 'Save partial video chunks' on is recorded as ephemeral");
		await page.reload({ waitUntil: "domcontentloaded" });
		await page.getByRole("button", { name: "Library" }).click();
		const entry = page.getByRole("button", { name: /clip\.mkv/ }).first();
		await entry.waitFor({ timeout: 15_000 });
		check((await opfs()).bits === torrent.pieceCount, "pieces gone after a reload");
		await page.getByRole("button", { name: "Delete clip.mkv" }).click();
		await page.waitForTimeout(500);
		await page.getByRole("button", { name: "Delete", exact: true }).click();
		const deadline = Date.now() + 15_000;
		while ((await opfs()).names.length > 0 && Date.now() < deadline) await page.waitForTimeout(200);
		check((await opfs()).names.length === 0, `OPFS files left after the delete: ${(await opfs()).names.join(" ")}`);
		await page.getByText("Nothing saved yet").waitFor({ timeout: 10_000 });

		const firstUrls = urls.slice();
		const firstSockets = sockets.slice();
		const firstStubRequests = stub.requests();
		const leecherBefore = { ...leecher.stats.received };
		const leecherConnections = leecher.stats.connections;

		await page.goto(PAGE, { waitUntil: "domcontentloaded" });
		await openMenu();
		check(await settle("share", true), "Share with peers (turned on earlier) is not on");
		check(await settle("save", true), "Save partial video chunks (turned on earlier) is not on");
		await turn("share", false);
		await turn("save", false);
		await closeMenu();
		await page.reload({ waitUntil: "domcontentloaded" });
		await openMenu();
		check(await settle("share", false), "the Share with peers setting was not kept");
		check(await settle("save", false), "the save setting (off) was not kept");
		await closeMenu();
		const box2 = page.locator('textarea[aria-label="Magnet link"]');
		await box2.waitFor({ timeout: 30_000 });
		await box2.click();
		await page.keyboard.insertText(peer.magnet);
		await page.locator('button[aria-label="Search"]').click();
		await page.getByText("· complete", { exact: false }).waitFor({ timeout: 180_000 });
		await page.waitForTimeout(2_500);
		const after = leecher.stats.received;
		check(leecher.stats.connections > leecherConnections, "the share-off session never connected to the leecher");
		for (const k of ["bitfield", "have", "haveAll", "unchoke", "piece"] as const) {
			check(after[k] === leecherBefore[k], `with sharing off the leecher received ${after[k] - leecherBefore[k]} ${k} message(s)`);
		}
		const open = await opfs();
		check(open.ephemeral && open.bits === torrent.pieceCount, `the open video's scratch pieces: ${open.bits} of ${torrent.pieceCount}, ephemeral ${open.ephemeral}`);
		const LEFT = "f".repeat(40);
		await plantLeftover(page, LEFT);
		const tab = await context.newPage();
		await tab.goto(`${PAGE}?saved`, { waitUntil: "domcontentloaded" });
		const swept = await sweepResult(tab);
		check(swept.deleted === 1 && swept.kept === 1, `the second tab's start sweep: ${JSON.stringify(swept)}`);
		check((await pieceStore(tab, LEFT)).names.length === 0, "the second tab's start sweep left a killed tab's pieces");
		check((await opfs(tab)).bits === torrent.pieceCount, "the second tab's start sweep deleted the video open in the first");
		await tab.getByText("Nothing saved yet. Turn on 'Save partial video chunks' in Preferences to keep what you watch.").waitFor({ timeout: 15_000 });
		await tab.close();
		await page.getByRole("button", { name: "Home" }).click();
		const closedBy = Date.now() + 15_000;
		while ((await opfs()).names.length > 0 && Date.now() < closedBy) await page.waitForTimeout(200);
		check((await opfs()).names.length === 0, `OPFS files left after closing the video with saving off: ${(await opfs()).names.join(" ")}`);
		await page.getByRole("button", { name: "Library" }).click();
		await page.getByText("Nothing saved yet").waitFor({ timeout: 10_000 });
		await browser.close();

		const legacy = firstUrls.filter((u) => /\/(files|metadata|swarm|v1\/blocks|v1\/info)(\?|$)/.test(u));
		const peers = firstUrls.filter((u) => {
			const url = new URL(u);
			return url.pathname === "/peers" && url.searchParams.has("ih");
		});
		const tunnels = firstSockets.filter((s) => s.url.includes("/v1/tunnel"));
		check(legacy.length === 0, `legacy calls: ${legacy.join(" ")}`);
		check(peers.length === 1, `expected 1 /peers request, got ${peers.length}`);
		check(tunnels.length >= 1 && tunnels.length <= 3, `expected 1–3 tunnels, got ${tunnels.length}`);
		check(tunnels.every((s) => s.closed), "tunnel WebSockets were not closed");
		const primary = new URL(dev!.url);
		const elsewhere = sockets.filter((s) => {
			const url = new URL(s.url);
			return url.hostname !== primary.hostname || url.port !== primary.port;
		});
		check(elsewhere.length === 0, `${elsewhere.length} WebSocket(s) not on the ${dev!.kind} gateway`);
		const toCloudflare = cloudflareSockets(dev!, sockets.map((s) => s.url));
		check(toCloudflare.length === 0, `${toCloudflare.length} WebSocket(s) to the Cloudflare gateway with the VPS primary`);
		check(firstStubRequests === 1, `stub saw ${firstStubRequests} /peers requests`);
		check(uploaded.setting === "on" && uploaded.bytes > 0, `the page uploaded ${uploaded.bytes} bytes (setting ${uploaded.setting})`);
		check(leecherBefore.bytes > 0 && leecherBefore.badBlocks === 0, `the leecher got ${leecherBefore.bytes} bytes, ${leecherBefore.badBlocks} bad blocks`);
		check(leecher.stats.titForTatUnchokes > 0, "the tit-for-tat leecher never unchoked the page");
		check(live.slice(0, 4).some((p) => p.stats.served > 0), "no live peer served a block");
		const other = dev!.kind === "vps" ? "cloudflare" : "vps";
		check(paths[dev!.kind] > 0 && paths[other] === 0, `bytes by path on the page: ${JSON.stringify(paths)} (primary ${dev!.kind})`);

		const messages = tunnels.reduce((n, s) => n + s.sent, 0);
		const billed = tunnels.length + messages / MESSAGES_PER_REQUEST;
		const perGB = billed / (torrent.totalLength / 1e9);
		check(perGB <= BUDGET_PER_GB, `billed requests per GB ${perGB.toFixed(1)} over the budget of ${BUDGET_PER_GB}`);
		for (const [name, value] of Object.entries(page3)) check(Number.isFinite(value) && value >= 0, `diagnostics menu shows no ${name}`);
		check(page3.billedRequestsPerGB <= BUDGET_PER_GB, `the page reports ${page3.billedRequestsPerGB} requests per GB, over ${BUDGET_PER_GB}`);

		const result = {
			kind: "synthetic",
			swarm: `2 fast seeds, 1 slow seed, 1 partial (half), 2 never unchoke, 1 tit-for-tat leecher (other half), 3 dead; ${dev!.kind === "vps" ? "local VPS gateway" : "local wrangler dev"}`,
			gateway: dev!.kind,
			date: new Date().toISOString(),
			commit: process.env.GITHUB_SHA ?? null,
			fileBytes: torrent.totalLength,
			recoveryMs,
			measured: { websockets: tunnels.length, messagesSent: messages, billedRequests: Number(billed.toFixed(2)), billedRequestsPerGB: Number(perGB.toFixed(1)) },
			page: page3,
			pathBytes: paths,
			upload: { bytes: uploaded.bytes, peersUnchoked: uploaded.unchoked, uploadOnlyMessages: uploaded.messages, leecherReceived: leecherBefore.bytes },
			budgetPerGB: BUDGET_PER_GB,
		};
		const out = resolve(ROOT, process.env.MEASUREMENTS_OUT ?? `tools/e2e/results/browser-session${dev!.kind === "vps" ? "-vps" : ""}.json`);
		mkdirSync(dirname(out), { recursive: true });
		writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
		console.log(`browser session: ${peers.length} /peers, ${tunnels.length} websocket(s), no legacy calls`);
		console.log(
			`phase numbers (synthetic): first piece ${page3.firstPieceSeconds} s, ${page3.sustainedMBps} MB/s, ` +
				`${page3.billedRequestsPerGB} billed requests/GB on the page, ${perGB.toFixed(1)} counted (budget ${BUDGET_PER_GB}); ` +
				`uploaded ${uploaded.bytes} bytes to ${uploaded.unchoked} peer(s), ${uploaded.messages} upload-only message(s) → ${out}`,
		);
	} finally {
		await Promise.all(live.map((p) => p.close()));
		await stub.close();
		site?.close();
		if (siteDir) rmSync(siteDir, { recursive: true, force: true });
		await dev?.stop();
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
	.finally(() => process.exit(failed ? 1 : 0));
