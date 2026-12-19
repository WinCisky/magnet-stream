// What the layout session measures in the page for each state (U5-01), and
// what the layout e2e asserts on it (U5-05, checks.ts; docs/design.md §2
// Reference viewports, §7 Touch targets and Text overflow):
//
// - horizontal overflow: the document's scrollWidth against the viewport,
//   and every visible element that reaches past its left or right edge
//   (as far as no ancestor clips it);
// - every visible interactive element (button, link, input, textarea,
//   select, and the ARIA roles button, tab, menuitem…, switch, slider): its
//   box, and its effective hit area: from its centre, how far a click still
//   lands on it (elementFromPoint), left/right and up/down, so a `::after`
//   that widens the target counts and a neighbour on top of it does not. A
//   target out of view (below the fold, or scrolled out inside a box) is
//   scrolled to the centre first (scrollIntoView); every scroll position
//   is put back afterwards. A Slider primitive's root is measured, not its
//   16 px thumb (design §7: the root is the touch target);
// - text that is clipped (wider or taller than a box that hides overflow,
//   without an ellipsis), cut with an ellipsis (`truncate`: listed apart,
//   by design or not), or covered by another element that paints over it
//   (text, an icon, a background or a border: a control, a pill, another
//   text) at the centre or ends of each of its lines. Paint order comes
//   from hit testing with every element made hit-testable for the while
//   (`pointer-events: auto !important`, removed after), so text and covers
//   that take no pointer (the player's pills and overlays, the hidden
//   control bar) are tested too; a cover's ::before/::after hit area,
//   which paints nothing, doesn't count;
// - the font sizes and weights in use, outside and inside the player frame
//   (§3 type scale).
//
// The measuring function runs in the page (page.evaluate): it is
// self-contained and uses only the few DOM shapes typed below (the tools'
// TypeScript has no DOM library). It runs synchronously, so nothing in the
// page (a timer hiding the player's controls, a menu repositioning after a
// scroll) moves while it measures.

import type { Page } from "playwright-core";

