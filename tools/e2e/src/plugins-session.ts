// The search plugins page (docs/design.md § 5.7) with the built site in Chromium. A plugin on this
// computer is typed by its http address; public names are https names that Chromium resolves to a
// TLS front of more fake plugins, so CORS and redirects are the browser's own.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";
import { closedPort, freePort, startFakePlugin, type FakePlugin } from "@magnet-stream/harness";
import { focused, startTlsFront, waitUntil, type TlsFront } from "./plugin-page.ts";
import { ROOT, buildSite, findChromium, serveSite, waitFor } from "./site.ts";
import { PLUGINS_KEY as STORAGE_KEY } from "./stored-plugins.ts";

const chromiumPath = findChromium();
if (!chromiumPath) {
	console.log("skip plugins e2e: no chromium (set CHROMIUM_PATH)");
	process.exit(process.env.REQUIRE_BROWSER_E2E ? 1 : 0);
}

const PRIVACY = "Plugins are made and hosted by others. A plugin that is on sees what you search for and your IP address.";
const EMPTY = "No plugins yet. Add one by its address to search from the home page.";
const ONE_FOUND = "1 plugin found. Check its host before you add it.";
const UNREACHABLE = "Can't reach this address. The server may be down, or it may not allow this site to read it.";
const UNREACHABLE_HERE = "Can't reach this address. Check that the plugin is running, and that your browser lets this site reach apps on this device.";

let site: Server | undefined;
let front: TlsFront | undefined;
let failed = false;
const dirs: string[] = [];
const plugins: FakePlugin[] = [];

