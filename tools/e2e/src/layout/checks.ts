import type { PageMetrics, Target, TextIssue } from "./metrics.ts";
import type { Viewport } from "./states.ts";

export const MIN_TARGET = 44;

export const ALLOWED_CUTS: Record<string, string> = {
	"device-name": "the cast line's device name (design §6.3)",
	"cast-title": "the cast still's title, two lines at most (design §6.3)",
};

export interface Expected {
	kind: string;
	name: string | RegExp;
	variant?: string;
}

export interface StateExpectations {
	modal: boolean;
	targets: readonly Expected[];
}

export interface Violation {
	rule: "overflow" | "offscreen" | "unreachable" | "target-size" | "text-clipped" | "text-cut" | "text-covered" | "missing" | "modal";
	detail: string;
}

const box = (b: { x: number; y: number; width: number; height: number }) => `${b.x},${b.y} ${b.width}×${b.height}`;
const target = (t: Target) => `${t.role ?? t.tag} "${t.name}" box ${box(t.box)}${t.hit ? ` hit ${t.hit.width}×${t.hit.height}` : ""}`;
const text = (t: TextIssue) => `${t.tag} "${t.text}" box ${box(t.box)}${t.by ? ` by ${t.by}` : ""}`;
const matches = (t: Target, e: Expected) =>
	(t.role ?? t.tag) === e.kind && (typeof e.name === "string" ? t.name.startsWith(e.name) : e.name.test(t.name)) && (e.variant === undefined || t.variant === e.variant);

function counted(m: PageMetrics): Target[] {
	return m.targets.filter((t) => !t.disabled && !t.underOverlay && (!m.overlayOpen || t.inOverlay));
}

export function checkLayout(m: PageMetrics, viewport: Viewport, expect?: StateExpectations): Violation[] {
	const out: Violation[] = [];
	if (expect && m.overlayOpen !== expect.modal)
		out.push({ rule: "modal", detail: expect.modal ? "no menu or dialog is open, though the state opens one" : "a menu or dialog is open, though the state opens none" });
	for (const e of expect?.targets ?? []) {
		if (!counted(m).some((t) => t.hit !== null && t.hit.width > 0 && t.hit.height > 0 && matches(t, e))) out.push({ rule: "missing", detail: `${e.kind} "${String(e.name)}"${e.variant ? ` (${e.variant})` : ""} not shown, or not measured` });
	}

	if (m.overflowX > 0) out.push({ rule: "overflow", detail: `document ${m.scrollWidth} px wide in a ${m.viewport.width} px viewport` });
	for (const o of m.offenders) out.push({ rule: "offscreen", detail: `${o.tag} "${o.text}" box ${box(o.box)} past the viewport's edge` });

	for (const t of counted(m)) {
		if (t.picture) continue;
		if (t.hit === null) out.push({ rule: "unreachable", detail: `${target(t)}: its centre can't be brought into view` });
		else if (t.hit.width === 0 || t.hit.height === 0) out.push({ rule: "unreachable", detail: `${target(t)}: a click at its centre lands on ${t.landsOn ?? "something else"}` });
		else if (viewport === "mobile" && (t.hit.width < MIN_TARGET || t.hit.height < MIN_TARGET))
			out.push({ rule: "target-size", detail: `${target(t)} < ${MIN_TARGET}×${MIN_TARGET}` });
	}

	for (const t of m.text) {
		const allowed = t.cut !== null && t.cut in ALLOWED_CUTS;
		if (t.kind === "clipped" && !allowed) out.push({ rule: "text-clipped", detail: text(t) });
		else if (t.kind === "ellipsis" && !allowed) out.push({ rule: "text-cut", detail: `${text(t)}: cut with an ellipsis` });
		else if (t.kind === "covered" && !t.byOverlay) out.push({ rule: "text-covered", detail: text(t) });
	}
	return out;
}
