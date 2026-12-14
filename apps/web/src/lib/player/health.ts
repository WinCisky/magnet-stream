// The speed tag (UX-03, docs/design.md §5.4): is the download keeping up
// with the video? The rate needed is the video's average bitrate times the
// playback speed; the ratio is the download rate, smoothed, over it. The
// colour runs from red (ratio ≤ 0.8) through yellow (1.0) to green
// (≥ 1.5), interpolated in oklch (design §3, Status scale).
//
// Pure: the caller passes the previous result back in (`previous`) and the
// clock (`now`); nothing here reads the time or keeps state.
//
// - Smoothing: an exponential moving average of the rate with a time
//   constant of `RATE_TAU_MS`, weighted by the time between two calls (not
//   a per-call factor: the snapshot rate doesn't matter). It is bias
//   corrected: until a few time constants have passed it is the weighted
//   mean of what was seen, not a pull towards an initial zero.
// - Hysteresis, on the colour only (the text shows the smoothed ratio, and
//   refreshes at most once a second anyway): the ratio the colour is drawn
//   from (`held`) moves once the smoothed ratio is more than `HYSTERESIS`
//   (relative) away from it, just far enough to be back within that band.
//   Once the smoothed ratio has stayed steady (within `STEADY` of where it
//   was) for `SETTLE_MS`, the held one settles on it: a ramp ends on its
//   true colour, while a ratio wavering around a threshold keeps moving
//   and leaves the colour alone.

/** Time constant of the rate's moving average (ms). */
export const RATE_TAU_MS = 5_000;
/** The colour's ratio stays put while the smoothed one is within ±5 % of it. */
export const HYSTERESIS = 0.05;
/** The smoothed ratio counts as steady while it stays within ±0.5 % of where it was… */
export const STEADY = 0.005;
/** …and once steady this long (ms), the colour settles on it. */
export const SETTLE_MS = 3_000;
/** The rate counts as measured once it has been seen for this long (ms). */
export const WARMUP_MS = 2_000;
/** Ratio at or under which the tag is fully red. */
export const RED_RATIO = 0.8;
/** Ratio at which it is yellow. */
export const YELLOW_RATIO = 1;
/** Ratio at or over which it is fully green. */
export const GREEN_RATIO = 1.5;

/** The three stops of the status scale (design §3): lightness, chroma, hue. */
export const STATUS_STOPS = {
	red: { l: 0.63, c: 0.2, h: 25 },
	yellow: { l: 0.8, c: 0.16, h: 85 },
	green: { l: 0.7, c: 0.17, h: 150 },
} as const;

export type HealthState = "measuring" | "rate" | "complete";

/** What the next call needs (opaque to the caller: pass `previous` back). */
export interface HealthMemory {
	/** When the last rate sample was taken (ms). */
	at: number;
	/** When the first one was (ms). */
	since: number;
	/** Exponentially weighted sum of the rate samples… */
	sum: number;
	/** …and of their weights (sum / weight is the average). */
	weight: number;
	/** The ratio the colour is drawn from (null: none yet). */
	held: number | null;
	/** The smoothed ratio when it was last seen moving (null: none yet)… */
	anchor: number | null;
	/** …and when (ms). */
	anchorAt: number;
}

export interface StreamHealth {
	state: HealthState;
	/** The download rate, smoothed (bytes/s); null: not measured yet. */
	rate: number | null;
	/** The rate the video needs at the current speed (bytes/s); null: not known. */
	needed: number | null;
	/** Smoothed rate / needed (the text); null unless `state` is "rate". */
	ratio: number | null;
	/** The ratio the colour is drawn from (the hysteresis holds it); null unless `state` is "rate". */
	held: number | null;
	/** 0 (red) … 0.5 (yellow) … 1 (green), from `held`; 0 while measuring, 1 when complete. */
	level: number;
	/** The status hue in degrees (oklch); null while measuring (neutral). */
	hue: number | null;
	/** The status colour, `oklch(L C H)`; null while measuring (neutral). */
	color: string | null;
	memory: HealthMemory | null;
}

