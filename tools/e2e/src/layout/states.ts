// The table of screens and states the layout e2e checks (U5-01, U5-05;
// docs/design.md §5, §6, §6.3): each one a name and a function that drives
// a fresh page (its own browser context, so its own OPFS, IndexedDB and
// localStorage) there. The session runs each state at both reference
// viewports (375×667 touch, 1920×1080 mouse) and measures, checks and
// shoots it light and dark; `refresh` brings back, before measuring and
// before each shot, what hides by itself (the player's controls, an armed
// ConfirmDelete, a tooltip). Every wait is for a condition, none a fixed
// sleep.
//
// Reached hermetically: fake peers (fixtures.ts), the site's production
// build with the Cast test hook (the fake adapter of cast-fake.ts drives the
// Cast states), OPFS planted for a partial saved video (opfs-probe.ts), and
// the Preferences' localStorage keys. Nothing is faked in the DOM.

import type { Locator, Page } from "playwright-core";
import { fakeCast } from "../cast-fake.ts";
import { plantSaved } from "../opfs-probe.ts";
import type { Expected } from "./checks.ts";
import type { LayoutFixtures } from "./fixtures.ts";

export type Viewport = "mobile" | "desktop";

/** docs/design.md §2: iPhone SE (touch) and a 1920×1080 desktop (mouse). */
export const VIEWPORTS: Record<Viewport, { width: number; height: number; touch: boolean }> = {
	mobile: { width: 375, height: 667, touch: true },
	desktop: { width: 1920, height: 1080, touch: false },
};

export interface StateEnv {
	/** The site's root URL. */
	base: string;
	fixtures: LayoutFixtures;
	viewport: Viewport;
}

export interface LayoutState {
	name: string;
	/** Which fix task's screens (docs/design-audit.md groups). */
	area: "home" | "library" | "select" | "player" | "cast" | "menus";
	/** localStorage set before the site's scripts run (the Preferences: `mw-save-pieces`, `mw-incognito`, …). */
	storage?: Record<string, string>;
	/** Only at this viewport (default: both). */
	only?: Viewport;
	/** A menu, dialog or tooltip is open: the viewport is shot, not the full page (a full-page shot may move popovers). */
	overlay?: boolean;
	/** A menu or dialog is open (not a tooltip): checks.ts asks the page to say so (`overlayOpen`), and no state passes without it. */
	modal?: boolean;
	/**
	 * The targets this state is about, which must be measured and reachable
	 * at that viewport (checks.ts `missing`): a hidden control bar or a menu
	 * that didn't open fails instead of passing with nothing to check.
	 */
	expect(viewport: Viewport): Expected[];
	enter(page: Page, env: StateEnv): Promise<void>;
	/** Before measuring and before each shot: bring back what hides by itself (idempotent: nothing to do when it shows). */
	refresh?(page: Page, env: StateEnv): Promise<void>;
}

/** The Cast machine's timeouts in this session: long, so a state holds while it is shot (the error line too). */
export const CAST_TIMEOUTS = { pickMs: 120_000, connectMs: 120_000, loadMs: 120_000, statusMs: 300_000, rejoinMs: 8_000, disconnectMs: 5_000, errorMs: 120_000 };
const DEVICE = "Living Room TV";
/** The longest name the Cast machine keeps (64 characters, `deviceLabel`). */
const LONG_DEVICE = "Living Room TV - Samsung QN90B Neo QLED 65 inch upstairs on left";
const SAVE = { "mw-save-pieces": "on" };

// --- Navigation ---

type Win = { navigator: { serviceWorker: { controller: unknown } } };

/** Home, with the streaming worker in control (the native player needs it). */
async function home(page: Page, env: StateEnv): Promise<void> {
	await page.goto(env.base, { waitUntil: "domcontentloaded" });
	await page.locator('textarea[aria-label="Magnet link"]').waitFor({ timeout: 30_000 });
	await until(() => page.evaluate(() => (globalThis as unknown as Win).navigator.serviceWorker.controller !== null), 10_000).catch(() => {});
}

