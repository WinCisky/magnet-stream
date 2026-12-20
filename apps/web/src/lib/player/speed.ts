export const MIN_RATE = 1;
export const MAX_RATE = 3;
export const RATE_STEP = 0.05;
export const KEY_STEP = 0.25;
export const RATE_PRESETS: readonly number[] = [1, 1.25, 1.5, 2, 3];
export const RATE_KEY = "mw-playback-rate";

export function normalizeRate(rate: number): number {
	if (typeof rate !== "number" || !Number.isFinite(rate)) return MIN_RATE;
	const clamped = Math.min(MAX_RATE, Math.max(MIN_RATE, rate));
	return Math.round(clamped / RATE_STEP) / Math.round(1 / RATE_STEP);
}

export function stepRate(rate: number, delta: number): number {
	return normalizeRate(normalizeRate(rate) + delta);
}

export function rateForKey(key: string, rate: number): number | null {
	if (key === ">") return stepRate(rate, KEY_STEP);
	if (key === "<") return stepRate(rate, -KEY_STEP);
	return null;
}

export function formatRate(rate: number): string {
	return String(Number(normalizeRate(rate).toFixed(2)));
}

export function isPreset(rate: number): boolean {
	return RATE_PRESETS.includes(rate);
}

export function parseRate(stored: string | null | undefined): number {
	if (typeof stored !== "string" || !/^\s*\d{1,3}(\.\d{1,6})?\s*$/.test(stored)) return MIN_RATE;
	return normalizeRate(Number(stored));
}

type RateStorage = Pick<Storage, "getItem" | "setItem">;

function sessionStore(): RateStorage | null {
	try {
		return globalThis.sessionStorage ?? null;
	} catch {
		return null;
	}
}

export function loadRate(storage: RateStorage | null = sessionStore()): number {
	try {
		return parseRate(storage?.getItem(RATE_KEY));
	} catch {
		return MIN_RATE;
	}
}

export function saveRate(rate: number, storage: RateStorage | null = sessionStore()): void {
	try {
		storage?.setItem(RATE_KEY, formatRate(rate));
	} catch {
	}
}

export function effectiveBitrate(bitrate: number, rate: number): number {
	return bitrate * normalizeRate(rate);
}
