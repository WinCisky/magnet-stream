// The layout e2e's own check, run before the states (U5-05): a synthetic
// page at 375×667 (touch) with one known problem per rule and a negative
// control for each, measured by metrics.ts in the browser and checked by
// checks.ts. If a rule doesn't fire, or fires on its control, the measuring
// is broken and no state's pass means anything: the run fails.
//
// It covers what the unit tests of checks.ts (synthetic metrics) can't:
// hit areas through ::after, text and covers that take no pointer
// (`pointer-events: none`, as the player's pills and overlays), hit areas
// that paint nothing, an ellipsis allowed by `data-cut`, a target in a
// scroll box, and every scroll position put back.

import type { Browser } from "playwright-core";
import { checkLayout } from "./checks.ts";
import { collectMetrics } from "./metrics.ts";

const PAGE = `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<style>
	body { margin: 0; font: 14px/20px sans-serif; }
	button { padding: 0; border: 0; margin: 0; background: #ddd; }
	.hit { position: relative; }
	.hit::after { content: ""; position: absolute; inset: -6px; }
	.big::after { inset: -16px; }
	.row { display: flex; gap: 30px; padding: 20px; }
	.stack { position: relative; height: 40px; margin: 8px 0; }
	.over { position: absolute; left: 0; top: 0; }
</style>
<body>
	<div class="row">
		<button aria-label="small-32" style="width:32px;height:32px"></button>
		<button aria-label="hit-44" class="hit" style="width:32px;height:32px"></button>
		<button aria-label="aria-off-32" aria-disabled="true" style="width:32px;height:32px"></button>
		<button aria-label="native-off-32" disabled style="width:32px;height:32px"></button>
	</div>
	<div class="row" style="position:relative">
		<button aria-label="under" style="width:100px;height:50px"></button>
		<button aria-label="on-top" class="over" style="left:50px;top:20px;width:44px;height:50px"></button>
	</div>
	<div class="stack"><p style="margin:0;pointer-events:none">pe-none text under a pill</p><div class="over" style="pointer-events:none;background:black;color:white;width:200px">pill</div></div>
	<div class="stack"><p style="margin:0">plain text under a pe-none pill</p><div class="over" style="pointer-events:none;background:black;width:300px;height:20px"></div></div>
	<div class="stack"><p style="margin:0;pointer-events:none">pe-none text under a clear wrapper</p><div class="over" style="pointer-events:none;width:300px;height:20px"></div></div>
	<div class="stack"><button aria-label="tag-with-hit-area" class="hit big" style="width:60px;height:20px;display:block"></button><p style="margin:0">text in a hit area only</p></div>
	<div style="width:60px;overflow:hidden;white-space:nowrap">clipped long text here</div>
	<div style="width:60px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">cut long text here</div>
	<div style="width:60px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis" data-cut="device-name">allowed cut device name</div>
	<div style="height:200px;overflow:auto" id="box"><div style="height:600px"></div><button aria-label="in-scroll-box" style="width:50px;height:50px"></button><div style="height:600px"></div></div>
	<div id="wide" style="width:500px;height:10px;background:red"></div>
	<div style="height:800px"></div>
</body>`;

/** What must be reported (rule, and a piece of its detail), and what must not (a piece of a detail). */
const MUST: [string, string][] = [
	["overflow", "500 px wide"],
	["offscreen", "box 0,"],
	["target-size", '"small-32"'],
	["target-size", '"aria-off-32"'],
	["unreachable", '"under"'],
	["text-covered", "pe-none text under a pill"],
	["text-covered", "plain text under a pe-none pill"],
	["text-clipped", "clipped long text here"],
	["text-cut", "cut long text here"],
];
// Each control by the start of its own report (`button "name" box`), not by a mention in another's ("lands on button …").
const MUST_NOT = ['button "hit-44" box', 'button "native-off-32" box', 'button "on-top" box', 'button "in-scroll-box" box', "under a clear wrapper", "in a hit area only", "allowed cut device name", '"tag-with-hit-area" box'];

/** Throws, naming what went wrong, unless every rule fires on its case and none on its control. */
export async function selfTest(browser: Browser): Promise<void> {
	const context = await browser.newContext({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 });
	try {
		const page = await context.newPage();
		await page.setContent(PAGE);
		type G = { scrollY: number; document: { getElementById(id: string): { scrollTop: number } | null } };
		await page.evaluate(() => {
			const g = globalThis as unknown as G & { scrollTo(x: number, y: number): void };
			g.scrollTo(0, 7);
		});
		const metrics = await collectMetrics(page);
		const after = await page.evaluate(() => {
			const g = globalThis as unknown as G;
			return { y: g.scrollY, box: g.document.getElementById("box")?.scrollTop ?? -1 };
		});
		const found = checkLayout(metrics, "mobile").map((v) => `${v.rule}: ${v.detail}`);
		const problems: string[] = [];
		for (const [rule, piece] of MUST) if (!found.some((f) => f.startsWith(`${rule}:`) && f.includes(piece))) problems.push(`${rule} not reported for ${piece}`);
		for (const piece of MUST_NOT) for (const f of found.filter((x) => x.includes(piece))) problems.push(`reported on a control: ${f}`);
		if (after.y !== 7 || after.box !== 0) problems.push(`scroll not put back (window ${after.y}, box ${after.box})`);
		if (problems.length) throw new Error(`the layout checks' self-test failed (metrics.ts or checks.ts is broken):\n  ${problems.join("\n  ")}\n  reported:\n  ${found.join("\n  ")}`);
	} finally {
		await context.close();
	}
}