/** The page at `?<params>` (after home, so the worker controls it). */
async function open(page: Page, env: StateEnv, params: Record<string, string>): Promise<void> {
	await home(page, env);
	await page.goto(`${env.base}?${new URLSearchParams(params)}`, { waitUntil: "domcontentloaded" });
}

const region = (page: Page) => page.locator('[aria-label="Video player"]');
const speedTag = (page: Page, state?: string) => page.locator(`[data-testid="speed-tag"]${state ? `[data-state="${state}"]` : ""}`);
const currentMs = async (page: Page) => Number((await region(page).getAttribute("data-current-ms")) ?? -1);

/** The player page of a magnet (`file` for a directory torrent). */
async function video(page: Page, env: StateEnv, magnet: string, file?: number): Promise<void> {
	await open(page, env, file === undefined ? { magnet } : { magnet, file: String(file) });
	await page.getByTestId("progress-block").waitFor({ timeout: 60_000 });
	await region(page).waitFor({ timeout: 60_000 });
}

/** Wait for the whole file (the speed tag says Complete). */
async function complete(page: Page): Promise<void> {
	await speedTag(page, "complete").waitFor({ timeout: 120_000 });
	await page.getByText("· complete", { exact: false }).first().waitFor({ timeout: 10_000 });
}

/** Press the big play button and wait for the clock to move. */
async function play(page: Page): Promise<void> {
	await page.locator('button.size-16[aria-label="Play"]').click({ timeout: 90_000 });
	await until(async () => (await currentMs(page)) > 1_000, 90_000);
}

/** The player's control bar shown (it hides while playing): a pointer move over the picture, then the bar opaque and clickable. */
async function showControls(page: Page): Promise<void> {
	const box = await region(page).boundingBox();
	if (!box) return;
	await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
	await page.mouse.move(box.x + box.width / 2 + 2, box.y + box.height / 3 + 2);
	await controlsShown(page);
}

type Shown = { querySelector(s: string): { parentElement: unknown } | null };
type Styles = { getComputedStyle(el: unknown): { opacity: string; pointerEvents: string } };

/** The control bar (the seek bar's parent) fully shown: its 200 ms fade over, taking clicks. */
async function controlsShown(page: Page): Promise<void> {
	await page.waitForFunction(
		() => {
			const g = globalThis as unknown as Styles & { document: Shown };
			const bar = g.document.querySelector('[aria-label="Video player"] [role="slider"][aria-label="Seek"]')?.parentElement;
			if (!bar) return true; // no bar (the can't-play overlay): nothing to show
			const style = g.getComputedStyle(bar);
			return style.opacity === "1" && style.pointerEvents !== "none";
		},
		undefined,
		{ timeout: 5_000, polling: "raf" },
	);
}

/** A control of the player (shown first), clicked (`force`: an `aria-disabled` one, which Playwright won't click otherwise). */
async function control(page: Page, control: Locator, force = false): Promise<void> {
	await showControls(page);
	await control.click({ timeout: 10_000, force });
}

/** Saved: the clip complete and a partial video planted; History: the clip and the show. Needs SAVE. */
async function library(page: Page, env: StateEnv, tab: "saved" | "history"): Promise<void> {
	await video(page, env, env.fixtures.magnets.fast);
	await complete(page);
	await page.getByRole("button", { name: "Home" }).click();
	await open(page, env, { magnet: env.fixtures.magnets.show });
	await page.getByRole("heading", { level: 1 }).waitFor({ timeout: 60_000 });
	await page.getByRole("button", { name: "Home" }).click();
	await page.locator('textarea[aria-label="Magnet link"]').waitFor({ timeout: 30_000 });
	await plantSaved(page, "e".repeat(40), { name: "Partial.Download.2023.1080p.BluRay.x265.mkv", pieceLength: 64 * 1024, pieces: 40, have: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13] });
	await page.goto(`${env.base}?library=${tab}`, { waitUntil: "domcontentloaded" });
	if (tab === "saved") await page.getByTestId("saved-summary").waitFor({ timeout: 30_000 });
	else await page.getByRole("searchbox", { name: "Search the history" }).waitFor({ timeout: 30_000 });
	await page.getByRole("listitem").first().waitFor({ timeout: 15_000 });
}

