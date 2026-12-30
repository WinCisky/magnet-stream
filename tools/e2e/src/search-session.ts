// Searching with plugins (docs/design.md § 5.1 and § 5.6) with the built site in Chromium: fake plugins,
// one on this computer and the others behind https names with the browser's own CORS, and fake peers.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { makeTorrent, startFakePeer, torrentFile, type FakePeer } from "@magnet-stream/fake-peer";
import { closedPort, freePort, startFakePlugin, startPeersStub, type FakePlugin, type FakePluginOptions } from "@magnet-stream/harness";
import { focused, startTlsFront, waitUntil, type TlsFront } from "./plugin-page.ts";
import { ROOT, buildSite, findChromium, serveSite, startSiteGateway, waitFor, type SiteGateway } from "./site.ts";
import { PLUGINS_KEY, storedPlugins } from "./stored-plugins.ts";

const chromiumPath = findChromium();
if (!chromiumPath) {
	console.log("skip search e2e: no chromium (set CHROMIUM_PATH)");
	process.exit(process.env.REQUIRE_BROWSER_E2E ? 1 : 0);
}

const MAGNET_WORDS = "Paste a magnet link, or drop a .torrent file here";
const SEARCH_WORDS = "Search for a video, or paste a magnet link";
/** Unlike anything else in the page, so that a leak is found. */
const FILMS = "zephyr films";
const SHORTS = "quokka shorts";
const [ARCHIVE, INDEX, CLOSED, LATE, HOSTILE] = ["Marrowby Archive", "Quillfinch Index", "Closed Thistle", "Late Bramble", "Hostile Nettle"];

let gateway: SiteGateway | undefined;
let site: Server | undefined;
let front: TlsFront | undefined;
let failed = false;
const dirs: string[] = [];
const peers: FakePeer[] = [];
const plugins: FakePlugin[] = [];

async function fake(options: FakePluginOptions): Promise<FakePlugin> {
	const plugin = await startFakePlugin(options);
	plugins.push(plugin);
	return plugin;
}

function scratch(prefix: string): string {
	mkdirSync(join(ROOT, "tools/e2e/results"), { recursive: true });
	const dir = mkdtempSync(join(ROOT, "tools/e2e/results", prefix));
	dirs.push(dir);
	return dir;
}

