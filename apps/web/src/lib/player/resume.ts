export const RESUME_MIN_MS = 10_000;
export const RESUME_END_MS = 30_000;

export function resumePoint(position: { ms: number; durationMs: number } | null | undefined): number {
	if (!position) return 0;
	const { ms, durationMs } = position;
	if (!Number.isFinite(ms) || !Number.isFinite(durationMs) || durationMs <= 0 || ms < RESUME_MIN_MS) return 0;
	if (ms > durationMs - RESUME_END_MS || ms > durationMs * 0.95) return 0;
	return Math.floor(ms);
}
