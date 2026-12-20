export const START_SECONDS = 10;
export const RESUME_SECONDS = 5;
export const FALLBACK_BITRATE = 625_000;
export const CHECK_MS = 250;
const MIN_BITRATE = 1_000;
const MAX_BITRATE = 1_000_000_000;

export type HoldKind = "start" | "resume";

export interface BufferView {
	size: number;
	bitrate: number | null;
	available(offset: number, limit: number): number;
}

export interface Thresholds {
	startSeconds: number;
	resumeSeconds: number;
}

export const DEFAULT_THRESHOLDS: Readonly<Thresholds> = { startSeconds: START_SECONDS, resumeSeconds: RESUME_SECONDS };

export function averageBitrate(sizeBytes: number, durationMs: number): number | null {
	if (!Number.isFinite(sizeBytes) || !Number.isFinite(durationMs) || sizeBytes <= 0 || durationMs <= 0) return null;
	const rate = sizeBytes / (durationMs / 1000);
	return rate >= MIN_BITRATE && rate <= MAX_BITRATE ? rate : null;
}

export function byteAt(ms: number, durationMs: number, size: number): number {
	if (!(size > 0) || !(durationMs > 0) || !Number.isFinite(ms)) return 0;
	const fraction = Math.min(1, Math.max(0, ms / durationMs));
	return Math.min(size - 1, Math.floor(fraction * size));
}

export interface Ahead {
	ms: number;
	toEnd: boolean;
}

export function aheadOf(view: BufferView, offset: number, seconds: number): Ahead {
	const bitrate = view.bitrate ?? FALLBACK_BITRATE;
	const at = Math.min(Math.max(0, Math.floor(offset)), Math.max(0, view.size));
	const need = Math.ceil(seconds * bitrate);
	const bytes = at >= view.size ? 0 : view.available(at, need);
	return { ms: (1000 * bytes) / bitrate, toEnd: at + bytes >= view.size };
}

export function bufferReady(kind: HoldKind, view: BufferView, offset: number, thresholds: Thresholds = DEFAULT_THRESHOLDS): boolean {
	const seconds = kind === "start" ? thresholds.startSeconds : thresholds.resumeSeconds;
	const ahead = aheadOf(view, offset, seconds);
	return ahead.toEnd || ahead.ms >= seconds * 1000;
}

export interface HoldResult {
	kind: HoldKind;
	aheadMs: number;
	toEnd: boolean;
	heldMs: number;
}

export function waitForBuffer(
	kind: HoldKind,
	view: () => BufferView,
	offset: () => number,
	signal: AbortSignal,
	{ thresholds = DEFAULT_THRESHOLDS, intervalMs = CHECK_MS, now = () => performance.now() }: { thresholds?: Thresholds; intervalMs?: number; now?: () => number } = {},
): Promise<HoldResult> {
	const startedAt = now();
	const seconds = kind === "start" ? thresholds.startSeconds : thresholds.resumeSeconds;
	return new Promise((resolve, reject) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		const check = () => {
			if (signal.aborted) return;
			const v = view();
			const at = offset();
			if (bufferReady(kind, v, at, thresholds)) {
				signal.removeEventListener("abort", onAbort);
				const ahead = aheadOf(v, at, seconds);
				resolve({ kind, aheadMs: Math.round(ahead.ms), toEnd: ahead.toEnd, heldMs: Math.round(now() - startedAt) });
				return;
			}
			timer = setTimeout(check, intervalMs);
		};
		if (signal.aborted) return reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		check();
	});
}
