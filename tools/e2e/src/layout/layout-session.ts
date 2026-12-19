// Layout e2e (U5-05; the screenshots of the U5-01 audit, docs/design-audit.md):
// every screen and state of docs/design.md (states.ts) at both reference
// viewports, 375×667 (touch: `isMobile`, `hasTouch`, so `pointer: coarse`)
// and 1920×1080, in light and dark, measured (metrics.ts) and checked
// (checks.ts): no horizontal overflow, every interactive target reachable
// at its centre and, at 375, with a hit area of at least 44 × 44 px, no
// text clipped, cut where design.md doesn't cut it, or covered; and each
// state's own targets shown (`expect`), its menu or dialog open (`modal`).
// First a self-test (selftest.ts): a synthetic page with a known problem
// per rule; the run fails if the checks miss one or flag a control.
//
//   chromium (system or CHROMIUM_PATH) + fake peers + /peers stub + wrangler dev + the site's production build (Cast test hook on)
//
// Each state gets its own browser context (its own OPFS, IndexedDB and
// localStorage) per viewport, with the fake Cast adapter installed
// (cast-fake.ts; no device until a state says so). The theme is the
// system's (mode-watcher's default `system` mode): the context's colour
// scheme, switched with emulateMedia, and checked on <html class="dark">.
// Both themes are measured and checked, not only shot: the theme changes
// only colours by design (§3 tokens, §7 motion), but a check costs well
// under a second, so nothing is taken on trust.
//
// Writes tools/e2e/results/layout/ (a full run removes the last run's
// screenshots and metrics.json first; `--only` replaces its own states'
// screenshots and their records in metrics.json, and keeps the rest):
// - `<state>-<width>-<light|dark>.png`: the full page, or the viewport for
//   a state with a menu, dialog or tooltip open (`-FAILED.png`: where a
//   state that couldn't be reached stopped);
// - `metrics.json`: per state, viewport and theme, what was measured
//   (metrics.ts) and what failed (checks.ts).
//
// `-- --only <regexp>`: only the states whose name matches. Exit 1 when a
// state can't be reached or a check fails, after every state ran, with the
// offending elements listed per state × viewport (fixture names only: no
// magnet, info-hash or address is printed).

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { freePort } from "@magnet-stream/harness";
import { installFakeCast } from "../cast-fake.ts";
import { ROOT, buildSite, findChromium, serveSite, startSiteGateway, waitFor, type SiteGateway } from "../site.ts";
import { checkLayout, type Violation } from "./checks.ts";
import { startLayoutFixtures, type LayoutFixtures } from "./fixtures.ts";
import { collectMetrics, type PageMetrics } from "./metrics.ts";
import { selfTest } from "./selftest.ts";
import { CAST_TIMEOUTS, STATES, VIEWPORTS, type LayoutState, type Viewport } from "./states.ts";

const OUT = join(ROOT, "tools/e2e/results/layout");
const THEMES = ["light", "dark"] as const;
type Theme = (typeof THEMES)[number];
/** One state at one viewport, both themes (the slowest, a cast on the complete clip, takes about 10 s). */
const RUN_TIMEOUT_MS = 180_000;
/**
 * The whole session, site build included (about 5 min on a laptop). CI runs
 * it last in the e2e:browser-2 job (25 min, .github/workflows/ci.yml), after
 * sessions that take about 5 min there: 12 min leaves that job room.
 */
const TOTAL_TIMEOUT_MS = 12 * 60_000;

const chromiumPath = findChromium();
if (!chromiumPath) {
	console.log("skip layout session: no chromium (set CHROMIUM_PATH)");
	process.exit(process.env.REQUIRE_BROWSER_E2E ? 1 : 0);
}

interface ShotRecord {
	state: string;
	area: LayoutState["area"];
	viewport: Viewport;
	size: string;
	/** Reached and shot in both themes. */
	reached: boolean;
	error?: string;
	ms: number;
	files: string[];
	themes: Partial<Record<Theme, { metrics: PageMetrics; violations: Violation[] }>>;
}

let dev: SiteGateway | undefined;
let site: Server | undefined;
let siteDir: string | undefined;
let fixtures: LayoutFixtures | undefined;
let failed = false;

