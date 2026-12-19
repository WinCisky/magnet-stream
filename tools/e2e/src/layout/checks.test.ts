// checkLayout (checks.ts) over synthetic metrics: each rule fires on what it
// is about, and stays quiet on its negative control (the exclusions of
// design.md included). The measuring side (metrics.ts, in a browser) is
// proven by selftest.ts at the start of every e2e:layout run.

import { describe, expect, it } from "vitest";
import { checkLayout, type StateExpectations, type Violation } from "./checks.ts";
import type { PageMetrics, Target, TextIssue } from "./metrics.ts";

const box = { x: 10, y: 10, width: 32, height: 32 };

function target(over: Partial<Target> = {}): Target {
	return {
		tag: "button",
		role: null,
		name: "Settings",
		variant: null,
		box,
		hit: { width: 44, height: 44 },
		underOverlay: false,
		inPlayer: false,
		picture: false,
		inOverlay: false,
		disabled: false,
		...over,
	};
}

function text(over: Partial<TextIssue>): TextIssue {
	return { kind: "clipped", tag: "p", text: "Some text", box, cut: null, inPlayer: false, ...over };
}

function metrics(over: Partial<PageMetrics> = {}): PageMetrics {
	return {
		viewport: { width: 375, height: 667 },
		pointerCoarse: true,
		scrollWidth: 375,
		overflowX: 0,
		offenders: [],
		overlayOpen: false,
		targets: [target()],
		text: [],
		fonts: [],
		...over,
	};
}

const rules = (v: Violation[]) => v.map((x) => x.rule);