/** A Cast session up to `to` on a complete clip (default the fast one) to `device`, through the fake adapter. */
async function cast(page: Page, env: StateEnv, to: "available" | "connecting" | "playing" | "failed", magnet = env.fixtures.magnets.fast, device = DEVICE): Promise<void> {
	const fake = fakeCast(page);
	await video(page, env, magnet);
	await complete(page);
	await play(page);
	await until(async () => (await fake.calls("setCastable")).some((c) => c.value === true), 30_000);
	await fake.emit({ type: "devices", available: true });
	const button = region(page).getByRole("button", { name: "Cast to a device" });
	await showControls(page);
	await button.waitFor({ timeout: 10_000 });
	if (to === "available") return;
	await button.click();
	await fake.session("sessionStarting", { device });
	await page.getByTestId("cast-line").filter({ hasText: "Connecting to" }).waitFor({ timeout: 10_000 });
	if (to === "connecting") return;
	await fake.session("sessionStarted", { device });
	await until(async () => (await region(page).getAttribute("data-cast")) === "loading", 10_000);
	if (to === "failed") {
		await fake.session("loadFailed", { reason: "error" });
		await page.locator('[data-testid="cast-line"][data-kind="error"]').waitFor({ timeout: 10_000 });
		return;
	}
	const load = (await fake.calls("load")).at(-1) as { seq?: number; rate?: number } | undefined;
	await fake.session("mediaStatus", { state: "playing", at: 8_000, duration: 40_000, rate: load?.rate ?? 1, ack: load?.seq ?? 0 });
	await page.getByTestId("cast-title").waitFor({ timeout: 10_000 });
}

/**
 * The MKV with an SRT track, playing in libmedia, its subtitle track known:
 * on desktop the bar's Subtitles button shows; below `sm` there is none
 * (design §6: subtitles are a row of the ⚙ menu), so the player is enough.
 */
async function subtitled(page: Page, env: StateEnv): Promise<void> {
	await video(page, env, env.fixtures.magnets.subtitled);
	await page.locator('[aria-label="Video player"][data-player="libmedia"]').waitFor({ state: "attached", timeout: 60_000 });
	await play(page);
	if (env.viewport === "desktop") await region(page).locator('button[aria-label^="Subtitles ("]').waitFor({ state: "attached", timeout: 30_000 });
}

/** The player's ⚙ menu, opened (over the page below `sm`, in the frame from `sm` up: design §6.1). */
async function settings(page: Page): Promise<void> {
	await showControls(page);
	await menu(page, region(page).locator('button.control[aria-label="Settings"]'));
}

/** Open a menu from its trigger and wait for it. */
async function menu(page: Page, trigger: Locator): Promise<void> {
	await trigger.click({ timeout: 15_000 });
	await page.getByRole("menu").first().waitFor({ timeout: 5_000 });
}

/** The clip `magnet` complete and saved (needs SAVE), then the Library's Saved tab. */
async function saved(page: Page, env: StateEnv, magnet: string): Promise<void> {
	await video(page, env, magnet);
	await complete(page);
	await page.getByRole("button", { name: "Home" }).click();
	await page.locator('textarea[aria-label="Magnet link"]').waitFor({ timeout: 30_000 });
	await page.goto(`${env.base}?library=saved`, { waitUntil: "domcontentloaded" });
	await page.getByTestId("saved-summary").waitFor({ timeout: 30_000 });
	await page.getByRole("listitem").first().waitFor({ timeout: 15_000 });
}

/** Arm a ConfirmDelete (again, when its 4 s ran out): `trash` the first button, `armed` the confirm. */
async function arm(page: Page, trash: Locator, armed: Locator): Promise<void> {
	if (await armed.isVisible()) return;
	await trash.click();
	await armed.waitFor({ timeout: 3_000 });
	// The confirm ignores clicks for 400 ms; nothing to wait for in a picture.
}

async function until(test: () => Promise<boolean>, timeoutMs: number): Promise<void> {
	const by = Date.now() + timeoutMs;
	while (Date.now() < by) {
		if (await test().catch(() => false)) return;
		await new Promise((r) => setTimeout(r, 200));
	}
	throw new Error(`a wait of ${timeoutMs} ms ran out`);
}