async function main(): Promise<void> {
	const started = Date.now();
	const flag = process.argv.indexOf("--only");
	const only = flag > 0 && process.argv[flag + 1] ? new RegExp(process.argv[flag + 1]) : null;
	const states = STATES.filter((s) => !only || only.test(s.name));
	if (states.length === 0) throw new Error(`no state matches ${only}`);
	fixtures = await startLayoutFixtures();
	try {
		const port = await freePort();
		const base = `http://localhost:${port}/`;
		dev = await startSiteGateway(`http://localhost:${port}`);
		mkdirSync(OUT, { recursive: true });
		// A full run starts clean; `--only` replaces its own states' files and merges metrics.json.
		const own = (f: string) => states.some((st) => f.startsWith(`${st.name}-`) && /^-(375|1920)-[a-zA-Z]+\.png$/.test(f.slice(st.name.length)));
		for (const f of readdirSync(OUT)) {
			if (only ? own(f) : f.endsWith(".png") || f === "metrics.json") rmSync(join(OUT, f));
		}
		siteDir = mkdtempSync(join(ROOT, "tools/e2e/results", "site-"));
		buildSite(fixtures.stub.url, dev, siteDir, { PUBLIC_CAST_TEST_HOOK: "1" });
		site = await serveSite(siteDir, port);
		await waitFor(base, 30_000);
		const built = Date.now();

		const browser = await chromium.launch({ executablePath: chromiumPath, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
		const records: ShotRecord[] = [];
		try {
			// The checks themselves first, on a synthetic page with a known problem per rule (selftest.ts).
			await selfTest(browser);
			console.log("layout: self-test ok (every rule fires on its case, none on its control)");
			for (const state of states) {
				for (const viewport of Object.keys(VIEWPORTS) as Viewport[]) {
					if (state.only && state.only !== viewport) continue;
					const record = await run(browser, state, viewport, base, fixtures);
					records.push(record);
					report(record);
				}
			}
		} finally {
			await browser.close();
		}
		writeMetrics(records, only !== null);

		const unreached = records.filter((r) => !r.reached);
		const bad = records.filter((r) => r.reached && violations(r).length > 0);
		failed = unreached.length > 0 || bad.length > 0;
		const secs = (ms: number) => `${Math.round(ms / 1000)} s`;
		console.log(
			`layout: ${records.length - unreached.length - bad.length}/${records.length} state × viewport pass (light and dark), ` +
				`${records.reduce((n, r) => n + r.files.length, 0)} screenshots and metrics.json in ${OUT}; ` +
				`${secs(Date.now() - started)} (site ${secs(built - started)}, states ${secs(Date.now() - built)})` +
				(unreached.length ? `; not reached: ${unreached.map((r) => `${r.state}@${r.size}`).join(", ")}` : "") +
				(bad.length ? `; checks failed: ${bad.map((r) => `${r.state}@${r.size}`).join(", ")}` : ""),
		);
	} finally {
		site?.close();
		if (siteDir) rmSync(siteDir, { recursive: true, force: true });
		await dev?.stop();
		await fixtures?.close();
	}
}

/** metrics.json: this run's records; with `--only` (`merge`), in place of the same state × viewport of the last run's, the others kept. */
function writeMetrics(records: ShotRecord[], merge: boolean): void {
	const file = join(OUT, "metrics.json");
	let all = records;
	if (merge && existsSync(file)) {
		try {
			const kept = (JSON.parse(readFileSync(file, "utf8")) as { states: ShotRecord[] }).states.filter((o) => !records.some((r) => r.state === o.state && r.viewport === o.viewport));
			all = [...kept, ...records];
		} catch {
			// Unreadable: this run's records only.
		}
	}
	writeFileSync(file, JSON.stringify({ generatedAt: new Date().toISOString(), states: all }, null, "\t"));
}

/** Every violation of a record, each with the themes it shows in. */
function violations(r: ShotRecord): { themes: Theme[]; v: Violation }[] {
	const out: { themes: Theme[]; v: Violation }[] = [];
	for (const theme of THEMES) {
		for (const v of r.themes[theme]?.violations ?? []) {
			const same = out.find((o) => o.v.rule === v.rule && o.v.detail === v.detail);
			if (same) same.themes.push(theme);
			else out.push({ themes: [theme], v });
		}
	}
	return out;
}

function report(r: ShotRecord): void {
	const time = `(${(r.ms / 1000).toFixed(1)} s)`;
	if (!r.reached) {
		console.log(`FAIL ${r.state} ${r.size} ${time} not reached: ${r.error}`);
		return;
	}
	const all = violations(r);
	const m = r.themes.light?.metrics;
	const counted = m ? `${m.targets.length} targets, ${m.text.length} text notes` : "";
	console.log(`${all.length ? "FAIL" : "ok  "} ${r.state} ${r.size} ${time} ${all.length ? `${all.length} problem(s)` : counted}`);
	for (const { themes, v } of all) console.log(`       [${themes.join(", ")}] ${v.rule}: ${v.detail}`);
}

/** Wait until the page is still: finite animations and transitions (a menu's zoom-in, a theme's colours) done, then two frames painted. */
async function settle(page: Page): Promise<void> {
	type Anim = { effect: { getTiming(): { iterations: number } } | null; finished: Promise<unknown> };
	type G = { document: { getAnimations(): Anim[] }; requestAnimationFrame(cb: () => void): void };
	await page.evaluate(async () => {
		const g = globalThis as unknown as G;
		const finite = g.document.getAnimations().filter((a) => (a.effect?.getTiming().iterations ?? Infinity) !== Infinity);
		// Bounded: an animation paused for good mustn't hang the run (5 s is 25 times the longest transition, §7).
		await Promise.race([Promise.all(finite.map((a) => a.finished.catch(() => {}))), new Promise((r) => setTimeout(r, 5_000))]);
		await new Promise<void>((r) => g.requestAnimationFrame(() => g.requestAnimationFrame(r)));
	});
}

async function theme(page: Page, theme: Theme): Promise<void> {
	await page.emulateMedia({ colorScheme: theme });
	type G = { document: { documentElement: { classList: { contains(c: string): boolean } } } };
	await page
		.waitForFunction((dark) => (globalThis as unknown as G).document.documentElement.classList.contains("dark") === dark, theme === "dark", { timeout: 5_000 })
		.catch(() => {
			throw new Error(`the page didn't switch to ${theme}`);
		});
}

/** One state at one viewport: a fresh context, driven there, then per theme measured, checked and shot. */
async function run(browser: Browser, state: LayoutState, viewport: Viewport, base: string, fx: LayoutFixtures): Promise<ShotRecord> {
	const size = VIEWPORTS[viewport];
	const record: ShotRecord = { state: state.name, area: state.area, viewport, size: `${size.width}x${size.height}`, reached: false, ms: 0, files: [], themes: {} };
	const t0 = Date.now();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let context: BrowserContext | undefined;
	try {
		context = await browser.newContext({
			viewport: { width: size.width, height: size.height },
			deviceScaleFactor: 1,
			isMobile: size.touch,
			hasTouch: size.touch,
			colorScheme: "light",
		});
		await context.addInitScript(installFakeCast, CAST_TIMEOUTS);
		if (state.storage) {
			await context.addInitScript((entries: [string, string][]) => {
				for (const [k, v] of entries) globalThis.localStorage.setItem(k, v);
			}, Object.entries(state.storage));
		}
		const page = await context.newPage();
		const env = { base, fixtures: fx, viewport };
		const expect = { modal: state.modal ?? false, targets: state.expect(viewport) };
		const steps = async () => {
			await state.enter(page, env);
			for (const t of THEMES) {
				await theme(page, t);
				await settle(page);
				// What hides by itself (the player's controls, an armed confirm, a tooltip) back before measuring and before the shot;
				// again right before measuring (idempotent): the bar hides 2.5 s after the last pointer move, and settling may take a while.
				await state.refresh?.(page, env);
				await settle(page);
				await state.refresh?.(page, env);
				const metrics = await collectMetrics(page);
				record.themes[t] = { metrics, violations: checkLayout(metrics, viewport, expect) };
				await state.refresh?.(page, env);
				await settle(page);
				const file = `${state.name}-${size.width}-${t}.png`;
				await page.screenshot({ path: join(OUT, file), fullPage: !state.overlay, animations: "disabled" });
				record.files.push(file);
			}
		};
		const done = steps();
		done.catch(() => {}); // after a timeout, closing the context fails what is left of it
		await Promise.race([
			done,
			new Promise<never>((_, no) => {
				timer = setTimeout(() => no(new Error(`over ${RUN_TIMEOUT_MS / 1000} s`)), RUN_TIMEOUT_MS);
			}),
		]);
		record.reached = true;
	} catch (e) {
		record.error = e instanceof Error ? e.message.split("\n")[0] : String(e);
		const page = context?.pages()[0];
		if (page) {
			const file = `${state.name}-${size.width}-FAILED.png`;
			await page.screenshot({ path: join(OUT, file), fullPage: true, timeout: 10_000 }).catch(() => {});
			record.files.push(file);
		}
	} finally {
		clearTimeout(timer);
		record.ms = Date.now() - t0;
		await context?.close();
	}
	return record;
}

const total = setTimeout(() => {
	console.error(`layout session: FAIL over ${TOTAL_TIMEOUT_MS / 60_000} min`);
	site?.close();
	if (siteDir) rmSync(siteDir, { recursive: true, force: true });
	void Promise.allSettled([dev?.stop(), fixtures?.close()]).finally(() => process.exit(1));
}, TOTAL_TIMEOUT_MS);
total.unref();

main()
	.catch((e) => {
		failed = true;
		console.error(`layout session: FAIL ${e instanceof Error ? e.message : e}`);
	})
	.finally(() => process.exit(failed ? 1 : 0));
