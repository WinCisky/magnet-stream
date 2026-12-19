// The assertions of the layout e2e (U5-05) on what metrics.ts measured in
// one state at one viewport and theme (docs/design.md §2 Reference
// viewports: no horizontal scroll, nothing clipped, nothing overlapping;
// §7 Touch targets and Text overflow).
//
// - **overflow:** the document no wider than the viewport, and no visible
//   element past its left or right edge (unless an ancestor clips it);
// - **unreachable** (both viewports): a click at an interactive target's
//   centre lands on the target itself, so no neighbour's hit area (a
//   `::after`, an overlapping box) takes it over;
// - **target size** (375 × 667, touch): every interactive target's
//   effective hit area is at least 44 × 44 px (§7; the visual may stay
//   32 px, or 24 px for an inline icon, the rest coming from padding or a
//   `::after`);
// - **text:** none clipped or cut with an ellipsis, but where design.md
//   cuts on purpose (ALLOWED_CUTS, by the app's `data-cut` marker); none
//   covered by another element that paints over it (text, icon,
//   background, border), pointer-events or not (metrics.ts);
// - **the state itself** (states.ts `modal`, `expect`): a menu or dialog is
//   open exactly when the state opens one, and the targets the state is
//   about were measured, so no state passes by showing nothing.
//
// How a hit area is measured (metrics.ts): how many whole pixels on the
// lines through the target's centre still take a click on it (hit testing
// works on the pixel grid); wide or tall targets are also crossed a quarter
// of their size off centre and the largest count is kept (a seek bar whose
// middle is under the big Play button). A target out of view is scrolled
// into it first. Open tooltips are left out of hit testing: what they
// cover counts as if they were closed.
//
// Exclusions, each one design.md's own rule (metrics.ts marks them):
// - targets behind an open menu or dialog (`overlayOpen`: the page takes no
//   click then, by design of the modal menu and <dialog>; `underOverlay`):
//   the overlay's job; text covered by an open menu, dialog or tooltip, for
//   the same reason;
// - the player's picture (`picture`: a button the size of the frame, a
//   click on the picture plays or pauses, docs/player.md › The UI): the
//   controls and the big Play button sit on it by design (§6), so its
//   centre isn't asked to be its own;
// - disabled targets that can't take focus (native `disabled`; bits-ui's
//   disabled menu items, options and tabs). An `aria-disabled` control (the
//   player's Download until complete, §6) is measured as any other: it keeps
//   focus and shows its tooltip on a tap;
// - the Slider primitive's 16 px thumb: its root is the target (§7,
//   `ui/slider`: on touch the root is 44 px tall and a press anywhere in it
//   moves the thumb); metrics.ts measures the root instead of the thumb.

import type { PageMetrics, Target, TextIssue } from "./metrics.ts";
import type { Viewport } from "./states.ts";

/** design.md §7: touch targets on mobile. */
export const MIN_TARGET = 44;

/**
 * The cuts design.md asks for, by the `data-cut` the app puts on the box that
 * cuts: the cast line's device name (`truncate`: "a long name is cut, never
 * ': playing here'") and the cast still's title ("at most two lines",
 * `line-clamp-2`), both §6.3. File and torrent names are never cut (FileName
 * wraps at separators, §7), so no other cut is allowed.
 */
export const ALLOWED_CUTS: Record<string, string> = {
	"device-name": "the cast line's device name (design §6.3)",
	"cast-title": "the cast still's title, two lines at most (design §6.3)",
};

/**
 * A target a state must have measured, so that it can't pass by showing
 * nothing (a hidden control bar, a menu that didn't open): `kind` is its
 * role, or its tag when it has none (`button`, `a`, `textarea`…); `name`
 * matches its accessible name (a string: the name starts with it);
 * `variant`, when given, its `data-variant` (`destructive`: an armed
 * ConfirmDelete, whose name may be the trash button's).
 */
export interface Expected {
	kind: string;
	name: string | RegExp;
	variant?: string;
}

/** What a state says about itself (states.ts): whether a menu or dialog is open, and the targets it must show. */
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

/** The targets the rules apply to: shown, enabled or focusable, not behind an overlay that isn't theirs. */
function counted(m: PageMetrics): Target[] {
	return m.targets.filter((t) => !t.disabled && !t.underOverlay && (!m.overlayOpen || t.inOverlay));
}

/** Everything wrong with one state at one viewport and theme (empty: it passes). */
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