// --- The states ---

const savedTrash = (page: Page) => page.locator('li button[data-confirm-delete][aria-label^="Delete "]').first();
const clearTrash = (page: Page) => page.locator('button[data-confirm-delete]', { hasText: "Clear history" });
const diagnosticsDelete = (page: Page) => page.getByRole("menuitem", { name: "Delete diagnostics" });

// What each state must show (checks.ts `missing`; kinds are roles, or tags without one).
const t = (kind: string, name: string | RegExp, variant?: string): Expected => (variant ? { kind, name, variant } : { kind, name });
const HOME_TOP = [t("button", "Library"), t("button", "Diagnostics"), t("button", "Toggle theme")];
const LIBRARY_TOP = [t("button", "Back"), t("button", "Toggle theme"), t("tab", "Saved"), t("tab", "History")];
const PLAYER_TOP = [t("button", "Home"), t("button", "Toggle theme")];
/** The control bar, shown (design §6: Back/Forward 10 s and the volume from `sm` up only). `download`: `a` once complete, `link` before. */
const bar = (v: Viewport, download: "a" | "link") => [
	t("button", /^(Play|Pause)$/),
	t("slider", "Seek"),
	t(download, /^Download /),
	t("button", "Settings"),
	t("button", /^(Full screen|Exit full screen)$/),
	...(v === "desktop" ? [t("button", "Back 10 seconds"), t("button", "Forward 10 seconds"), t("button", /^(Mute|Unmute)$/), t("slider root", "Volume")] : []),
];
const SPEED_TAG = t("button", /^Download (speed|complete)/);
const MENU_HOME = (name: string) => [t("menuitem", name)];

