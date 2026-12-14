// Playback speed (UX-04, docs/design.md §6.2): 1× to 3× in steps of 0.05,
// presets 1, 1.25, 1.5, 2 and 3, Shift+> / Shift+< step by 0.25 (as on
// YouTube). Kept in sessionStorage for the browser session: what is read
// back is untrusted (parsed, clamped, rounded; anything else is 1×).

export const MIN_RATE = 1;
export const MAX_RATE = 3;
/** The slider's step and the − / + buttons'. */
export const RATE_STEP = 0.05;
/** Shift+> and Shift+<. */
export const KEY_STEP = 0.25;
export const RATE_PRESETS: readonly number[] = [1, 1.25, 1.5, 2, 3];
/** sessionStorage key. */
export const RATE_KEY = "mw-playback-rate";

/**
 * Within [1, 3] and on the 0.05 grid, as an exact decimal (1.35, never
 * 1.3500000000000001: presets match by equality). Not a finite number: 1.
 */
export function normalizeRate(rate: number): number {
	if (typeof rate !== "number" || !Number.isFinite(rate)) return MIN_RATE;
	const clamped = Math.min(MAX_RATE, Math.max(MIN_RATE, rate));
	return Math.round(clamped / RATE_STEP) / Math.round(1 / RATE_STEP);
}

/** `rate` moved by `delta`, clamped and rounded. */
export function stepRate(rate: number, delta: number): number {
	return normalizeRate(normalizeRate(rate) + delta);
}

/** The rate after a key press in the player (`>`: faster, `<`: slower), null for any other key. */
export function rateForKey(key: string, rate: number): number | null {
	if (key === ">") return stepRate(rate, KEY_STEP);
	if (key === "<") return stepRate(rate, -KEY_STEP);
	return null;
}

/** Two decimals, trailing zeros trimmed: "1", "1.25", "1.3" (the caller adds "×"). */
export function formatRate(rate: number): string {
	return String(Number(normalizeRate(rate).toFixed(2)));
}

/** Whether a preset is exactly this rate (only then is it highlighted). */
export function isPreset(rate: number): boolean {
	return RATE_PRESETS.includes(rate);
}

/** A stored value: a plain decimal number, clamped and rounded; anything else (or nothing) is 1. */
export function parseRate(stored: string | null | undefined): number {
	if (typeof stored !== "string" || !/^\s*\d{1,3}(\.\d{1,6})?\s*$/.test(stored)) return MIN_RATE;
	return normalizeRate(Number(stored));
}

type RateStorage = Pick<Storage, "getItem" | "setItem">;

function sessionStore(): RateStorage | null {
	try {
		return globalThis.sessionStorage ?? null;
	} catch {
		// Blocked storage (sandboxed frame, privacy settings).
		return null;
	}
}

/** The rate kept for this browser session (1 if none, unreadable or invalid). */
export function loadRate(storage: RateStorage | null = sessionStore()): number {
	try {
		return parseRate(storage?.getItem(RATE_KEY));
	} catch {
		return MIN_RATE;
	}
}

/** Keep the rate for this browser session (best effort). */
export function saveRate(rate: number, storage: RateStorage | null = sessionStore()): void {
	try {
		storage?.setItem(RATE_KEY, formatRate(rate));
	} catch {
		// Full or blocked: the rate holds for this page only.
	}
}

/** The bytes per second playback consumes at this rate (the recovery's window and the speed tag, UX-03). */
export function effectiveBitrate(bitrate: number, rate: number): number {
	return bitrate * normalizeRate(rate);
}