async function fake(options: Parameters<typeof startFakePlugin>[0] = {}): Promise<FakePlugin> {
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
	const local = await fake();
	const films = await fake({
		manifest: { name: "Remote films" },
		list: {
			plugins: [
				{ name: "Remote films", description: "Freely licensed films.", manifest: "/manifest.json" },
				{ name: "Remote films again", manifest: "/manifest.json" },
				{ name: "Moved plugin", manifest: "https://moved.example.org/manifest.json" },
				{ name: "Home plugin", manifest: local.manifestUrl },
				{ name: "Missing plugin", manifest: "/missing.json" },
				{ name: "" },
			],
		},
	});
	const second = await fake({ manifest: { name: "Second plugin", version: "2.1.0", description: undefined } });
	const closed = await fake({ faults: { manifest: { cors: false } } });
	front = await startTlsFront(scratch("tls-"), {
		"films.example.org": films,
		"second.example.org": second,
		"moved.example.org": "https://second.example.org/manifest.json",
		"closed.example.org": closed,
	});

	const port = await freePort();
	const PAGE = `http://localhost:${port}/`;
	const siteDir = scratch("site-");
	// The page talks to no gateway and no seeder here.
	const nothing = `http://127.0.0.1:${await closedPort()}`;
	buildSite(nothing, { env: { PUBLIC_DEFAULT_GATEWAY: "cloudflare", PUBLIC_WORKER_URL: nothing } }, siteDir);
	site = await serveSite(siteDir, port);
	await waitFor(PAGE, 30_000);

	const browser = await chromium.launch({ executablePath: chromiumPath, args: ["--no-sandbox", "--disable-dev-shm-usage", "--no-proxy-server", `--host-resolver-rules=MAP *.example.org 127.0.0.1:${front.port}`] });
	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, ignoreHTTPSErrors: true });
		const errors: string[] = [];
		context.on("weberror", (e) => errors.push(e.error().message));
		const page = await context.newPage();

		const field = page.getByRole("textbox", { name: "Address of a plugin or a plugin list" });
		const find = page.getByRole("button", { name: "Find", exact: true });
		const block = page.getByTestId("found");
		const foundRow = (name: string) => block.getByRole("listitem").filter({ has: page.getByRole("button", { name: new RegExp(`^${name}(?! again)`) }) });
		const addButton = (row: Locator) => row.getByRole("button", { name: /^(Add|Added|Adding) / });
		const installed = (name: string) => page.getByRole("switch", { name: `Use ${name}` });
		const summary = page.getByTestId("plugins-summary");
		const stored = () => page.evaluate((key) => globalThis.localStorage.getItem(key), STORAGE_KEY);
		const reads = (text: string | RegExp) => page.getByText(text, { exact: typeof text === "string" }).first().waitFor({ timeout: 15_000 });
		const summaryReads = (text: string) => waitUntil(async () => (await summary.innerText()) === text, `the summary doesn't read "${text}"`);
		const look = async (address: string) => {
			await field.fill(address);
			await field.press("Enter");
		};
		const asked = () => plugins.map((p) => p.requests.length);
		const open = async (query = "?plugins", at: Page = page) => {
			await at.goto(`${PAGE}${query}`, { waitUntil: "domcontentloaded" });
			await at.getByRole("heading", { name: "Search plugins" }).waitFor({ timeout: 30_000 });
		};

		await open();
		await reads(PRIVACY);
		await reads(EMPTY);
		check((await focused(page)) === "BODY", `the page took the focus: ${await focused(page)}`);
		check((await find.getAttribute("aria-disabled")) === "true", "Find isn't marked disabled with an empty field");
		await find.click({ force: true });
		await page.getByRole("tooltip").filter({ hasText: "Type an address first" }).waitFor({ timeout: 5_000 });
		check(asked().every((n) => n === 0), "something was contacted before Find");

		// A plugin on this computer, typed without its scheme.
		await look(`127.0.0.1:${local.port}/manifest.json`);
		await reads(ONE_FOUND);
		check(!(await page.getByText(EMPTY).isVisible()), "the page says there are no plugins beside the one it found");
		const found = await foundRow("Fake plugin").innerText();
		check(found.includes(`127.0.0.1:${local.port} · 1.0.0`) && found.includes("Films that don't exist.") && !found.includes("manifest.json"), `the plugin found reads "${found}"`);
		check((await stored()) === null, "the plugin was added before Add");
		check(local.requests.length === 1, `Find made ${local.requests.length} requests`);
		const sent = local.requests[0].headers;
		check(!sent.cookie && !sent.referer && sent.origin === `http://localhost:${port}`, `the request had ${JSON.stringify(sent)}`);
		await addButton(foundRow("Fake plugin")).click();
		await block.waitFor({ state: "hidden", timeout: 5_000 });
		check((await field.inputValue()) === "", "adding one plugin didn't empty the field");
		await waitUntil(async () => (await focused(page)).startsWith("BUTTON Fake plugin"), `focus went to ${await focused(page)}, not to the new row`);
		await page.getByRole("status").filter({ hasText: "Fake plugin added." }).waitFor({ state: "attached", timeout: 5_000 });
		await summaryReads("1 plugin · 1 on");
		const row = page.getByRole("button", { name: /^Fake plugin/ });
		check((await row.getAttribute("aria-expanded")) === "false", "an added plugin's row is open before it is clicked");
		await row.click();
		await reads("Films that don't exist.");
		check((await row.getAttribute("aria-expanded")) === "true", "the row isn't marked open");
		await row.click();
		await page.getByText("Films that don't exist.").waitFor({ state: "hidden", timeout: 5_000 });

		// It stays across a reload, off as well as on.
		await open();
		await summaryReads("1 plugin · 1 on");
		await installed("Fake plugin").click();
		await summaryReads("1 plugin · all off: the home page takes magnet links only");
		await open();
		check((await installed("Fake plugin").getAttribute("aria-checked")) === "false", "a plugin turned off is on after a reload");
		const other = await context.newPage();
		await open("?plugins", other);
		// On Linux, Chromium slows down a tab that is behind another, and a click waits for its frames.
		await page.bringToFront();
		await installed("Fake plugin").click();
		await waitUntil(async () => (await other.getByRole("switch", { name: "Use Fake plugin" }).getAttribute("aria-checked")) === "true", "the other tab didn't see the plugin turned on");

		// What isn't a plugin, and what the browser doesn't let the page read.
		local.setFault("manifest", { body: '{"hello":1}' });
		await look(local.manifestUrl);
		await reads("There is no plugin at this address.");
		check((await field.getAttribute("aria-invalid")) === "true" && (await field.inputValue()) === local.manifestUrl, "the address isn't kept and marked invalid");
		await field.press("End");
		await field.press("x");
		await page.getByText("There is no plugin at this address.").waitFor({ state: "hidden", timeout: 5_000 });
		check((await field.getAttribute("aria-invalid")) === null, "typing didn't clear the error");
		local.setFault("manifest", { cors: false });
		await look(local.manifestUrl);
		await reads(UNREACHABLE_HERE);
		await look("closed.example.org/manifest.json");
		await reads(UNREACHABLE);
		check(closed.requests.length === 1 && closed.requests[0].headers.origin === `http://localhost:${port}`, "the plugin without CORS wasn't asked across origins");

		// A second press does nothing, and leaving the page gives the request up.
		local.setFault("manifest", { silent: true });
		const before = local.requests.length;
		await look(local.manifestUrl);
		await reads("Looking… If your browser asks, let this site reach apps on this device.");
		check((await find.getAttribute("aria-disabled")) === "true", "Find isn't marked disabled while looking");
		await find.click({ force: true });
		await field.press("Enter");
		await page.waitForTimeout(300);
		check(local.requests.length === before + 1, `a second press while loading made ${local.requests.length - before} requests`);
		await page.getByRole("button", { name: "Back" }).click();
		await page.getByRole("textbox", { name: "Search for a video" }).waitFor({ timeout: 10_000 });
		await waitUntil(async () => local.requests.at(-1)!.aborted, "leaving the page didn't give the request up");
		await page.goBack();
		await summaryReads("1 plugin · 1 on");
		check(!(await page.getByText("Looking…").isVisible()), "the page came back still looking");
		await page.goForward();
		await page.getByRole("textbox", { name: "Search for a video" }).waitFor({ timeout: 10_000 });
		local.setFault("manifest", null);
		await open();

		// A list: nothing is asked or added before its own press.
		const [localAsked, secondAsked] = [local.requests.length, second.requests.length];
		await look("films.example.org/list.json");
		await reads("'Fake list' lists 6 plugins. Add the ones you want.");
		await reads("1 entry couldn't be read.");
		check((await block.getByRole("listitem").count()) === 5, "the list doesn't show its five readable entries");
		await foundRow("Home plugin").getByText("Can't be added from a list: its address is on your own computer.").waitFor();
		check((await addButton(foundRow("Home plugin")).count()) === 0, "a plugin on this computer can be added from a list");
		check(films.requests.map((r) => r.path).join() === "/list.json" && local.requests.length === localAsked && second.requests.length === secondAsked, "a list's plugins were asked for before their press");
		check(!(await installed("Remote films").count()), "a list's plugin was added without its press");

		await addButton(foundRow("Remote films")).click();
		await installed("Remote films").waitFor({ timeout: 10_000 });
		await waitUntil(async () => (await focused(page)) === "BUTTON Added Remote films", `after adding, focus is on ${await focused(page)}`);
		check((await addButton(foundRow("Remote films")).getAttribute("aria-disabled")) === "true", "Added isn't marked disabled");
		check((await addButton(foundRow("Remote films again")).innerText()) === "Added", "the same address named twice isn't added in both rows");
		check((await block.count()) === 1 && (await field.inputValue()) === "films.example.org/list.json", "adding from a list closed it or emptied the field");
		const filmsAsked = films.requests.length;
		await addButton(foundRow("Remote films")).click({ force: true });
		await page.waitForTimeout(300);
		check(films.requests.length === filmsAsked, "a press on Added asked again");

		// An entry that redirects to another host isn't added by one press, nor by a double click: the row shows where it ends first.
		await addButton(foundRow("Moved plugin")).dblclick();
		await foundRow("Moved plugin").getByText("Not added yet: its address leads to another host, second.example.org. Press Add again to add it from there.").waitFor({ timeout: 10_000 });
		check((await foundRow("Moved plugin").innerText()).includes("second.example.org · 2.1.0"), "the redirected entry doesn't show its real host");
		check((await focused(page)) === "BUTTON Add Moved plugin", `after a redirect, focus is on ${await focused(page)}`);
		await page.waitForTimeout(500);
		check((await installed("Second plugin").count()) === 0, "a plugin on another host than the one shown was added by one press");
		await page.setViewportSize({ width: 375, height: 667 });
		check(await page.evaluate(() => (globalThis as unknown as { document: { documentElement: { scrollWidth: number } } }).document.documentElement.scrollWidth <= 375), "a redirected entry is wider than a phone");
		await page.setViewportSize({ width: 1280, height: 800 });
		// Then it is added by where it ends, and known by where it was asked.
		await page.keyboard.press("Enter");
		await installed("Second plugin").waitFor({ timeout: 10_000 });
		check(second.requests.length === secondAsked + 1, "the second press asked for the plugin again");
		await waitUntil(async () => (await addButton(foundRow("Moved plugin")).innerText()) === "Added", "the redirected entry doesn't read Added");
		const moved = await foundRow("Moved plugin").innerText();
		check(moved.includes("second.example.org · 2.1.0"), `the redirected entry reads "${moved}"`);
		await addButton(foundRow("Missing plugin")).click();
		await foundRow("Missing plugin").getByText("This address answered with an error (404).").waitFor({ timeout: 10_000 });
		check((await addButton(foundRow("Missing plugin")).innerText()) === "Add", "Add didn't come back after a failure");
		await summaryReads("3 plugins · 3 on");

		await block.getByRole("button", { name: "Close" }).click();
		await block.waitFor({ state: "hidden", timeout: 5_000 });
		check((await focused(page)).startsWith("INPUT"), `after Close, focus is on ${await focused(page)}`);
		await open();
		await look("films.example.org/list.json");
		await reads("'Fake list' lists 6 plugins. Add the ones you want.");
		for (const name of ["Remote films", "Moved plugin"]) check((await addButton(foundRow(name)).innerText()) === "Added", `${name} isn't Added when the list is opened again`);

		await look("films.example.org/manifest.json");
		await reads(ONE_FOUND);
		check((await addButton(foundRow("Remote films")).innerText()) === "Added", "an installed plugin found by its address doesn't read Added");
		// Only the host of an address is shown: the rest may hold a key.
		await look("films.example.org/manifest.json?key=s3cr3t");
		await waitUntil(async () => (await addButton(foundRow("Remote films")).innerText()) === "Add", "another address of the plugin doesn't read Add");
		check(!(await page.locator("body").innerText()).includes("s3cr3t"), "the page shows more of an address than its host");

		// Removal, in this tab and in the other.
		const remove = async (name: string) => {
			await page.getByRole("button", { name: `Remove ${name}` }).click();
			await page.waitForTimeout(500);
			await page.getByRole("button", { name: "Delete", exact: true }).click();
			await installed(name).waitFor({ state: "hidden", timeout: 10_000 });
		};
		await remove("Fake plugin");
		await waitUntil(async () => (await focused(page)) === "BUTTON Remove Remote films", `after a removal, focus is on ${await focused(page)}`);
		await other.getByRole("switch", { name: "Use Fake plugin" }).waitFor({ state: "hidden", timeout: 5_000 });
		await remove("Second plugin");
		await waitUntil(async () => (await focused(page)) === "BUTTON Remove Remote films", `after removing the last row, focus is on ${await focused(page)}`);
		await remove("Remote films");
		await waitUntil(async () => (await focused(page)).startsWith("INPUT"), `after removing every row, focus is on ${await focused(page)}`);
		await block.getByRole("button", { name: "Close" }).click();
		await reads(EMPTY);
		await other.getByText(EMPTY).waitFor({ timeout: 5_000 });
		await other.close();

		// The addresses: the Library comes first, then the plugins; a search with no plugin on goes home.
		await page.goto(`${PAGE}?plugins&library=saved`, { waitUntil: "domcontentloaded" });
		await page.getByRole("heading", { name: "Library" }).waitFor({ timeout: 30_000 });
		await open(`?magnet=${encodeURIComponent(`magnet:?xt=urn:btih:${"1".repeat(40)}`)}&plugins`);
		await page.goto(`${PAGE}?q=films`, { waitUntil: "domcontentloaded" });
		await page.locator('textarea[aria-label="Magnet link"]').waitFor({ timeout: 30_000 });
		check(errors.length === 0, `the page threw: ${errors.join("; ")}`);

		// A browser that keeps nothing: the plugins last as long as the page, and it says so.
		const forgetful = await browser.newContext();
		await forgetful.addInitScript((key) => {
			type Store = { getItem(k: string): string | null };
			const storage = (globalThis as unknown as { Storage: { prototype: Store } }).Storage.prototype;
			const get = storage.getItem;
			storage.getItem = function (this: Store, k: string) {
				if (k === key) throw new Error("blocked");
				return get.call(this, k);
			};
		}, STORAGE_KEY);
		const blank = await forgetful.newPage();
		await open("?plugins", blank);
		await blank.getByText("This browser doesn't keep data for this site: plugins are forgotten when you close the tab.").waitFor({ timeout: 5_000 });

		console.log(
			"plugins: nothing contacted before Find, nothing added before Add; added from an address and from a list (a loopback entry refused, one on another host than shown added by a second press only), " +
				"kept across reloads and tabs, turned off and removed with focus kept; a plugin without CORS, one that isn't a plugin, a second press and leaving the page; only the host of an address shown",
		);
	} finally {
		await browser.close();
	}
}

function check(ok: boolean, message: string): void {
	if (!ok) throw new Error(message);
}

main()
	.catch((e) => {
		failed = true;
		console.error(`plugins e2e: FAIL ${e instanceof Error ? e.message : e}`);
	})
	.finally(async () => {
		await Promise.all(plugins.map((p) => p.close()));
		front?.close();
		site?.close();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
		process.exit(failed ? 1 : 0);
	});