export const STATES: LayoutState[] = [
	// Home (U5-02).
	{ name: "home-idle", area: "home", expect: () => [...HOME_TOP, t("textarea", "Magnet link"), t("button", "Open a .torrent file"), t("button", "Preferences")], enter: home },
	{
		name: "home-looking-up",
		area: "home",
		expect: () => [...HOME_TOP, t("button", "Preferences")],
		enter: async (page, env) => {
			await open(page, env, { magnet: env.fixtures.magnets.waiting });
			await page.getByTestId("lookup-progress").filter({ hasText: "Looking for the file list" }).waitFor({ timeout: 30_000 });
		},
	},
	{
		name: "home-error",
		area: "home",
		expect: () => [...HOME_TOP, t("textarea", "Magnet link"), t("button", "Retry")],
		enter: async (page, env) => {
			await open(page, env, { magnet: env.fixtures.magnets.dead });
			await page.getByTestId("lookup-error").waitFor({ timeout: 45_000 });
		},
	},
	{
		name: "preferences-menu",
		area: "home",
		overlay: true,
		modal: true,
		storage: { "mw-save-pieces": "on" },
		expect: () => [t("menuitemcheckbox", "Share with peers"), t("menuitemcheckbox", "Save partial video chunks"), t("menuitemcheckbox", "Incognito")],
		enter: async (page, env) => {
			await home(page, env);
			await menu(page, page.getByRole("button", { name: "Preferences" }));
		},
	},

	// Library (U5-02).
	{
		name: "library-saved-empty",
		area: "library",
		expect: () => LIBRARY_TOP,
		enter: async (page, env) => {
			await open(page, env, { library: "saved" });
			await page.getByText("Nothing saved yet.", { exact: false }).waitFor({ timeout: 30_000 });
		},
	},
	{
		name: "library-history-empty",
		area: "library",
		expect: () => LIBRARY_TOP,
		enter: async (page, env) => {
			await open(page, env, { library: "history" });
			await page.getByText("Nothing here yet.", { exact: false }).waitFor({ timeout: 30_000 });
		},
	},
	{
		name: "library-history-empty-incognito",
		area: "library",
		storage: { "mw-incognito": "on" },
		expect: () => LIBRARY_TOP,
		enter: async (page, env) => {
			await open(page, env, { library: "history" });
			await page.getByText("Incognito is on", { exact: false }).waitFor({ timeout: 30_000 });
		},
	},
	{
		name: "library-saved",
		area: "library",
		storage: SAVE,
		expect: () => [
			...LIBRARY_TOP,
			t("switch", "Complete only"),
			t("button", "Delete all"),
			t("button", /^Example\.Clip/),
			t("button", /^Download Example\.Clip/),
			t("button", /^Delete Example\.Clip/),
			t("button", /^Partial\.Download/),
		],
		enter: (page, env) => library(page, env, "saved"),
	},
	{
		name: "library-saved-complete-only",
		area: "library",
		storage: SAVE,
		expect: () => [...LIBRARY_TOP, t("switch", "Complete only"), t("button", /^Example\.Clip/), t("button", /^Delete Example\.Clip/)],
		enter: async (page, env) => {
			await library(page, env, "saved");
			await page.getByRole("switch", { name: "Complete only" }).click();
			await page.getByRole("button", { name: /^Partial\.Download/ }).waitFor({ state: "hidden", timeout: 5_000 });
		},
	},
	{
		name: "library-saved-delete-armed",
		area: "library",
		storage: SAVE,
		expect: () => [...LIBRARY_TOP, t("button", /^Delete$/, "destructive"), t("button", /^Partial\.Download/)],
		enter: (page, env) => library(page, env, "saved"),
		refresh: (page) => arm(page, savedTrash(page), page.getByRole("button", { name: "Delete", exact: true })),
	},
	{
		name: "library-history",
		area: "library",
		storage: SAVE,
		expect: () => [
			...LIBRARY_TOP,
			t("searchbox", "Search the history"),
			t("button", "Clear history"),
			t("button", /^The\.Show/),
			t("button", /^Remove The\.Show/),
			t("button", /^Example\.Clip/),
		],
		enter: (page, env) => library(page, env, "history"),
	},
	{
		name: "library-history-incognito",
		area: "library",
		storage: SAVE,
		expect: () => [...LIBRARY_TOP, t("searchbox", "Search the history"), t("button", /^The\.Show/), t("button", /^Example\.Clip/)],
		enter: async (page, env) => {
			await library(page, env, "history");
			await page.evaluate(() => globalThis.localStorage.setItem("mw-incognito", "on"));
			await page.reload({ waitUntil: "domcontentloaded" });
			await page.getByText("Incognito is on: nothing is being added.").waitFor({ timeout: 15_000 });
			await page.getByRole("listitem").first().waitFor({ timeout: 15_000 });
		},
	},
	{
		name: "library-history-search",
		area: "library",
		storage: SAVE,
		expect: () => [...LIBRARY_TOP, t("searchbox", "Search the history"), t("button", /^The\.Show/)],
		enter: async (page, env) => {
			await library(page, env, "history");
			await page.getByRole("searchbox", { name: "Search the history" }).fill("show");
			await page.getByRole("button", { name: /^Example\.Clip/ }).waitFor({ state: "hidden", timeout: 5_000 });
		},
	},
	{
		name: "library-history-no-match",
		area: "library",
		storage: SAVE,
		expect: () => [...LIBRARY_TOP, t("searchbox", "Search the history"), t("button", "Clear history")],
		enter: async (page, env) => {
			await library(page, env, "history");
			await page.getByRole("searchbox", { name: "Search the history" }).fill("nothing-like-it");
			await page.getByText("No match for 'nothing-like-it'.").waitFor({ timeout: 5_000 });
		},
	},
	{
		name: "library-history-clear-armed",
		area: "library",
		storage: SAVE,
		expect: () => [...LIBRARY_TOP, t("button", "Clear history", "destructive"), t("button", /^The\.Show/)],
		enter: (page, env) => library(page, env, "history"),
		refresh: (page) => arm(page, clearTrash(page), page.locator("button:not([data-confirm-delete])", { hasText: "Clear history" })),
	},

	// File select (U5-04).
	{
		name: "file-select",
		area: "select",
		expect: () => [...PLAYER_TOP, t("searchbox", "Filter videos by name"), t("button", "Expand all"), t("button", "Collapse all"), t("button", /^Season 1/), t("button", /^Trailer\.mkv/)],
		enter: async (page, env) => {
			await open(page, env, { magnet: env.fixtures.magnets.show });
			await page.getByRole("searchbox", { name: "Filter videos by name" }).waitFor({ timeout: 60_000 });
		},
	},
	{
		name: "file-select-filtered",
		area: "select",
		expect: () => [...PLAYER_TOP, t("searchbox", "Filter videos by name"), t("button", /^The\.Show\.2024\.S01E01/)],
		enter: async (page, env) => {
			await open(page, env, { magnet: env.fixtures.magnets.show });
			await page.getByRole("searchbox", { name: "Filter videos by name" }).fill("E0");
			await page.getByText("of 9 videos match", { exact: false }).waitFor({ timeout: 5_000 });
		},
	},

	// Player page (U5-03).
	{
		name: "player-loading",
		area: "player",
		expect: () => [...PLAYER_TOP, t("button", "Play"), SPEED_TAG],
		enter: async (page, env) => {
			await video(page, env, env.fixtures.magnets.stalled);
			await speedTag(page, "measuring").waitFor({ timeout: 10_000 });
			// The peer connected (it never unchokes): the details line counts it.
			await page.getByText("(1 connections)", { exact: false }).waitFor({ timeout: 15_000 });
		},
	},
	{
		name: "player-playing",
		area: "player",
		expect: (v) => [...PLAYER_TOP, ...bar(v, "link"), SPEED_TAG],
		enter: async (page, env) => {
			await video(page, env, env.fixtures.magnets.paced);
			await play(page);
			await speedTag(page, "rate").waitFor({ timeout: 30_000 });
		},
		refresh: showControls,
	},
	{
		name: "player-complete",
		area: "player",
		expect: (v) => [...PLAYER_TOP, ...bar(v, "a"), SPEED_TAG],
		enter: async (page, env) => {
			await video(page, env, env.fixtures.magnets.fast);
			await complete(page);
			await play(page);
			await control(page, region(page).locator('button.control[aria-label="Pause"]'));
		},
		refresh: showControls,
	},
	{
		name: "player-error",
		area: "player",
		expect: () => [...PLAYER_TOP, t("a", /^Download Broken\.Video/), SPEED_TAG],
		enter: async (page, env) => {
			await video(page, env, env.fixtures.magnets.broken);
			await page.getByText("This video can't be played here").waitFor({ timeout: 90_000 });
			await complete(page);
		},
	},
	{
		name: "speed-tag-tooltip",
		area: "player",
		overlay: true,
		expect: (v) => [...PLAYER_TOP, ...bar(v, "link"), SPEED_TAG],
		enter: async (page, env) => {
			await video(page, env, env.fixtures.magnets.paced);
			await speedTag(page, "rate").waitFor({ timeout: 60_000 });
		},
		refresh: async (page, env) => {
			if (await page.getByTestId("speed-tag-detail").isVisible()) return;
			const tag = speedTag(page).locator("button");
			await tag.scrollIntoViewIfNeeded();
			// A tap on touch (design §4.1: a tap opens the tooltip there); a click would also hover it, then toggle it shut.
			if (env.viewport === "mobile") await tag.tap();
			else await tag.click();
			await page.getByTestId("speed-tag-detail").waitFor({ timeout: 3_000 });
		},
	},
	{
		name: "download-tooltip",
		area: "player",
		overlay: true,
		expect: (v) => [...PLAYER_TOP, ...bar(v, "link")],
		enter: async (page, env) => {
			await video(page, env, env.fixtures.magnets.paced);
			await region(page).locator('.control[aria-label^="Download "][aria-disabled="true"]').waitFor({ timeout: 30_000 });
		},
		refresh: async (page) => {
			const tip = page.getByRole("tooltip").filter({ hasText: "Available when fully downloaded" });
			if (await tip.first().isVisible()) return;
			await control(page, region(page).locator('.control[aria-label^="Download "]'), true);
			await tip.first().waitFor({ timeout: 3_000 });
		},
	},
	{
		name: "settings-menu",
		area: "player",
		overlay: true,
		modal: true,
		expect: () => [t("menuitem", /^Speed/)],
		enter: async (page, env) => {
			await video(page, env, env.fixtures.magnets.fast);
			await complete(page);
			await settings(page);
		},
	},
	{
		name: "speed-panel",
		area: "player",
		overlay: true,
		modal: true,
		expect: () => [t("menuitem", "Back to settings"), t("slider root", "Playback speed"), t("button", "Faster"), t("radio", "1.25"), t("radio", "3")],
		enter: async (page, env) => {
			await video(page, env, env.fixtures.magnets.fast);
			await complete(page);
			await settings(page);
			await page.getByRole("menuitem", { name: /Speed/ }).click();
			await page.locator('[role="menu"] [role="slider"]').first().waitFor({ timeout: 5_000 });
		},
	},
	{
		name: "player-subtitled",
		area: "player",
		expect: (v) => [...PLAYER_TOP, ...bar(v, "a"), ...(v === "desktop" ? [t("button", /^Subtitles \(/)] : [])],
		enter: async (page, env) => {
			await subtitled(page, env);
		},
		refresh: showControls,
	},
	{
		// Desktop: the bar's Subtitles menu. Mobile: ⚙ › Subtitles, the panel in place of the list (design §6.1).
		name: "subtitles-menu",
		area: "player",
		overlay: true,
		modal: true,
		expect: (v) => [t("menuitemradio", "Off"), t("menuitemradio", /^English/), ...(v === "mobile" ? [t("menuitem", "Back to settings")] : [])],
		enter: async (page, env) => {
			await subtitled(page, env);
			await control(page, region(page).locator('button.control[aria-label="Pause"]'));
			if (env.viewport === "desktop") {
				await menu(page, region(page).locator('button[aria-label^="Subtitles ("]'));
				return;
			}
			await settings(page);
			await page.locator('[role="menu"] [data-settings-row="subtitles"]').click();
			await page.getByRole("menuitem", { name: "Back to settings" }).waitFor({ timeout: 5_000 });
			await page.locator('[role="menu"] [role="menuitemradio"]').first().waitFor({ timeout: 5_000 });
		},
	},
	{
		// Mobile: the ⚙ list with its "Subtitles · …" row (design §6.1); desktop: Speed only.
		name: "settings-menu-subtitled",
		area: "player",
		overlay: true,
		modal: true,
		expect: (v) => [t("menuitem", /^Speed/), ...(v === "mobile" ? [t("menuitem", /^Subtitles/)] : [])],
		enter: async (page, env) => {
			await subtitled(page, env);
			await control(page, region(page).locator('button.control[aria-label="Pause"]'));
			await settings(page);
			if (env.viewport === "mobile") await page.locator('[role="menu"] [data-settings-row="subtitles"]').waitFor({ timeout: 5_000 });
		},
	},

	// Cast (U5-03; the button and overlay are shared files, see the audit).
	{
		name: "cast-available",
		area: "cast",
		expect: (v) => [...PLAYER_TOP, ...bar(v, "a"), t("button", "Cast to a device")],
		enter: (page, env) => cast(page, env, "available"),
		refresh: showControls,
	},
	{
		name: "cast-connecting",
		area: "cast",
		expect: (v) => [...PLAYER_TOP, ...bar(v, "a"), t("button", /^Connecting to .*: cast menu$/)],
		enter: (page, env) => cast(page, env, "connecting"),
		refresh: showControls,
	},
	{
		name: "cast-menu",
		area: "cast",
		overlay: true,
		modal: true,
		expect: () => [t("menuitem", "Cancel")],
		enter: async (page, env) => {
			await cast(page, env, "connecting");
			await menu(page, region(page).getByRole("button", { name: /: cast menu$/ }));
		},
	},
	{
		name: "cast-playing",
		area: "cast",
		expect: (v) => [...PLAYER_TOP, ...bar(v, "a"), t("button", /^Playing on .*: cast menu$/)],
		enter: (page, env) => cast(page, env, "playing"),
		refresh: showControls,
	},
	{
		name: "cast-failure",
		area: "cast",
		expect: (v) => [...PLAYER_TOP, ...bar(v, "a")],
		enter: (page, env) => cast(page, env, "failed"),
		refresh: showControls,
	},

	// Long names (U5-05): file and torrent names are never cut, they wrap at separators (design §7); the cast still's title takes two lines at most (§6.3).
	{
		name: "long-names-file-select",
		area: "select",
		expect: () => [...PLAYER_TOP, t("button", /^Season 01 - The Extended/), t("button", /^The\.Extraordinarily\.Long/)],
		enter: async (page, env) => {
			await open(page, env, { magnet: env.fixtures.magnets.longShow });
			await page.getByRole("button", { name: /^The\.Extraordinarily\.Long/ }).first().waitFor({ timeout: 60_000 });
		},
	},
	{
		// The title block: the folders line and the file name (noise: the can't-play overlay under it).
		name: "long-names-player",
		area: "player",
		expect: () => [...PLAYER_TOP, t("button", /^Other videos/), t("a", /^Download The\.Extraordinarily\.Long/)],
		enter: async (page, env) => {
			await video(page, env, env.fixtures.magnets.longShow, 0);
			await page.getByText("This video can't be played here").waitFor({ timeout: 90_000 });
			await complete(page);
		},
	},
	{
		name: "long-names-library-saved",
		area: "library",
		storage: SAVE,
		expect: () => [...LIBRARY_TOP, t("button", /^The\.Extraordinarily\.Long/), t("button", /^Download The\.Extraordinarily\.Long/), t("button", /^Delete The\.Extraordinarily\.Long/)],
		enter: (page, env) => saved(page, env, env.fixtures.magnets.longClip),
	},
	{
		name: "long-names-cast",
		area: "cast",
		expect: (v) => [...PLAYER_TOP, ...bar(v, "a"), t("button", /^Playing on .*: cast menu$/)],
		enter: (page, env) => cast(page, env, "playing", env.fixtures.magnets.longClip, LONG_DEVICE),
		refresh: showControls,
	},

	// Dialogs and menus (U5-04).
	{
		name: "other-videos-dialog",
		area: "menus",
		overlay: true,
		modal: true,
		expect: () => [t("button", "Close"), t("searchbox", "Filter videos by name"), t("button", /^Season 1/), t("button", /^The\.Show\.2024\.S01E06/), t("button", /^Trailer\.mkv/)],
		enter: async (page, env) => {
			await video(page, env, env.fixtures.magnets.show, 0);
			await page.getByRole("button", { name: /^Other videos/ }).click();
			await page.locator("dialog[open]").waitFor({ timeout: 5_000 });
			await page.locator("dialog[open] [aria-current=true]").waitFor({ timeout: 5_000 });
		},
	},
	{
		name: "diagnostics-menu",
		area: "menus",
		overlay: true,
		modal: true,
		expect: () => MENU_HOME("Export as JSON"),
		enter: async (page, env) => {
			await home(page, env);
			await menu(page, page.getByRole("button", { name: "Diagnostics" }));
		},
	},
	{
		// A visit recorded (the clip played to the end of its recovery), then "Delete diagnostics" armed: its confirm item (design §4.2 ConfirmDelete in menu form).
		name: "diagnostics-menu-delete-armed",
		area: "menus",
		overlay: true,
		modal: true,
		expect: () => [t("menuitem", "Export as JSON"), t("menuitem", "Delete diagnostics", "destructive")],
		enter: async (page, env) => {
			await video(page, env, env.fixtures.magnets.fast);
			await complete(page);
			await page.getByRole("button", { name: "Home" }).click();
			await page.locator('textarea[aria-label="Magnet link"]').waitFor({ timeout: 30_000 });
			await menu(page, page.getByRole("button", { name: "Diagnostics" }));
			await page.getByText(/[1-9]\d* visits? recorded/).waitFor({ timeout: 10_000 });
		},
		refresh: async (page) => {
			const armed = diagnosticsDelete(page).and(page.locator('[data-variant="destructive"]'));
			if (await armed.isVisible()) return;
			await diagnosticsDelete(page).click();
			await armed.waitFor({ timeout: 3_000 });
		},
	},
	{
		name: "theme-menu",
		area: "menus",
		overlay: true,
		modal: true,
		expect: () => [t("menuitemradio", "Light"), t("menuitemradio", "Dark"), t("menuitemradio", "System")],
		enter: async (page, env) => {
			await home(page, env);
			await menu(page, page.getByRole("button", { name: "Toggle theme" }));
		},
	},
];