describe("checkLayout", () => {
	it("passes a clean page at both viewports", () => {
		expect(checkLayout(metrics(), "mobile")).toEqual([]);
		expect(checkLayout(metrics(), "desktop")).toEqual([]);
	});

	it("overflow: the document wider than the viewport", () => {
		expect(rules(checkLayout(metrics({ scrollWidth: 500, overflowX: 125 }), "mobile"))).toEqual(["overflow"]);
		expect(checkLayout(metrics({ scrollWidth: 375, overflowX: 0 }), "mobile")).toEqual([]);
	});

	it("offscreen: an element past the edge", () => {
		const offenders = [{ tag: "div", text: "wide", box: { x: 0, y: 0, width: 500, height: 10 } }];
		expect(rules(checkLayout(metrics({ offenders }), "desktop"))).toEqual(["offscreen"]);
	});

	it("unreachable: the centre lands elsewhere, or can't be brought into view (both viewports)", () => {
		const covered = target({ hit: { width: 0, height: 0 }, landsOn: 'button "top"' });
		for (const v of ["mobile", "desktop"] as const) {
			const out = checkLayout(metrics({ targets: [covered] }), v);
			expect(rules(out)).toEqual(["unreachable"]);
			expect(out[0].detail).toContain('lands on button "top"');
			expect(rules(checkLayout(metrics({ targets: [target({ hit: null })] }), v))).toEqual(["unreachable"]);
		}
	});

	it("unreachable: not asked of the player's picture, nor of a target under an open tooltip", () => {
		expect(checkLayout(metrics({ targets: [target({ picture: true, hit: { width: 0, height: 0 } })] }), "mobile")).toEqual([]);
		expect(checkLayout(metrics({ targets: [target({ underOverlay: true, hit: { width: 0, height: 0 } })] }), "mobile")).toEqual([]);
	});

	it("target-size: under 44 × 44 px on touch, either way; not on desktop", () => {
		expect(rules(checkLayout(metrics({ targets: [target({ hit: { width: 43, height: 44 } })] }), "mobile"))).toEqual(["target-size"]);
		expect(rules(checkLayout(metrics({ targets: [target({ hit: { width: 60, height: 32 } })] }), "mobile"))).toEqual(["target-size"]);
		expect(checkLayout(metrics({ targets: [target({ hit: { width: 44, height: 44 } })] }), "mobile")).toEqual([]);
		expect(checkLayout(metrics({ targets: [target({ hit: { width: 32, height: 32 } })] }), "desktop")).toEqual([]);
	});

	it("target-size: a disabled control that can't take focus is exempt; an aria-disabled one is measured like any other", () => {
		expect(checkLayout(metrics({ targets: [target({ disabled: true, hit: { width: 32, height: 32 } })] }), "mobile")).toEqual([]);
		// aria-disabled is not `disabled` in metrics.ts: it keeps its size requirement.
		expect(rules(checkLayout(metrics({ targets: [target({ name: "Download", hit: { width: 32, height: 32 } })] }), "mobile"))).toEqual(["target-size"]);
	});

	it("an open menu or dialog: only its own targets count", () => {
		const page = target({ name: "Home", hit: null, underOverlay: true });
		const item = target({ role: "menuitem", name: "Speed", inOverlay: true, hit: { width: 200, height: 30 } });
		expect(checkLayout(metrics({ overlayOpen: true, targets: [page] }), "mobile")).toEqual([]);
		expect(rules(checkLayout(metrics({ overlayOpen: true, targets: [page, item] }), "mobile"))).toEqual(["target-size"]);
	});

	it("text-clipped: clipped without an ellipsis, unless design.md cuts it (data-cut)", () => {
		expect(rules(checkLayout(metrics({ text: [text({ kind: "clipped" })] }), "mobile"))).toEqual(["text-clipped"]);
		expect(checkLayout(metrics({ text: [text({ kind: "clipped", cut: "cast-title" })] }), "mobile")).toEqual([]);
	});

	it("text-cut: an ellipsis only on the cuts design.md asks for", () => {
		expect(rules(checkLayout(metrics({ text: [text({ kind: "ellipsis" })] }), "desktop"))).toEqual(["text-cut"]);
		expect(rules(checkLayout(metrics({ text: [text({ kind: "ellipsis", cut: "file-name" })] }), "desktop"))).toEqual(["text-cut"]);
		expect(checkLayout(metrics({ text: [text({ kind: "ellipsis", cut: "device-name" })] }), "desktop")).toEqual([]);
	});

	it("text-covered: covered by something that paints over it, unless that is an open menu, dialog or tooltip", () => {
		expect(rules(checkLayout(metrics({ text: [text({ kind: "covered", by: 'button "Play"' })] }), "mobile"))).toEqual(["text-covered"]);
		expect(checkLayout(metrics({ text: [text({ kind: "covered", by: "div", byOverlay: true })] }), "mobile")).toEqual([]);
	});

	describe("the state's own expectations", () => {
		const none: StateExpectations = { modal: false, targets: [] };

		it("missing: an expected target not measured, hidden, unreachable or disabled", () => {
			const want: StateExpectations = { modal: false, targets: [{ kind: "slider", name: "Seek" }] };
			const seek = target({ role: "slider", name: "Seek", hit: { width: 300, height: 44 } });
			expect(checkLayout(metrics({ targets: [seek] }), "mobile", want)).toEqual([]);
			expect(rules(checkLayout(metrics({ targets: [] }), "mobile", want))).toEqual(["missing"]);
			expect(rules(checkLayout(metrics({ targets: [{ ...seek, disabled: true }] }), "mobile", want))).toEqual(["missing"]);
			// Behind an open menu: not measured.
			const behind = checkLayout(metrics({ overlayOpen: true, targets: [{ ...seek, hit: null, underOverlay: true }] }), "mobile", { ...want, modal: true });
			expect(rules(behind)).toEqual(["missing"]);
		});

		it("missing: matched by kind (role, or tag), name (a prefix or a RegExp) and variant", () => {
			const armed = target({ name: "Delete", variant: "destructive", hit: { width: 44, height: 44 } });
			const trash = target({ name: "Delete Example.Clip", variant: "ghost" });
			const want = (name: string | RegExp, variant?: string): StateExpectations => ({ modal: false, targets: [{ kind: "button", name, variant }] });
			expect(checkLayout(metrics({ targets: [armed] }), "mobile", want(/^Delete$/, "destructive"))).toEqual([]);
			expect(rules(checkLayout(metrics({ targets: [trash] }), "mobile", want(/^Delete$/, "destructive")))).toEqual(["missing"]);
			expect(rules(checkLayout(metrics({ targets: [trash] }), "mobile", want("Delete", "destructive")))).toEqual(["missing"]);
			expect(checkLayout(metrics({ targets: [trash] }), "mobile", want("Delete Ex"))).toEqual([]);
			expect(rules(checkLayout(metrics({ targets: [trash] }), "mobile", { modal: false, targets: [{ kind: "a", name: "Delete" }] }))).toEqual(["missing"]);
		});

		it("modal: a menu or dialog open exactly when the state opens one", () => {
			expect(rules(checkLayout(metrics({ overlayOpen: false }), "mobile", { ...none, modal: true }))).toEqual(["modal"]);
			expect(rules(checkLayout(metrics({ overlayOpen: true, targets: [] }), "mobile", none))).toEqual(["modal"]);
			expect(checkLayout(metrics({ overlayOpen: true, targets: [] }), "mobile", { ...none, modal: true })).toEqual([]);
		});
	});
});