export interface StreamHealthInput {
	/** Download rate (bytes/s) right now; null, NaN or negative: not known. */
	rate: number | null;
	/** The video's average bitrate at 1× (bytes/s); null, 0 or not finite: not known. */
	bitrate: number | null;
	/** Playback speed (1 = normal); anything not finite and positive counts as 1. */
	playbackRate: number;
	/** The recovery's phase: "recovering" measures, "complete" is complete, anything else is measuring. */
	phase: string;
	previous?: StreamHealth | null;
	/** The clock (ms); default `Date.now()`. */
	now?: number;
}

const known = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n);

/** 0 … 1 from the ratio: piecewise linear between the red, yellow and green ratios. */
export function levelOf(ratio: number): number {
	if (!Number.isFinite(ratio) || ratio <= RED_RATIO) return 0;
	if (ratio >= GREEN_RATIO) return 1;
	if (ratio <= YELLOW_RATIO) return (0.5 * (ratio - RED_RATIO)) / (YELLOW_RATIO - RED_RATIO);
	return 0.5 + (0.5 * (ratio - YELLOW_RATIO)) / (GREEN_RATIO - YELLOW_RATIO);
}

/** The status colour at a level, interpolated in oklch between the stops. */
export function colorAt(level: number): { l: number; c: number; h: number } {
	const t = Math.min(1, Math.max(0, Number.isFinite(level) ? level : 0));
	const [a, b, u] = t <= 0.5 ? [STATUS_STOPS.red, STATUS_STOPS.yellow, t / 0.5] : [STATUS_STOPS.yellow, STATUS_STOPS.green, (t - 0.5) / 0.5];
	const mix = (x: number, y: number) => x + (y - x) * u;
	return { l: mix(a.l, b.l), c: mix(a.c, b.c), h: mix(a.h, b.h) };
}

/** `oklch(0.715 0.18 55)`: three decimals for L and C, one for the hue. */
export function cssColor(color: { l: number; c: number; h: number }): string {
	return `oklch(${round(color.l, 3)} ${round(color.c, 3)} ${round(color.h, 1)})`;
}

function round(n: number, decimals: number): number {
	const f = 10 ** decimals;
	return Math.round(n * f) / f;
}

/** The held ratio after a new smoothed one: moved only as far as needed to be within the band. */
export function holdRatio(held: number | null, ratio: number, band = HYSTERESIS): number {
	if (held === null || !Number.isFinite(held)) return ratio;
	const low = ratio / (1 + band);
	const high = ratio * (1 + band);
	if (held < low) return low;
	if (held > high) return high;
	return held;
}

/**
 * The colour's ratio after a new smoothed one (`ratio`) at `now`: held by
 * the hysteresis, and settled on the smoothed one once that has been
 * steady for `SETTLE_MS`.
 */
export function settleRatio(memory: Pick<HealthMemory, "held" | "anchor" | "anchorAt">, ratio: number, now: number): Pick<HealthMemory, "held" | "anchor" | "anchorAt"> {
	let held = holdRatio(memory.held, ratio);
	const moving = memory.anchor === null || !(Math.abs(ratio - memory.anchor) <= STEADY * memory.anchor);
	if (moving) return { held, anchor: ratio, anchorAt: now };
	if (now - memory.anchorAt < SETTLE_MS) return { held, anchor: memory.anchor, anchorAt: memory.anchorAt };
	// Steady long enough: the colour shows the true ratio, and the next settle is another SETTLE_MS away.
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
	// Not downloading (looking up, finding peers, stopped on an error): nothing to judge, and the average starts over.
	if (input.phase !== "recovering") return shaped("measuring", null, needed, null, null, 0, null);

	const prev = input.previous?.memory ?? null;
	let memory: HealthMemory | null = prev;
	if (known(input.rate) && input.rate >= 0) {
		if (!prev || now < prev.at) {
			// The first sample (or a clock that went back): start the average here.
			memory = { at: now, since: now, sum: 0, weight: 0, held: null, anchor: null, anchorAt: now };
		} else {
			const dt = now - prev.at;
			// The sample stands for the time since the last one: its weight grows with it.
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
