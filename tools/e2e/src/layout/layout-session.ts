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
import { takeShard } from "./shard.ts";
import { CAST_TIMEOUTS, STATES, VIEWPORTS, type LayoutState, type Viewport } from "./states.ts";

const OUT = join(ROOT, "tools/e2e/results/layout");
const THEMES = ["light", "dark"] as const;
type Theme = (typeof THEMES)[number];
const RUN_TIMEOUT_MS = 180_000;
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

function option(name: string): string | undefined {
	const at = process.argv.indexOf(name);
	if (at < 0) return undefined;
	const value = process.argv[at + 1];
	if (!value) throw new Error(`${name} needs a value`);
	return value;
}

async function main(): Promise<void> {
	const started = Date.now();
	const only = option("--only");
	const shard = option("--shard");
	const partial = only !== undefined || shard !== undefined;
	const matching = only === undefined ? STATES : STATES.filter((s) => new RegExp(only).test(s.name));
	const states = shard === undefined ? matching : takeShard(matching, shard);
	if (states.length === 0) throw new Error(`no state matches${only === undefined ? "" : ` --only ${only}`}${shard === undefined ? "" : ` --shard ${shard}`}`);
	fixtures = await startLayoutFixtures();
	try {
		const port = await freePort();
		const base = `http://localhost:${port}/`;
		dev = await startSiteGateway(`http://localhost:${port}`);
		mkdirSync(OUT, { recursive: true });
		const own = (f: string) => states.some((st) => f.startsWith(`${st.name}-`) && /^-(375|1920)-[a-zA-Z]+\.png$/.test(f.slice(st.name.length)));
		for (const f of readdirSync(OUT)) {
			if (partial ? own(f) : f.endsWith(".png") || f === "metrics.json") rmSync(join(OUT, f));
		}
		siteDir = mkdtempSync(join(ROOT, "tools/e2e/results", "site-"));
		buildSite(fixtures.stub.url, dev, siteDir, { PUBLIC_CAST_TEST_HOOK: "1" });
		site = await serveSite(siteDir, port);
		await waitFor(base, 30_000);
		const built = Date.now();

		const browser = await chromium.launch({ executablePath: chromiumPath, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
		const records: ShotRecord[] = [];
		try {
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
		writeMetrics(records, partial);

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

function writeMetrics(records: ShotRecord[], merge: boolean): void {
	const file = join(OUT, "metrics.json");
	let all = records;
	if (merge && existsSync(file)) {
		try {
			const kept = (JSON.parse(readFileSync(file, "utf8")) as { states: ShotRecord[] }).states.filter((o) => !records.some((r) => r.state === o.state && r.viewport === o.viewport));
			all = [...kept, ...records];
		} catch {
		}
	}
	writeFileSync(file, JSON.stringify({ generatedAt: new Date().toISOString(), states: all }, null, "\t"));
}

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

async function settle(page: Page): Promise<void> {
	type Anim = { effect: { getTiming(): { iterations: number } } | null; finished: Promise<unknown> };
	type G = { document: { getAnimations(): Anim[] }; requestAnimationFrame(cb: () => void): void };
	await page.evaluate(async () => {
		const g = globalThis as unknown as G;
		const finite = g.document.getAnimations().filter((a) => (a.effect?.getTiming().iterations ?? Infinity) !== Infinity);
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
		done.catch(() => {});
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