async function main(): Promise<void> {
	const film = makeTorrent({ content: new Uint8Array(readFileSync(new URL("../fixtures/clip-vp9.mp4", import.meta.url))), name: "tamarind.mp4", pieceLength: 64 * 1024 });
	const show = makeTorrent({
		seed: 301,
		name: "juniper-show",
		pieceLength: 64 * 1024,
		files: [
			{ path: ["juniper1.mkv"], length: 256 * 1024 },
			{ path: ["juniper2.mkv"], length: 256 * 1024 },
		],
	});
	const gone = makeTorrent({ seed: 302, name: "gone.mkv", size: 64 * 1024, pieceLength: 64 * 1024 });
	const waiting = makeTorrent({ seed: 303, name: "waiting.mkv", size: 64 * 1024, pieceLength: 64 * 1024 });
	const magnet = (t: { infoHashHex: string }) => `magnet:?xt=urn:btih:${t.infoHashHex}`;
	const some = (n: number) => `magnet:?xt=urn:btih:${n.toString(16).padStart(40, "0")}`;
	const [filmPeer, showPeer] = [await startFakePeer({ torrent: film }), await startFakePeer({ torrent: show })];
	peers.push(filmPeer, showPeer);
	const dead = `127.0.0.1:${await closedPort()}`;
	const looked: string[] = [];
	const stub = await startPeersStub(({ ih }) => {
		looked.push(ih);
		if (ih === film.infoHashHex) return [filmPeer.addr];
		if (ih === show.infoHashHex) return [showPeer.addr];
		if (ih === gone.infoHashHex) return [dead];
		return ih === waiting.infoHashHex ? [dead, { pauseMs: 15 * 60_000 }] : [];
	});

	const filler = (from: number, n: number, name: string) => Array.from({ length: n }, (_, i) => ({ title: `${name} ${i + 1}`, magnet: some(from + i), seeders: 200 - i }));
	const archive = await fake({
		pages: (q) =>
			q === FILMS
				? [
						[
							{ title: "Tamarind <b>uncut</b> <img src=x onerror=alert(1)>", magnet: magnet(film), size: 1_500_000_000, seeders: 900, leechers: 4, published: "2008-05-30" },
							{ title: "Nobody has this one", magnet: magnet(gone), seeders: 800 },
							{ title: "Still waiting for peers", magnet: magnet(waiting), seeders: 700 },
							{ title: "Not a torrent", ref: "/broken", seeders: 400 },
							{ title: "Tamarind by ref", ref: "/film", seeders: 2 },
							{ title: "Juniper by file S01 720p WEB-DL iTA ENG", ref: "/show", seeders: 1 },
							...filler(0x1000, 34, "Filler film"),
						],
						[{ title: "From the second page", magnet: some(0x2000), seeders: 950 }],
					]
				: [q === SHORTS ? [{ title: "A quokka short", magnet: some(0x3000), seeders: 5 }] : []],
		resolve: { "/show": torrentFile(show), "/film": magnet(film), "/broken": new TextEncoder().encode("<html>") },
	});
	const index = await fake({
		pages: (q) => [q === FILMS ? [{ title: "tamarind", magnet: magnet(film), seeders: 1000, leechers: 9 }, { title: "Only in the index 2020 1080p BluRay x264 MULTi", magnet: some(0x4000), seeders: 300 }] : []],
	});
	const closed = await fake({ pages: (q) => [q === FILMS ? [{ title: "Behind a closed door", magnet: some(0x5000), seeders: 5000 }] : []], faults: { search: { cors: false } } });
	const late = await fake({
		pages: [[{ title: "Late but popular", magnet: some(0x6000), seeders: 9000 }, { title: "Late too", magnet: some(0x6001) }]],
		faults: { search: { delayMs: 4_500 } },
	});
	const zalgo = `Z${"\u030d\u0489\u0321".repeat(80)}algo`;
	const hostile = await fake({
		pages: [
			[
				{ title: "\u200b\u3164\u2800", magnet: some(0x7000), seeders: 5000 },
				{ title: "A stolen name", magnet: magnet(film), seeders: Number.MAX_SAFE_INTEGER },
				{ title: "\u202egpj.\u2066 <svg onload=alert(1)>", magnet: some(0x7001), seeders: 4000 },
				{ title: zalgo, magnet: some(0x7002), seeders: 3000 },
				{ title: "W".repeat(300), magnet: some(0x7003), seeders: 2000 },
				{ title: "Into the local network", magnet: "javascript:alert(1)", seeders: 1500 },
			],
		],
	});
	const [trickling, endless, failsLate] = [await fake({ faults: { search: { trickle: true } } }), await fake({ faults: { search: { endless: true } } }), await fake({ faults: { search: { delayMs: 4_500, status: 503 } } })];
	const names = { "index.example.org": index, "closed.example.org": closed, "late.example.org": late, "hostile.example.org": hostile, "trickling.example.org": trickling, "endless.example.org": endless, "fails.example.org": failsLate };
	front = await startTlsFront(scratch("tls-"), names);
	const at = (host: keyof typeof names) => ({ url: `https://${host}`, manifestUrl: `https://${host}/manifest.json` });
	const TWO = storedPlugins({ [ARCHIVE]: archive, [INDEX]: at("index.example.org") });
	const WITH_CLOSED = storedPlugins({ [ARCHIVE]: archive, [INDEX]: at("index.example.org"), [CLOSED]: at("closed.example.org") });
	const WITH_LATE = storedPlugins({ [ARCHIVE]: archive, [LATE]: at("late.example.org") });
	const WITH_HOSTILE = storedPlugins({ [ARCHIVE]: archive, [HOSTILE]: at("hostile.example.org"), Trickling: at("trickling.example.org"), Endless: at("endless.example.org"), "Fails late": at("fails.example.org") });
	const asked = (p: FakePlugin) => p.requests.map((r) => `${r.path.slice(1)} ${r.query.q ?? r.query.ref}${r.query.cursor ? ` page ${r.query.cursor}` : ""}`);
	const requests = () => plugins.reduce((n, p) => n + p.requests.length, 0);

	const port = await freePort();
	const PAGE = `http://localhost:${port}/`;
	gateway = await startSiteGateway(`http://localhost:${port}`);
	const siteDir = scratch("site-");
	buildSite(stub.url, gateway, siteDir);
	const html = readFileSync(join(siteDir, "index.html"), "utf8");
	check(/<textarea[^>]*placeholder=""/.test(html) && !html.includes(MAGNET_WORDS) && !html.includes(SEARCH_WORDS), "the prerendered page has words for one of the two modes");
	site = await serveSite(siteDir, port);
	await waitFor(PAGE, 30_000);

	const browser = await chromium.launch({ executablePath: chromiumPath, args: ["--no-sandbox", "--disable-dev-shm-usage", "--no-proxy-server", `--host-resolver-rules=MAP *.example.org 127.0.0.1:${front.port}`] });
	const errors: string[] = [];
	const logged: string[] = [];
	const visit = async (stored: string | null, options: { touch?: boolean } = {}): Promise<{ context: BrowserContext; page: Page }> => {
		const context = await browser.newContext({
			viewport: options.touch ? { width: 375, height: 667 } : { width: 1280, height: 800 },
			hasTouch: options.touch,
			isMobile: options.touch,
			ignoreHTTPSErrors: true,
			acceptDownloads: true,
		});
		context.on("weberror", (e) => errors.push(e.error().message));
		// The browser's own words on a failed request name its address; the page's must not.
		context.on("console", (m) => void (/^(Access to fetch|Failed to load resource)/.test(m.text()) || logged.push(m.text())));
		const start = ([key, value]: readonly [string, string]) => {
			// The blank page before the site has no storage.
			if ((globalThis as unknown as { origin: string }).origin.startsWith("http")) globalThis.localStorage.setItem(key, value);
		};
		if (stored !== null) await context.addInitScript(start, [PLUGINS_KEY, stored] as const);
		await context.addInitScript(watchPlaceholder);
		return { context, page: await context.newPage() };
	};
	const placeholders = (page: Page) => page.evaluate(() => (globalThis as unknown as { placeholders: string[] }).placeholders);
	const homeBox = (page: Page, name = "Search for a video") => page.getByRole("textbox", { name });
	const field = (page: Page) => page.getByRole("searchbox", { name: "Search for a video" });
	const statusReads = (page: Page, text: string, timeoutMs?: number) => waitUntil(async () => (await page.getByTestId("search-status").innerText()) === text, `the status line doesn't read "${text}"`, timeoutMs);
	const row = (page: Page, title: string) => page.getByRole("listitem").getByRole("button", { name: title }).and(page.locator(":not([aria-label])"));
	const titles = (page: Page) => page.locator("main li button[type=button]:first-child").evaluateAll((all) => all.map((b) => (b as unknown as { innerText: string }).innerText.split("\n")[0]));
	const inRow = (page: Page) => page.getByTestId("picked-status");
	const scrollY = (page: Page) => page.evaluate(() => Math.round((globalThis as unknown as { scrollY: number }).scrollY));
	const inPlayer = async (page: Page) => {
		await page.locator("p", { hasText: "recovered" }).first().waitFor({ timeout: 30_000 }).catch(async () => check(false, `no player opened:\n${(await page.locator("body").innerText()).slice(0, 1500)}`));
	};
	const search = async (page: Page, words: string) => {
		await homeBox(page).fill(words);
		await homeBox(page).press("Enter");
		await page.getByRole("heading", { name: "Search results" }).waitFor({ timeout: 10_000 });
	};
	const address = (page: Page) => new URL(page.url()).searchParams;

	try {
		// Magnet mode, then search mode as soon as a plugin is on, also when another tab adds it.
		const { context, page } = await visit(null);
		const sockets = new Set<string>();
		page.on("websocket", (ws) => {
			sockets.add(ws.url());
			ws.on("close", () => sockets.delete(ws.url()));
		});
		await page.goto(`${PAGE}?q=${encodeURIComponent(FILMS)}`, { waitUntil: "domcontentloaded" });
		await homeBox(page, "Magnet link").waitFor({ timeout: 30_000 });
		await waitUntil(async () => !address(page).has("q"), "?q= with no plugin on keeps its address");
		check((await placeholders(page)).join() === MAGNET_WORDS, `the placeholder went through ${JSON.stringify(await placeholders(page))}`);
		check((await homeBox(page, "Magnet link").inputValue()) === "", "the words of ?q= are in the magnet box");
		await homeBox(page, "Magnet link").fill("some words");
		await homeBox(page, "Magnet link").press("Enter");
		await page.getByText("Enter a valid magnet link.").waitFor({ timeout: 5_000 });

		const other = await context.newPage();
		await other.goto(`${PAGE}?plugins`, { waitUntil: "domcontentloaded" });
		await other.getByRole("textbox", { name: "Address of a plugin or a plugin list" }).fill(archive.manifestUrl);
		await other.keyboard.press("Enter");
		await other.getByTestId("found").getByRole("button", { name: "Add Fake plugin", exact: true }).click();
		await homeBox(page).waitFor({ timeout: 10_000 });
		check((await homeBox(page).inputValue()) === "some words", "what was typed went away with the mode");
		await page.getByRole("button", { name: "Search plugins, 1 on" }).waitFor({ timeout: 5_000 });
		await other.getByRole("switch", { name: "Use Fake plugin" }).click();
		await homeBox(page, "Magnet link").waitFor({ timeout: 10_000 });
		await other.evaluate(([key, value]) => globalThis.localStorage.setItem(key, value), [PLUGINS_KEY, WITH_CLOSED] as const);
		// On Linux, Chromium slows down a tab that is behind another, and a click waits for its frames.
		await page.bringToFront();
		await page.getByRole("button", { name: "Search plugins, 3 on" }).waitFor({ timeout: 10_000 });
		plugins.forEach((p) => (p.requests.length = 0));

		// What can't be searched for, or is a magnet: nothing is asked of a plugin.
		await homeBox(page).fill("a".repeat(201));
		await homeBox(page).press("Enter");
		await page.getByText("Search with at most 200 characters.").waitFor({ timeout: 5_000 });
		await homeBox(page).fill(`see ${magnet(film)}`);
		await homeBox(page).press("Enter");
		await page.getByText("Enter a valid magnet link.").waitFor({ timeout: 5_000 });
		await homeBox(page).fill(magnet(gone));
		await page.getByText("Enter to open the magnet").waitFor({ timeout: 5_000 });
		await homeBox(page).press("Enter");
		await page.getByTestId("lookup-error").waitFor({ timeout: 30_000 });
		await page.getByRole("button", { name: "Retry" }).waitFor({ timeout: 5_000 });
		await homeBox(page).fill(magnet(film));
		await homeBox(page).press("Enter");
		await inPlayer(page);
		await page.getByText("· complete", { exact: false }).waitFor({ timeout: 60_000 });
		check(requests() === 0, `a magnet in search mode made ${requests()} requests to plugins: ${plugins.flatMap(asked).join(", ")}`);
		await page.getByRole("button", { name: "Home" }).click();

		// A search: one request to each plugin, copies merged, one plugin that the browser won't let the page read.
		const title = await page.title();
		await search(page, `  ${FILMS.replace(" ", "\n ")} `);
		check(address(page).get("q") === FILMS, `the address has q=${address(page).get("q")}`);
		await statusReads(page, "41 results · 1 of 3 plugins failed");
		check(plugins.slice(0, 3).every((p) => asked(p).join() === `search ${FILMS}`), `the plugins were asked ${plugins.map(asked).join(" | ")}`);
		check((await focused(page)) === "H1 Search results", `arriving at the results, focus is on ${await focused(page)}`);
		check((await page.title()) === title, "the page's title changes with a search");
		check((await field(page).inputValue()) === FILMS, "the field doesn't hold the words");
		check((await page.getByTestId("failed-plugins").innerText()).startsWith(`${CLOSED}: can't be reached, or doesn't allow this site`), `the failed plugins read ${await page.getByTestId("failed-plugins").innerText()}`);
		check((await titles(page)).slice(0, 3).join() === "Tamarind <b>uncut</b> <img src=x onerror=alert(1)>,Nobody has this one,Still waiting for peers", `the rows are ${(await titles(page)).slice(0, 3).join()}`);
		const reads = async (title: string, name: RegExp) => check((await page.getByRole("button", { name }).count()) === 1, `the row "${title}" isn't read as ${name}, its text is "${await row(page, title).innerText()}"`);
		await reads("Tamarind <b>uncut", /^Tamarind .* 1\.40 GB 1,000 seeders 9 leechers published .*2008 · Marrowby Archive, Quillfinch Index$/);
		await reads("Juniper by file", /ENG 720p WEB Audio: Italian, English 1 seeder Marrowby Archive$/);
		await reads("Only in the index", /MULTi 1080p H\.264 BluRay Audio: several languages 300 seeders Quillfinch Index$/);
		check((await row(page, "Juniper by file").locator("img").evaluateAll((all) => all.map((i) => (i as unknown as { naturalWidth: number }).naturalWidth > 0))).join() === "true,true", "the flags of the two languages don't show");
		check((await page.locator("main li img:not([src^='data:image/svg+xml,']), main li b").count()) === 0, "markup in a title made an element");
		const sent = index.requests[0].headers;
		check(!sent.cookie && !sent.referer && sent.origin === `http://localhost:${port}`, `the search had ${JSON.stringify(sent)}`);
		await page.getByRole("button", { name: "Show more results" }).focus();
		await page.keyboard.press("Tab");
		check((await focused(page)) === "BUTTON Retry the plugins that failed", `after Show more, Tab goes to ${await focused(page)}`);
		closed.setFault("search", null);
		await page.getByRole("button", { name: "Retry the plugins that failed" }).click();
		await page.getByRole("button", { name: "Show 1 more result" }).waitFor({ timeout: 10_000 });
		check([asked(archive), asked(index), asked(closed)].map((a) => a.length).join() === "1,1,2", "Retry asked other plugins than the one that failed");
		check((await page.getByTestId("failed-plugins").count()) === 0 && (await focused(page)).startsWith("BUTTON Juniper by file"), "after Retry the lines are still there, or the focus is lost");
		check((await titles(page)).length === 41, "the retried plugin's result joined the list by itself");

		// Show more: what waits joins at once, and what it asked for waits in its turn.
		await page.getByRole("button", { name: "Show 1 more result" }).click();
		check((await titles(page))[0] === "Behind a closed door", "the waiting result didn't join in its place");
		await statusReads(page, "42 results from 3 plugins");
		await page.getByRole("button", { name: "Show 1 more result" }).waitFor({ timeout: 10_000 });
		check(asked(archive).at(-1) === `search ${FILMS} page 1`, "Show more didn't ask for the second page");
		await page.getByRole("button", { name: "Show 1 more result" }).click();
		await page.getByRole("button", { name: /^Show|^Searching/ }).waitFor({ state: "detached", timeout: 10_000 });
		await waitUntil(async () => (await focused(page)).startsWith("BUTTON Juniper by file"), `when Show more went, focus went to ${await focused(page)}`);
		await statusReads(page, "43 results from 3 plugins");

		// A row far down: the player, then Back to the same rows, place and focus, with nothing asked again.
		const before = await titles(page);
		await row(page, "Tamarind by ref").scrollIntoViewIfNeeded();
		const y = await scrollY(page);
		check(y > 1_000, `the row to pick isn't far down (${y})`);
		await row(page, "Tamarind by ref").click();
		await inPlayer(page);
		await waitUntil(async () => (await scrollY(page)) === 0, "the player doesn't open at its top");
		check(address(page).get("magnet") === magnet(film) && !address(page).has("q"), `the player's address is ${page.url()}`);
		check(asked(archive).at(-1) === "resolve /film", "the ref wasn't resolved");
		const picked = requests();
		const asLeft = async (name: string, from: string) => {
			await waitUntil(async () => (await focused(page)).startsWith(`BUTTON ${name}`), `back from ${from}, focus isn't on the row`);
			await page.waitForTimeout(500);
			check((await titles(page)).join("|") === before.join("|") && (await inRow(page).count()) === 0, `back from ${from}, the rows are not as they were`);
			check(Math.abs((await scrollY(page)) - y) <= 1, `back from ${from}, the page is at ${await scrollY(page)} and not at ${y}`);
		};
		await page.goBack();
		await asLeft("Tamarind by ref", "the player");
		check(requests() === picked, `back from the player, ${requests() - picked} requests were made`);

		// The same through the file list of a .torrent file, and with the browser's Forward.
		await row(page, "Juniper by file").click();
		await page.getByRole("button", { name: /juniper1\.mkv/ }).waitFor({ timeout: 30_000 });
		check(asked(archive).at(-1) === "resolve /show" && address(page).get("magnet")!.includes(show.infoHashHex), "the .torrent file of a ref didn't open");
		await page.getByRole("button", { name: /juniper2\.mkv/ }).click();
		await inPlayer(page);
		await page.goBack();
		await page.getByRole("button", { name: /juniper1\.mkv/ }).waitFor({ timeout: 10_000 });
		await page.goBack();
		await asLeft("Juniper by file", "the file list");
		await page.goForward();
		await page.getByRole("button", { name: /juniper1\.mkv/ }).waitFor({ timeout: 30_000 });
		await page.goBack();
		await row(page, "Juniper by file").waitFor({ timeout: 10_000 });
		check(requests() === picked + 1, "back and forward asked the plugins again");

		// The filter: what the titles say, kept with the rows, also back from a file list.
		const choose = async (name: string | RegExp) => {
			await page.getByRole("button", { name: /^Filter/ }).click();
			await page.getByRole("menuitemradio", { name }).click();
		};
		await choose("720p and up");
		await statusReads(page, "2 of 43 results from 3 plugins");
		await choose(/^Italian/);
		await statusReads(page, "1 of 43 results from 3 plugins");
		await page.getByRole("button", { name: "Filter: 720p and up, Italian" }).waitFor({ timeout: 5_000 });
		await row(page, "Juniper by file").click();
		await page.getByRole("button", { name: /juniper1\.mkv/ }).waitFor({ timeout: 30_000 });
		await page.goBack();
		await waitUntil(async () => (await focused(page)).startsWith("BUTTON Juniper by file"), "back to filtered rows, focus isn't on the row");
		check((await titles(page)).length === 1, "back from the file list, the filter is gone");
		await choose("2160p (4K)");
		await page.getByText("No result passes the filter.").waitFor({ timeout: 5_000 });
		await page.getByRole("button", { name: "Clear filter" }).click();
		await statusReads(page, "43 results from 3 plugins");
		await waitUntil(async () => (await focused(page)).startsWith("BUTTON Behind a closed door"), `after Clear filter, focus is on ${await focused(page)}`);

		await page.getByRole("button", { name: "Sort: Seeders" }).click();
		await page.getByRole("menuitemradio", { name: "Size" }).click();
		check((await titles(page))[0].startsWith("Tamarind <b>"), "sorted by size, the only known size isn't first");
		const bySize = await titles(page);

		// A pick gives way to another: its request and its session are given up, and its late answer does nothing.
		archive.setFault("resolve", { delayMs: 1_500 });
		await row(page, "Tamarind by ref").click();
		await inRow(page).getByText(`Asking ${ARCHIVE} for the torrent…`).first().waitFor({ timeout: 5_000 });
		await row(page, "Tamarind by ref").click();
		await row(page, "Still waiting for peers").click();
		await waitUntil(async () => archive.requests.at(-1)!.aborted, "the resolve given up for another row goes on");
		check(asked(archive).filter((a) => a === "resolve /film").length === 2, "a second click on a loading row asked again");
		await inRow(page).getByText(/tried/).first().waitFor({ timeout: 15_000 });
		const said = await page.locator("main p.sr-only[aria-live]").textContent();
		check(said === "Looking for the file list…", `a screen reader is told "${said}" at every change of the counts`);
		check((await inRow(page).count()) === 1 && sockets.size >= 1, "the second row isn't the one that loads");
		await row(page, "Tamarind by ref").click();
		await waitUntil(async () => sockets.size === 0, `the session of the lookup given up is still open (${sockets.size} sockets)`);
		await page.getByRole("button", { name: "Home" }).click();
		await homeBox(page).waitFor({ timeout: 10_000 });
		await page.waitForTimeout(2_500);
		check((await homeBox(page).isVisible()) && !address(page).has("magnet") && sockets.size === 0, `a resolve left behind opened ${page.url()}`);
		archive.setFault("resolve", null);
		await page.goBack();
		await row(page, "Tamarind by ref").waitFor({ timeout: 10_000 });
		check((await inRow(page).count()) === 0, "a row left while it loaded still shows it");

		// Failures in the row, then a good one.
		const nobody = row(page, "Nobody has this one");
		await nobody.click();
		await inRow(page).getByText("Retry to ask again.").first().waitFor({ timeout: 30_000 });
		check(!/\d+\.\d+\.\d+\.\d+|[0-9a-f]{40}/.test(await inRow(page).innerText()), "a failed row names an address or an info-hash");
		const lookups = looked.length;
		await page.getByRole("button", { name: /^Retry / }).click();
		await waitUntil(async () => looked.length === lookups + 1, "Retry in the row didn't look the torrent up again");
		check((await focused(page)).startsWith("BUTTON Nobody has this one"), `after Retry, focus is on ${await focused(page)}`);
		await page.getByRole("button", { name: /^Retry / }).waitFor({ timeout: 30_000 });
		await row(page, "Not a torrent").click();
		await inRow(page).getByText(`${ARCHIVE} sent an answer this site can't read.`).first().waitFor({ timeout: 10_000 });
		check((await page.getByRole("button", { name: /^Retry / }).count()) === 0, "a file that isn't a torrent can be retried");
		archive.setFault("resolve", { status: 404 });
		await row(page, "Tamarind by ref").click();
		await inRow(page).getByText(`${ARCHIVE} answered with an error (404). Retry to ask again.`).first().waitFor({ timeout: 10_000 });
		archive.setFault("resolve", null);
		await row(page, "Tamarind by ref").click();
		await inPlayer(page);
		await page.goBack();
		await row(page, "Tamarind by ref").waitFor({ timeout: 10_000 });

		// A magnet in the field of the results opens, and Back comes to the results as they were.
		const soFar = requests();
		await field(page).fill(`words and ${magnet(film)}`);
		await field(page).press("Enter");
		await page.getByRole("alert").filter({ hasText: "Enter a valid magnet link." }).waitFor({ timeout: 5_000 });
		await field(page).fill(magnet(film));
		await page.getByRole("button", { name: "Search", exact: true }).click();
		await inPlayer(page);
		await page.goBack();
		await row(page, "Tamarind by ref").waitFor({ timeout: 10_000 });
		check((await titles(page)).join("|") === bySize.join("|") && (await field(page).inputValue()) === FILMS, "back from a pasted magnet, the results are not as they were");
		check(requests() === soFar, `a magnet pasted on the results asked the plugins: ${asked(archive).at(-1)}`);

		// Two searches: Back asks for the first one again, and never shows rows of the other.
		await field(page).fill(SHORTS);
		await field(page).press("Enter");
		await statusReads(page, "1 result from 3 plugins");
		check((await focused(page)).startsWith("INPUT") && (await scrollY(page)) === 0, `after a second search, focus is on ${await focused(page)}`);
		check((await page.getByRole("button", { name: "Sort: Size" }).count()) === 1, "the order chosen didn't last");
		archive.setFault("search", { delayMs: 800 });
		await page.goBack();
		await waitUntil(async () => address(page).get("q") === FILMS && (await field(page).inputValue()) === FILMS, "back from the second search, the field doesn't hold the words of the first");
		check(!(await titles(page)).includes("A quokka short"), "the rows of one search show for another");
		await row(page, "Tamarind by ref").waitFor({ timeout: 10_000 });
		archive.setFault("search", null);
		check(asked(index).slice(-2).join() === `search ${SHORTS},search ${FILMS}`, `the index was asked ${asked(index).join()}`);
		await page.goForward();
		await row(page, "A quokka short").waitFor({ timeout: 10_000 });
		check((await titles(page)).join() === "A quokka short", "forward to the second search shows rows of the first");

		// No results; the same words again; a reload.
		await field(page).fill("nothing at all");
		await field(page).press("Enter");
		await page.getByText("No results for 'nothing at all'.").waitFor({ timeout: 10_000 });
		const steps = await page.evaluate(() => (globalThis as unknown as { history: { length: number } }).history.length);
		await field(page).press("Enter");
		await waitUntil(async () => asked(archive).slice(-2).every((a) => a === "search nothing at all"), "the same words again aren't asked for");
		check((await page.evaluate(() => (globalThis as unknown as { history: { length: number } }).history.length)) === steps, "the same words again made another step in the history");
		await page.reload({ waitUntil: "domcontentloaded" });
		await page.getByText("No results for 'nothing at all'.").waitFor({ timeout: 30_000 });
		check(asked(archive).slice(-3).every((a) => a === "search nothing at all"), "a reload doesn't search");
		check((await placeholders(page)).length === 0, "the results show the home box first");

		// Every plugin off in the other tab: the results end.
		await other.evaluate(([key]) => globalThis.localStorage.setItem(key, JSON.stringify({ v: 1, plugins: [] })), [PLUGINS_KEY] as const);
		await homeBox(page, "Magnet link").waitFor({ timeout: 10_000 });
		check(!address(page).has("q"), "with every plugin off the address keeps ?q=");
		// Diagnostics are written 15 s after a change, and what is written while a tab closes can be lost.
		await waitUntil(async () => (await page.evaluate(dumpStorage)).includes("plugin_added"), "the other tab's diagnostics aren't written", 20_000);
		await other.close();

		// What the visit leaves: the torrents in the history as ever, and the words nowhere.
		const kept = await page.evaluate(dumpStorage);
		check(kept.includes(film.infoHashHex), "the torrent picked isn't in the history");
		await page.waitForTimeout(5_500);
		await page.getByRole("button", { name: "Diagnostics" }).click();
		const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: "Export as JSON" }).click()]);
		const report = readFileSync(await download.path(), "utf8");
		const secrets = [FILMS, "zephyr", "quokka", "nothing at all", "tamarind", "juniper", "filler", "Nobody has", "Marrowby", "Quillfinch", "Thistle", "Nettle", "example.org", `127.0.0.1:${archive.port}`, `localhost:${archive.port}`, "/resolve", "/search?", film.infoHashHex];
		for (const secret of secrets) {
			check(!report.toLowerCase().includes(secret.toLowerCase()), `the diagnostics name "${secret}"`);
			check(!logged.some((l) => l.toLowerCase().includes(secret.toLowerCase())), `the console names "${secret}"`);
			if (["zephyr", "quokka", "nothing at all"].includes(secret)) check(!kept.includes(secret), `the browser keeps the words searched for ("${secret}")`);
		}
		for (const counter of ["search_submitted", "search_failed_unreachable", "search_result_picked", "search_resolve_failed", "plugin_added"]) check(report.includes(counter), `the diagnostics don't count ${counter}`);
		await context.close();

		// Late results: the list shows without them, and stays where it is when they arrive. On a phone.
		const phone = await visit(WITH_LATE, { touch: true });
		await phone.page.goto(PAGE, { waitUntil: "domcontentloaded" });
		await homeBox(phone.page).waitFor({ timeout: 30_000 });
		check((await placeholders(phone.page)).join() === SEARCH_WORDS, `the placeholder went through ${JSON.stringify(await placeholders(phone.page))}`);
		await search(phone.page, FILMS);
		await statusReads(phone.page, "40 results · 1 of 2 plugins answered · searching…");
		const places = () => phone.page.locator("main li").evaluateAll((all) => all.map((li) => `${Math.round((li as unknown as { getBoundingClientRect(): { y: number } }).getBoundingClientRect().y)} ${(li as unknown as { innerText: string }).innerText}`));
		const still = await places();
		await phone.page.getByRole("button", { name: "Show 2 more results" }).waitFor({ timeout: 10_000 });
		await statusReads(phone.page, "40 results from 2 plugins");
		check((await places()).join("\n") === still.join("\n"), "late results moved the rows");
		await phone.page.getByRole("button", { name: "Show 2 more results" }).click();
		await waitUntil(async () => (await titles(phone.page)).includes("Late but popular"), "Show more doesn't show the late results");
		await phone.context.close();

		// Hostile plugins don't keep the others' results back, and nothing that they do later moves a row. On a phone.
		const attacked = await visit(WITH_HOSTILE, { touch: true });
		await attacked.page.goto(PAGE, { waitUntil: "domcontentloaded" });
		await homeBox(attacked.page).waitFor({ timeout: 30_000 });
		const began = performance.now();
		await search(attacked.page, FILMS);
		await row(attacked.page, "Nobody has this one").waitFor({ timeout: 10_000 });
		const took = performance.now() - began;
		check(took < 5_000, `with hostile plugins on, the good one's results took ${Math.round(took)} ms`);
		type Box = { getBoundingClientRect(): { top: number; bottom: number; height: number }; innerText: string };
		const boxes = (selector: string) => attacked.page.locator(selector).evaluateAll((all) => all.map((el) => (({ top, bottom, height }) => ({ top, bottom, height, text: (el as unknown as Box).innerText }))((el as unknown as Box).getBoundingClientRect())));
		const statusHeight = async () => (await boxes("[data-testid=search-status]"))[0].height;
		check(/searching…$/.test(await attacked.page.getByTestId("search-status").innerText()), "every hostile plugin had answered before the rows could be looked at");
		const [rowsBefore, heightBefore] = [await boxes("main li"), await statusHeight()];
		await attacked.page.getByText("Fails late: answered with an error (503)").waitFor({ timeout: 10_000 });
		check(JSON.stringify(await boxes("main li")) === JSON.stringify(rowsBefore) && (await statusHeight()) === heightBefore, "a plugin that failed late moved the rows");
		await statusReads(attacked.page, `${rowsBefore.length} results · 3 of 5 plugins failed`, 20_000);
		check(JSON.stringify(await boxes("main li")) === JSON.stringify(rowsBefore) && (await statusHeight()) === heightBefore, "a plugin that never ends its answer moved the rows");
		check(/Trickling: no answer within 15 seconds\s+Endless: sent too much data/.test(await attacked.page.getByTestId("failed-plugins").innerText()), `the failed plugins read ${await attacked.page.getByTestId("failed-plugins").innerText()}`);
		const [below, moreBox] = [(await boxes("[data-testid=failed-plugins]"))[0].top, (await boxes("main button")).find((b) => b.text.startsWith("Show"))];
		check(below > rowsBefore.at(-1)!.bottom && moreBox !== undefined && below > moreBox.bottom, "the failed plugins aren't below the list and its button");
		const shown = await titles(attacked.page);
		check(shown.includes("Tamarind <b>uncut</b> <img src=x onerror=alert(1)>") && !shown.includes("A stolen name"), "a hostile plugin renamed another plugin's result");
		check(shown.includes("gpj. <svg onload=alert(1)>") && !shown.includes("") && !shown.includes("Into the local network"), `the hostile results read ${shown.slice(0, 6).join(" | ")}`);
		check((await attacked.page.locator("main li svg[onload]").count()) === 0, "a hostile title made an element");
		check(await attacked.page.evaluate(() => (globalThis as unknown as { document: { documentElement: { scrollWidth: number } } }).document.documentElement.scrollWidth <= 375), "a hostile title makes the page wider than the phone");
		await attacked.page.screenshot({ path: join(ROOT, "tools/e2e/results/search-hostile.png"), fullPage: false });
		await attacked.context.close();

		// Two searches in one tab's history, plugins changed in between: the kept rows are not shown for other plugins.
		const changed = await visit(TWO);
		await changed.page.goto(`${PAGE}?q=${encodeURIComponent(FILMS)}`, { waitUntil: "domcontentloaded" });
		await statusReads(changed.page, "41 results from 2 plugins", 30_000);
		const setPlugins = (stored: string) =>
			changed.page.evaluate(([key, value]) => {
				const g = globalThis as unknown as { localStorage: { setItem(k: string, v: string): void }; dispatchEvent(e: unknown): void; StorageEvent: new (t: string, o: object) => unknown };
				g.localStorage.setItem(key, value);
				g.dispatchEvent(new g.StorageEvent("storage", { key }));
			}, [PLUGINS_KEY, stored] as const);
		const ONLY_INDEX = storedPlugins({ [INDEX]: at("index.example.org") });
		const archiveAsked = archive.requests.length;
		await setPlugins(ONLY_INDEX);
		await changed.page.getByRole("button", { name: "Show more results" }).click();
		await changed.page.getByRole("button", { name: /^Show|^Searching/ }).waitFor({ state: "detached", timeout: 10_000 });
		check(archive.requests.length === archiveAsked, "a plugin removed while its results show was asked for more");
		await setPlugins(TWO);
		await row(changed.page, "Tamarind by ref").click();
		await inPlayer(changed.page);
		await setPlugins(ONLY_INDEX);
		await changed.page.goBack();
		await statusReads(changed.page, "2 results from 1 plugin");
		await changed.context.close();

		check(errors.length === 0, `the page threw: ${errors.join("; ")}`);
		check(!logged.some((l) => /hydration/i.test(l)), `hydration: ${logged.join("; ")}`);
		console.log(
			"search: mode follows the plugins live, no flash; a magnet is never sent to a plugin; copies merged, CORS refusal told and retried; late results wait without moving a row; hostile plugins don't delay, rename or move the others' results; " +
				"picks by magnet, by ref and by .torrent bytes; Back keeps rows, place and focus with no request; a pick gives way to another and closes its session; " +
				"failed rows retried; Back between two searches; nothing of a search in diagnostics, console or storage",
		);
	} finally {
		await browser.close();
		await stub.close();
	}
}

