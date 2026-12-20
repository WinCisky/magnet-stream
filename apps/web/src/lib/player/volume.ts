export const VOLUME_KEY = "mw-volume";
export const VOLUME_STEP = 0.05;
export const DEFAULT_VOLUME = 1;

export function normalizeVolume(volume: number): number {
	if (typeof volume !== "number" || !Number.isFinite(volume)) return DEFAULT_VOLUME;
	const clamped = Math.min(1, Math.max(0, volume));
	return Math.round(clamped / VOLUME_STEP) / Math.round(1 / VOLUME_STEP);
}

// Untrusted: a plain decimal in (0, 1]; anything else (0 included: silence is mute, not a level) is the default.
export function parseVolume(stored: string | null | undefined): number {
	if (typeof stored !== "string" || !/^\s*[01](\.\d{1,6})?\s*$/.test(stored)) return DEFAULT_VOLUME;
	const v = normalizeVolume(Number(stored));
	return v > 0 ? v : DEFAULT_VOLUME;
}

type VolumeStorage = Pick<Storage, "getItem" | "setItem">;

function localStore(): VolumeStorage | null {
	try {
		return globalThis.localStorage ?? null;
	} catch {
		return null;
	}
}

export function loadVolume(storage: VolumeStorage | null = localStore()): number {
	try {
		return parseVolume(storage?.getItem(VOLUME_KEY));
	} catch {
		return DEFAULT_VOLUME;
	}
}

// A volume of 0 is not kept: the last audible level comes back next time.
export function saveVolume(volume: number, storage: VolumeStorage | null = localStore()): void {
	const v = normalizeVolume(volume);
	if (v <= 0) return;
	try {
		storage?.setItem(VOLUME_KEY, String(v));
	} catch {
	}
}
