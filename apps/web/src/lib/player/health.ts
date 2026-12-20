export const RATE_TAU_MS = 5_000;
export const HYSTERESIS = 0.05;
export const STEADY = 0.005;
export const SETTLE_MS = 3_000;
export const WARMUP_MS = 2_000;
export const RED_RATIO = 0.8;
export const YELLOW_RATIO = 1;
export const GREEN_RATIO = 1.5;

export const STATUS_STOPS = {
	red: { l: 0.63, c: 0.2, h: 25 },
	yellow: { l: 0.8, c: 0.16, h: 85 },
	green: { l: 0.7, c: 0.17, h: 150 },
} as const;

export type HealthState = "measuring" | "rate" | "complete";

export interface HealthMemory {
	at: number;
	since: number;
	sum: number;
	weight: number;
	held: number | null;
	anchor: number | null;
	anchorAt: number;
}

export interface StreamHealth {
	state: HealthState;
	rate: number | null;
	needed: number | null;
	ratio: number | null;
	held: number | null;
	level: number;
	hue: number | null;
	color: string | null;
	memory: HealthMemory | null;
}

export interface StreamHealthInput {
	rate: number | null;
	bitrate: number | null;
	playbackRate: number;
	phase: string;
	previous?: StreamHealth | null;
	now?: number;
}

const known = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n);

export function levelOf(ratio: number): number {
	if (!Number.isFinite(ratio) || ratio <= RED_RATIO) return 0;
	if (ratio >= GREEN_RATIO) return 1;
	if (ratio <= YELLOW_RATIO) return (0.5 * (ratio - RED_RATIO)) / (YELLOW_RATIO - RED_RATIO);
	return 0.5 + (0.5 * (ratio - YELLOW_RATIO)) / (GREEN_RATIO - YELLOW_RATIO);
}

export function colorAt(level: number): { l: number; c: number; h: number } {
	const t = Math.min(1, Math.max(0, Number.isFinite(level) ? level : 0));
	const [a, b, u] = t <= 0.5 ? [STATUS_STOPS.red, STATUS_STOPS.yellow, t / 0.5] : [STATUS_STOPS.yellow, STATUS_STOPS.green, (t - 0.5) / 0.5];
	const mix = (x: number, y: number) => x + (y - x) * u;
	return { l: mix(a.l, b.l), c: mix(a.c, b.c), h: mix(a.h, b.h) };
}

export function cssColor(color: { l: number; c: number; h: number }): string {
	return `oklch(${round(color.l, 3)} ${round(color.c, 3)} ${round(color.h, 1)})`;
}

function round(n: number, decimals: number): number {
	const f = 10 ** decimals;
	return Math.round(n * f) / f;
}

export function holdRatio(held: number | null, ratio: number, band = HYSTERESIS): number {
	if (held === null || !Number.isFinite(held)) return ratio;
	const low = ratio / (1 + band);
	const high = ratio * (1 + band);
	if (held < low) return low;
	if (held > high) return high;
	return held;
}

export function settleRatio(memory: Pick<HealthMemory, "held" | "anchor" | "anchorAt">, ratio: number, now: number): Pick<HealthMemory, "held" | "anchor" | "anchorAt"> {
	let held = holdRatio(memory.held, ratio);
	const moving = memory.anchor === null || !(Math.abs(ratio - memory.anchor) <= STEADY * memory.anchor);
	if (moving) return { held, anchor: ratio, anchorAt: now };
	if (now - memory.anchorAt < SETTLE_MS) return { held, anchor: memory.anchor, anchorAt: memory.anchorAt };
	held = ratio;
	return { held, anchor: ratio, anchorAt: now };
}

function shaped(
	state: HealthState,
	rate: number | null,
	needed: number | null,
	ratio: number | null,
	held: number | null,
	level: number,
	memory: HealthMemory | null,
): StreamHealth {
	const color = state === "measuring" ? null : colorAt(level);
	return { state, rate, needed, ratio, held, level, hue: color ? round(color.h, 1) : null, color: color ? cssColor(color) : null, memory };
}

export function streamHealth(input: StreamHealthInput): StreamHealth {
	const now = known(input.now) ? input.now : Date.now();
	const speed = known(input.playbackRate) && input.playbackRate > 0 ? input.playbackRate : 1;
	const needed = known(input.bitrate) && input.bitrate > 0 ? input.bitrate * speed : null;
	if (input.phase === "complete") return shaped("complete", null, needed, null, null, 1, null);
	if (input.phase !== "recovering") return shaped("measuring", null, needed, null, null, 0, null);

	const prev = input.previous?.memory ?? null;
	let memory: HealthMemory | null = prev;
	if (known(input.rate) && input.rate >= 0) {
		if (!prev || now < prev.at) {
			memory = { at: now, since: now, sum: 0, weight: 0, held: null, anchor: null, anchorAt: now };
		} else {
			const dt = now - prev.at;
			const keep = Math.exp(-dt / RATE_TAU_MS);
			memory = { ...prev, at: now, sum: prev.sum * keep + input.rate * (1 - keep), weight: prev.weight * keep + (1 - keep) };
		}
	}
	const warm = memory !== null && memory.weight > 0 && now - memory.since >= WARMUP_MS;
	const rate = warm && memory ? memory.sum / memory.weight : null;
	if (rate === null || needed === null || !memory) return shaped("measuring", rate, needed, null, null, 0, memory);
	const ratio = rate / needed;
	memory = { ...memory, ...settleRatio(memory, ratio, now) };
	return shaped("rate", rate, needed, ratio, memory.held, levelOf(memory.held ?? ratio), memory);
}