/** Notes every placeholder that the home box shows. */
function watchPlaceholder(): void {
	type El = { placeholder: string };
	const g = globalThis as unknown as { placeholders: string[]; document: { querySelector(s: string): El | null }; MutationObserver: new (f: () => void) => { observe(t: unknown, o: object): void } };
	g.placeholders = [];
	new g.MutationObserver(() => {
		const text = g.document.querySelector("textarea")?.placeholder;
		if (text && g.placeholders.at(-1) !== text) g.placeholders.push(text);
	}).observe(g.document, { subtree: true, childList: true, attributes: true, attributeFilter: ["placeholder"] });
}

/** What the page keeps in the browser, as text. */
async function dumpStorage(): Promise<string> {
	const g = globalThis as unknown as { indexedDB: { databases(): Promise<{ name: string }[]>; open(n: string): Req<Db> }; localStorage: object; sessionStorage: object };
	type Req<T> = { result: T; onsuccess: () => void; onerror: () => void };
	type Db = { objectStoreNames: Iterable<string>; transaction(s: string): { objectStore(s: string): { getAll(): Req<unknown> } }; close(): void };
	const done = <T>(req: Req<T>) => new Promise<T>((ok, no) => ((req.onsuccess = () => ok(req.result)), (req.onerror = () => no(new Error("indexedDB")))));
	const all: unknown[] = [{ ...g.localStorage }, { ...g.sessionStorage }];
	for (const { name } of await g.indexedDB.databases()) {
		const db = await done(g.indexedDB.open(name));
		for (const store of db.objectStoreNames) all.push(await done(db.transaction(store).objectStore(store).getAll()));
		db.close();
	}
	return JSON.stringify(all);
}

function check(ok: boolean, message: string): void {
	if (!ok) throw new Error(message);
}

main()
	.catch((e) => {
		failed = true;
		console.error(`search e2e: FAIL ${e instanceof Error ? (e.stack ?? e.message) : e}`);
	})
	.finally(async () => {
		await Promise.all([...plugins, ...peers].map((p) => p.close()));
		front?.close();
		site?.close();
		await gateway?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
		process.exit(failed ? 1 : 0);
	});