export interface Box {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface Target {
	tag: string;
	role: string | null;
	name: string;
	/** Its `data-variant` (Button, menu items: `destructive` for an armed ConfirmDelete). */
	variant: string | null;
	/** The element's box, in page coordinates. */
	box: Box;
	/** Where a click lands on it, through its centre (null: not probed: behind an open menu or dialog, or still out of view). */
	hit: { width: number; height: number } | null;
	/** What a click at its centre lands on instead of it (hit 0×0). */
	landsOn?: string;
	/** Its centre is under an open menu, dialog or tooltip that isn't its own (expected while that is open). */
	underOverlay: boolean;
	/** Inside the player frame (its own control rules, design §6). */
	inPlayer: boolean;
	/** The player's picture: a button the size of the frame (a click on the picture plays or pauses), under the controls by design. */
	picture: boolean;
	/** Inside an open menu, dialog or tooltip. */
	inOverlay: boolean;
	/**
	 * Out of reach on purpose, so no size is asked of it: native `disabled`
	 * (no focus, no click), or a disabled menu item / option / tab (bits-ui's
	 * `data-disabled`: skipped by the roving focus, `pointer-events: none`).
	 * An `aria-disabled` control is not: it keeps focus and its tooltip.
	 */
	disabled: boolean;
}

export interface TextIssue {
	kind: "clipped" | "ellipsis" | "covered";
	tag: string;
	text: string;
	box: Box;
	/**
	 * Clipped or cut: the `data-cut` of the box that cuts it (its own, or the
	 * ancestor that clips it). The app marks the cuts design.md asks for
	 * with it; checks.ts allows only those (ALLOWED_CUTS).
	 */
	cut: string | null;
	/** What covers it (covered). */
	by?: string;
	/** The cover is an open menu, dialog or tooltip (expected while it is open). */
	byOverlay?: boolean;
	inPlayer: boolean;
}

export interface FontUse {
	size: string;
	weight: string;
	inPlayer: boolean;
	count: number;
	sample: string;
}

export interface PageMetrics {
	viewport: { width: number; height: number };
	/** `(pointer: coarse)` matches: the touch rules apply (design §6, §7). */
	pointerCoarse: boolean;
	scrollWidth: number;
	/** scrollWidth - the layout viewport's width (> 0: horizontal scroll). */
	overflowX: number;
	/** Visible elements that reach past the viewport's left or right edge, unclipped (at most 10). */
	offenders: { tag: string; text: string; box: Box }[];
	/** A menu or dialog is open (modal): the page's own targets behind it take no click (hit 0×0) on purpose. A tooltip doesn't count. */
	overlayOpen: boolean;
	targets: Target[];
	text: TextIssue[];
	fonts: FontUse[];
}

/** Measure the page as it is now. */
export function collectMetrics(page: Page): Promise<PageMetrics> {
	return page.evaluate(measure);
}


// Browser-side shapes (no DOM library in the tools' TypeScript).
type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
type Style = {
	display: string;
	visibility: string;
	opacity: string;
	overflowX: string;
	overflowY: string;
	textOverflow: string;
	pointerEvents: string;
	position: string;
	backgroundColor: string;
	backgroundImage: string;
	borderTopWidth: string;
	borderRightWidth: string;
	borderBottomWidth: string;
	borderLeftWidth: string;
	borderTopColor: string;
	fontSize: string;
	fontWeight: string;
};
interface El {
	tagName: string;
	parentElement: El | null;
	childNodes: ArrayLike<{ nodeType: number; textContent: string | null }>;
	getBoundingClientRect(): Rect;
	getAttribute(name: string): string | null;
	hasAttribute(name: string): boolean;
	closest(selector: string): El | null;
	contains(other: El | null): boolean;
	matches(selector: string): boolean;
	querySelector(selector: string): El | null;
	scrollIntoView(options: { block: string; inline: string; behavior: string }): void;
	scrollWidth: number;
	clientWidth: number;
	scrollHeight: number;
	clientHeight: number;
	scrollLeft: number;
	scrollTop: number;
	textContent: string | null;
	innerText?: string;
	/** A form control's <label>s (labelable elements only). */
	labels?: ArrayLike<El> | null;
	remove(): void;
	appendChild(child: El): void;
}
interface Doc {
	documentElement: El;
	body: El;
	head: El;
	createElement(tag: string): El;
	createRange(): { selectNodeContents(node: unknown): void; getClientRects(): ArrayLike<Rect> };
	querySelectorAll(selector: string): ArrayLike<El>;
	elementFromPoint(x: number, y: number): El | null;
	elementsFromPoint(x: number, y: number): El[];
	getElementById(id: string): El | null;
}
interface Win {
	document: Doc;
	innerWidth: number;
	innerHeight: number;
	scrollX: number;
	scrollY: number;
	scrollTo(x: number, y: number): void;
	getComputedStyle(el: El): Style;
	matchMedia(query: string): { matches: boolean };
}

/** In the page. Self-contained: everything it uses is declared inside. */
function measure(): PageMetrics {
	const win = globalThis as unknown as Win;
	const doc = win.document;
	// The layout viewport: on a touch device (`isMobile`) innerWidth grows to the content's width when the content overflows, the root's client size doesn't.
	const W = doc.documentElement.clientWidth;
	const H = doc.documentElement.clientHeight;
	const INTERACTIVE =
		'button, a[href], a[role], input:not([type="hidden"]), textarea, select, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="switch"], [role="slider"], [role="checkbox"], [role="radio"], [role="option"], [data-slider-root]';
	/**
	 * The Slider primitive's thumb: its root is the target (design §7, ui/slider).
	 * The root is found by bits-ui's own `data-slider-root` (in INTERACTIVE), not
	 * by `data-slot="slider"`: a Tooltip trigger merged into the Slider (the
	 * player's volume) replaces its `data-slot`.
	 */
	const THUMB = '[data-slot="slider-thumb"]';
	const OVERLAY =
		'[role="menu"], [role="dialog"], dialog[open], [role="tooltip"], [data-slot="tooltip-content"], [data-slot="dropdown-menu-content"], [data-bits-floating-content-wrapper]';
	const MODAL = '[role="menu"], [role="dialog"], dialog[open]';
	const SKIP_TEXT = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "TITLE"]);

	const styles = new Map<El, Style>();
	const styleOf = (el: El) => {
		let s = styles.get(el);
		if (!s) styles.set(el, (s = win.getComputedStyle(el)));
		return s;
	};
	const hides = (v: string) => v !== "visible";
	const round = (n: number) => Math.round(n * 10) / 10;
	const pageBox = (r: Rect): Box => ({ x: round(r.left + win.scrollX), y: round(r.top + win.scrollY), width: round(r.width), height: round(r.height) });
	const short = (s: string | null | undefined, n = 60) => {
		const t = (s ?? "").replace(/\s+/g, " ").trim();
		return t.length > n ? `${t.slice(0, n - 1)}…` : t;
	};
	const describe = (el: El) => {
		const label = el.getAttribute("aria-label") ?? el.getAttribute("data-testid") ?? short(el.innerText ?? el.textContent, 30);
		return `${el.tagName.toLowerCase()}${label ? ` "${label}"` : ""}`;
	};
	/** Rendered and not see-through (opacity along the ancestors). */
	const visible = (el: El) => {
		const r = el.getBoundingClientRect();
		if (r.width <= 1 || r.height <= 1) return false;
		const style = styleOf(el);
		if (style.visibility !== "visible" || style.display === "none") return false;
		let opacity = 1;
		for (let e: El | null = el; e; e = e.parentElement) opacity *= Number(styleOf(e).opacity);
		return opacity > 0.05;
	};
	const ownText = (el: El) => {
		let text = "";
		for (const node of Array.from(el.childNodes)) if (node.nodeType === 3) text += node.textContent ?? "";
		return text.replace(/\s+/g, " ").trim();
	};
	/** Accessible names stay whole (up to NAME_MAX): states match them (`expect`), e.g. "Playing on <64-char device>: cast menu". */
	const NAME_MAX = 200;
	const accessibleName = (el: El) => {
		const label = el.getAttribute("aria-label");
		if (label) return short(label, NAME_MAX);
		const by = el.getAttribute("aria-labelledby");
		if (by) {
			const text = by
				.split(/\s+/)
				.map((id) => doc.getElementById(id)?.textContent ?? "")
				.join(" ");
			if (text.trim()) return short(text, NAME_MAX);
		}
		const labelled = el.labels?.length ? Array.from(el.labels).map((l) => l.textContent ?? "").join(" ") : "";
		return short(el.innerText ?? el.textContent, NAME_MAX) || short(labelled, NAME_MAX) || short(el.getAttribute("title"), NAME_MAX) || short(el.getAttribute("placeholder"), NAME_MAX);
	};
	/** Tooltips are left out of hit testing: what they cover is measured as if they were closed (they open on a hover or a tap, and are the overlay's job). */
	const TIP = '[role="tooltip"], [data-slot="tooltip-content"], [data-bits-floating-content-wrapper]:has([data-slot="tooltip-content"])';
	const topAt = (x: number, y: number): El | null => doc.elementsFromPoint(x, y).find((e) => !e.closest(TIP)) ?? null;
	const lands = (el: El, x: number, y: number) => {
		if (x < 0 || y < 0 || x >= W || y >= H) return false;
		const at = topAt(x, y);
		return !!at && (at === el || el.contains(at));
	};
	// Every scroll position of every box that can scroll (at 0 too), to put back once measured (reveal scrolls).
	const scrolled: { el: El; left: number; top: number }[] = [];
	for (const el of Array.from(doc.querySelectorAll("body *")))
		if (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth) scrolled.push({ el, left: el.scrollLeft, top: el.scrollTop });
	const startX = win.scrollX;
	const startY = win.scrollY;
	const restoreScroll = () => {
		for (const s of scrolled) {
			s.el.scrollLeft = s.left;
			s.el.scrollTop = s.top;
		}
		win.scrollTo(startX, startY);
	};

	/** The part of `r` that its clipping ancestors (overflow not visible) leave in view, and the viewport. */
	const clipped = (el: El, r: Rect) => {
		let { left, top, right, bottom } = r;
		for (let a = el.parentElement; a && a !== doc.body && a !== doc.documentElement; a = a.parentElement) {
			const as = styleOf(a);
			if (!hides(as.overflowX) && !hides(as.overflowY)) continue;
			const ar = a.getBoundingClientRect();
			if (hides(as.overflowX)) {
				left = Math.max(left, ar.left);
				right = Math.min(right, ar.right);
			}
			if (hides(as.overflowY)) {
				top = Math.max(top, ar.top);
				bottom = Math.min(bottom, ar.bottom);
			}
		}
		return { left, top, right, bottom };
	};
	/**
	 * Bring `el` into view (the window and any box it scrolls in) if any of
	 * it is out, or of the 44 × 44 px around its centre that a hit area may
	 * take: scrolled to the centre, as far as the page scrolls.
	 */
	const reveal = (el: El): Rect => {
		let r = el.getBoundingClientRect();
		const v = clipped(el, r);
		const cx = r.left + r.width / 2;
		const cy = r.top + r.height / 2;
		const left = Math.min(r.left, cx - 22);
		const right = Math.max(r.right, cx + 22);
		const top = Math.min(r.top, cy - 22);
		const bottom = Math.max(r.bottom, cy + 22);
		const fits = right - left <= Math.min(W, v.right - v.left) && bottom - top <= Math.min(H, v.bottom - v.top);
		const out = (x0: number, y0: number, x1: number, y1: number) => x0 < Math.max(0, v.left) || x1 > Math.min(W, v.right) || y0 < Math.max(0, v.top) || y1 > Math.min(H, v.bottom);
		if (fits ? out(left, top, right, bottom) : out(cx, cy, cx, cy)) {
			el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
			r = el.getBoundingClientRect();
		}
		return r;
	};
	/**
	 * The effective hit area: how many pixels, on the line through the
	 * target's centre, still take a click on it, across and down. Hit testing
	 * works on the pixel grid (a probe at 306.5 lands on what covers 307), so
	 * whole pixels are probed: a 44 px area counts 44 of them wherever its
	 * edges fall. The centre itself must land on the target (else 0 × 0:
	 * unreachable, whatever the rest). Wide or tall targets are also crossed
	 * a quarter of their size off centre, and the largest count is kept: the
	 * seek bar's `::before` (28 px above the bar) is under the big Play button
	 * at the bar's centre column, and 44 px tall along the rest of the bar.
	 */
	const probe = (el: El): Pick<Target, "hit" | "landsOn" | "underOverlay"> => {
		const r = reveal(el);
		const cx = Math.round(r.left + r.width / 2);
		const cy = Math.round(r.top + r.height / 2);
		if (cx < 0 || cy < 0 || cx >= W || cy >= H) return { hit: null, underOverlay: false };
		if (!lands(el, cx, cy)) {
			const at = topAt(cx, cy);
			return { hit: { width: 0, height: 0 }, landsOn: at ? describe(at) : "nothing", underOverlay: !!at?.closest(OVERLAY) && !el.closest(OVERLAY) };
		}
		/** From (x, y), which lands on `el`, how many more pixels along (dx, dy) do. */
		const reach = (x: number, y: number, dx: number, dy: number, max: number) => {
			let d = 0;
			while (d < max && lands(el, x + dx * (d + 1), y + dy * (d + 1))) d++;
			return d;
		};
		const maxX = Math.ceil(r.width / 2) + 40;
		const maxY = Math.ceil(r.height / 2) + 40;
		let width = 0;
		let height = 0;
		for (const f of [0, -0.25, 0.25]) {
			const y = Math.round(cy + f * r.height);
			if (lands(el, cx, y)) width = Math.max(width, reach(cx, y, -1, 0, maxX) + reach(cx, y, 1, 0, maxX) + 1);
			const x = Math.round(cx + f * r.width);
			if (lands(el, x, cy)) height = Math.max(height, reach(x, cy, 0, -1, maxY) + reach(x, cy, 0, 1, maxY) + 1);
		}
		return { hit: { width, height }, underOverlay: false };
	};

	const isPicture = (el: El) => {
		const frame = el.parentElement;
		if (el.tagName !== "BUTTON" || !frame?.matches(".player-frame")) return false;
		const a = el.getBoundingClientRect();
		const b = frame.getBoundingClientRect();
		return Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;
	};
	const overlayOpen = Array.from(doc.querySelectorAll(MODAL)).some(visible);

	// Targets.
	const targets: Target[] = [];
	for (const el of Array.from(doc.querySelectorAll(INTERACTIVE))) {
		if (el.matches(THUMB) || !visible(el) || el.closest(".sr-only")) continue;
		const role = el.getAttribute("role");
		const disabled =
			el.hasAttribute("disabled") ||
			// A Slider by its thumb (the root may carry a tooltip trigger's `data-disabled`: the volume slider's, while its tooltip is off).
			(el.matches("[data-slider-root]") && !!el.querySelector(THUMB)?.hasAttribute("data-disabled")) ||
			// `data-disabled` only on menu items, options and tabs (bits-ui's disabled state there; a tooltip trigger has it while its tooltip is off).
			(el.hasAttribute("data-disabled") && /^(menuitem|option|tab)/.test(role ?? ""));
		const inOverlay = !!el.closest(OVERLAY);
		// Behind an open menu or dialog the page takes no click on purpose (bits-ui, <dialog>): not probed.
		const measured = overlayOpen && !inOverlay ? { hit: null, underOverlay: true } : probe(el);
		targets.push({
			tag: el.tagName.toLowerCase(),
			role: role ?? (el.matches("[data-slider-root]") ? "slider root" : null),
			name: el.matches("[data-slider-root]") ? accessibleName(el.querySelector(THUMB) ?? el) : accessibleName(el),
			variant: el.getAttribute("data-variant"),
			box: pageBox(el.getBoundingClientRect()),
			...measured,
			inPlayer: !!el.closest(".player-frame"),
			picture: isPicture(el),
			inOverlay,
			disabled,
		});
	}
	restoreScroll();

	// Text: every element with its own text; and every element past the viewport's edges.
	const text: TextIssue[] = [];
	const fonts = new Map<string, FontUse>();
	const offenders: PageMetrics["offenders"] = [];

	const transparent = (c: string) => c === "transparent" || /^rgba\(.*,\s*0\)$/.test(c) || /\/\s*0\)$/.test(c);
	const inRect = (r: Rect, x: number, y: number) => x >= r.left && x < r.right && y >= r.top && y < r.bottom;
	/** The own text of `e` (its text nodes, not its children's) has a glyph box at (x, y). */
	const textAt = (e: El, x: number, y: number) => {
		for (const node of Array.from(e.childNodes)) {
			if (node.nodeType !== 3 || !(node.textContent ?? "").trim()) continue;
			const range = doc.createRange();
			range.selectNodeContents(node);
			if (Array.from(range.getClientRects()).some((r) => inRect(r, x, y))) return true;
		}
		return false;
	};
	/** `e` paints something at (x, y) inside its own box: text, an icon or image, a background, a border (not a ::before/::after hit area). */
	const paints = (e: El, x: number, y: number) => {
		if (!visible(e)) return false;
		const r = e.getBoundingClientRect();
		if (!inRect(r, x, y)) return false;
		if (e.closest("svg") || ["IMG", "VIDEO", "CANVAS", "INPUT", "TEXTAREA", "SELECT", "IFRAME"].includes(e.tagName.toUpperCase())) return true;
		if (textAt(e, x, y)) return true;
		const st = styleOf(e);
		if (st.backgroundImage !== "none" || !transparent(st.backgroundColor)) return true;
		if (transparent(st.borderTopColor)) return false;
		const bw = (v: string) => parseFloat(v) || 0;
		return x < r.left + bw(st.borderLeftWidth) || x >= r.right - bw(st.borderRightWidth) || y < r.top + bw(st.borderTopWidth) || y >= r.bottom - bw(st.borderBottomWidth);
	};
	/** What paints over `el`'s text at (x, y), in paint order (hit testing, every element hit-testable meanwhile); null if `el` is on top there. */
	const coverAt = (el: El, x: number, y: number): El | null => {
		for (const e of doc.elementsFromPoint(x, y)) {
			if (e === el || el.contains(e) || e.contains(el)) return null; // reached the text (or, before it, its own box: not its glyphs)
			if (paints(e, x, y)) return e;
		}
		return null;
	};
	/** Where to test a text for covers: the centre and both ends of each of its first lines. */
	const textPoints = (el: El) => {
		const points: [number, number][] = [];
		for (const node of Array.from(el.childNodes)) {
			if (node.nodeType !== 3 || !(node.textContent ?? "").trim()) continue;
			const range = doc.createRange();
			range.selectNodeContents(node);
			for (const r of Array.from(range.getClientRects()).slice(0, 4)) {
				if (r.width < 1 || r.height < 1) continue;
				const y = r.top + r.height / 2;
				const inset = Math.min(4, r.width / 4);
				points.push([r.left + r.width / 2, y], [r.left + inset, y], [r.right - inset, y]);
			}
		}
		return points;
	};

	const force = doc.createElement("style");
	force.textContent = "*, *::before, *::after { pointer-events: auto !important; }";
	doc.head.appendChild(force);
	try {
		for (const el of Array.from(doc.querySelectorAll("body *"))) {
			if (SKIP_TEXT.has(el.tagName.toUpperCase()) || el === force || !visible(el) || el.closest(".sr-only")) continue;
			const r = el.getBoundingClientRect();

			// Past the viewport's left or right edge, where no ancestor clips it.
			if (offenders.length < 10 && (r.right > W + 1 || r.left < -1)) {
				const v = clipped(el, r);
				if (v.right > v.left && (v.right > W + 1 || v.left < -1)) offenders.push({ tag: el.tagName.toLowerCase(), text: short(ownText(el) || describe(el), 40), box: pageBox(r) });
			}

			const own = ownText(el);
			if (!own) continue;
			const style = styleOf(el);
			const inPlayer = !!el.closest(".player-frame");
			const issue = (kind: TextIssue["kind"], extra: Partial<TextIssue> = {}) =>
				text.push({ kind, tag: el.tagName.toLowerCase(), text: short(el.innerText ?? own), box: pageBox(el.getBoundingClientRect()), cut: null, inPlayer, ...extra });

			// Type scale.
			const key = `${style.fontSize} ${style.fontWeight} ${inPlayer}`;
			const use = fonts.get(key);
			if (use) use.count++;
			else fonts.set(key, { size: style.fontSize, weight: style.fontWeight, inPlayer, count: 1, sample: short(own, 40) });

			// Clipped in its own box (block boxes only: inline ones have no client size).
			const clips = (v: string) => v === "hidden" || v === "clip";
			let cut = false;
			if (!style.display.startsWith("inline") || style.display === "inline-block" || style.display === "inline-flex") {
				if (clips(style.overflowX) && el.scrollWidth > el.clientWidth + 1) {
					issue(style.textOverflow === "ellipsis" ? "ellipsis" : "clipped", { cut: el.getAttribute("data-cut") });
					cut = true;
				} else if (clips(style.overflowY) && el.scrollHeight > el.clientHeight + 1) {
					issue("clipped", { cut: el.getAttribute("data-cut") });
					cut = true;
				}
			}
			// Clipped by the first ancestor that hides its overflow.
			for (let a = el.parentElement; !cut && a && a !== doc.body; a = a.parentElement) {
				const as = styleOf(a);
				if (!clips(as.overflowX) && !clips(as.overflowY)) continue;
				const ar = a.getBoundingClientRect();
				const out = (clips(as.overflowX) && (r.left < ar.left - 1 || r.right > ar.right + 1)) || (clips(as.overflowY) && (r.top < ar.top - 1 || r.bottom > ar.bottom + 1));
				if (out && !a.closest(".sr-only")) issue(as.textOverflow === "ellipsis" ? "ellipsis" : "clipped", { by: describe(a), cut: a.getAttribute("data-cut") });
				break;
			}

			// Covered at the centre or ends of its lines.
			reveal(el);
			for (const [x, y] of textPoints(el)) {
				if (x < 0 || y < 0 || x >= W || y >= H) continue;
				const at = coverAt(el, x, y);
				if (!at) continue;
				issue("covered", { by: describe(at), byOverlay: !!at.closest(OVERLAY) && !el.closest(OVERLAY) });
				break;
			}
		}
	} finally {
		force.remove();
		restoreScroll();
	}

	const scrollWidth = doc.documentElement.scrollWidth;
	return {
		viewport: { width: W, height: H },
		pointerCoarse: win.matchMedia("(pointer: coarse)").matches,
		scrollWidth,
		overflowX: scrollWidth - W,
		offenders,
		overlayOpen,
		targets,
		text,
		fonts: [...fonts.values()].sort((a, b) => b.count - a.count),
	};
}
