import { describe, expect, it } from "vitest";
import {
	GREEN_RATIO,
	HYSTERESIS,
	RATE_TAU_MS,
	RED_RATIO,
	SETTLE_MS,
	STATUS_STOPS,
	WARMUP_MS,
	YELLOW_RATIO,
	colorAt,
	cssColor,
	holdRatio,
	levelOf,
	settleRatio,
	streamHealth,
	type StreamHealth,
	type StreamHealthInput,
} from "./health";

const BITRATE = 400_000;

/** Feeds `rate` every `stepMs` for `forMs`, starting from `from` (or nothing); returns the last result and the clock. */
function run(
	rate: number | ((t: number) => number),
	forMs: number,
	opts: { from?: { health: StreamHealth | null; now: number }; stepMs?: number; bitrate?: number | null; playbackRate?: number; phase?: string } = {},
): { health: StreamHealth; now: number; seen: StreamHealth[] } {
	const step = opts.stepMs ?? 200;
	let now = opts.from?.now ?? 0;
	let health = opts.from?.health ?? null;
	const seen: StreamHealth[] = [];
	const end = now + forMs;
	do {
		const input: StreamHealthInput = {
			rate: typeof rate === "function" ? rate(now) : rate,
			bitrate: opts.bitrate === undefined ? BITRATE : opts.bitrate,
			playbackRate: opts.playbackRate ?? 1,
			phase: opts.phase ?? "recovering",
			previous: health,
			now,
		};
		health = streamHealth(input);
		seen.push(health);
		now += step;
	} while (now <= end);
	return { health: health!, now, seen };
}

describe("levelOf (thresholds)", () => {
	it("is 0 at or under the red ratio, 0.5 at the yellow one, 1 at or over the green one", () => {
		expect(levelOf(0)).toBe(0);
		expect(levelOf(0.5)).toBe(0);
		expect(levelOf(RED_RATIO)).toBe(0);
		expect(levelOf(YELLOW_RATIO)).toBe(0.5);
		expect(levelOf(GREEN_RATIO)).toBe(1);
		expect(levelOf(4)).toBe(1);
	});

	it("is linear in between", () => {
		expect(levelOf(0.9)).toBeCloseTo(0.25, 10);
		expect(levelOf(1.25)).toBeCloseTo(0.75, 10);
		expect(levelOf(0.81)).toBeGreaterThan(0);
		expect(levelOf(1.49)).toBeLessThan(1);
	});

	it("is red for anything that isn't a number", () => {
		expect(levelOf(Number.NaN)).toBe(0);
	});
});

describe("colorAt (interpolation in oklch)", () => {
	it("hits the three stops of design §3", () => {
		expect(colorAt(0)).toEqual(STATUS_STOPS.red);
		expect(colorAt(0.5)).toEqual(STATUS_STOPS.yellow);
		expect(colorAt(1)).toEqual(STATUS_STOPS.green);
		expect(cssColor(colorAt(0))).toBe("oklch(0.63 0.2 25)");
		expect(cssColor(colorAt(0.5))).toBe("oklch(0.8 0.16 85)");
		expect(cssColor(colorAt(1))).toBe("oklch(0.7 0.17 150)");
	});

	it("interpolates lightness, chroma and hue between two stops", () => {
		const quarter = colorAt(0.25);
		expect(quarter.l).toBeCloseTo((0.63 + 0.8) / 2, 10);
		expect(quarter.c).toBeCloseTo((0.2 + 0.16) / 2, 10);
		expect(quarter.h).toBeCloseTo(55, 10);
		const threeQuarters = colorAt(0.75);
		expect(threeQuarters.l).toBeCloseTo(0.75, 10);
		expect(threeQuarters.c).toBeCloseTo(0.165, 10);
		expect(threeQuarters.h).toBeCloseTo(117.5, 10);
		expect(cssColor(quarter)).toBe("oklch(0.715 0.18 55)");
	});

	it("the hue only grows from red to green", () => {
		let last = -1;
		for (let i = 0; i <= 100; i++) {
			const h = colorAt(i / 100).h;
			expect(h).toBeGreaterThanOrEqual(last);
			last = h;
		}
	});

	it("clamps the level", () => {
		expect(colorAt(-1)).toEqual(STATUS_STOPS.red);
		expect(colorAt(2)).toEqual(STATUS_STOPS.green);
		expect(colorAt(Number.NaN)).toEqual(STATUS_STOPS.red);
	});
});

describe("streamHealth: states", () => {
	it("measures while the recovery hasn't started", () => {
		for (const phase of ["metadata", "peers", "error"]) {
			const h = streamHealth({ rate: 1e6, bitrate: BITRATE, playbackRate: 1, phase, now: 0 });
			expect(h.state).toBe("measuring");
			expect(h.color).toBeNull();
			expect(h.hue).toBeNull();
			expect(h.ratio).toBeNull();
			expect(h.memory).toBeNull();
		}
	});

	it("is complete (green) once the file is verified, whatever the rate", () => {
		const { health } = run(10_000, 10_000);
		const h = streamHealth({ rate: 0, bitrate: BITRATE, playbackRate: 1, phase: "complete", previous: health, now: 11_000 });
		expect(h.state).toBe("complete");
		expect(h.level).toBe(1);
		expect(h.color).toBe("oklch(0.7 0.17 150)");
		expect(h.hue).toBe(150);
		expect(h.ratio).toBeNull();
	});

	it("an unknown bitrate keeps it measuring (neutral), the rate still measured", () => {
		for (const bitrate of [null, 0, Number.NaN, -5, Number.POSITIVE_INFINITY]) {
			const { health } = run(1e6, 10_000, { bitrate });
			expect(health.state).toBe("measuring");
			expect(health.color).toBeNull();
			expect(health.level).toBe(0);
			expect(health.needed).toBeNull();
			expect(health.rate).toBeCloseTo(1e6, 0);
		}
	});

	it("an unknown rate keeps it measuring", () => {
		for (const rate of [Number.NaN, -1]) {
			const { health } = run(rate, 10_000);
			expect(health.state).toBe("measuring");
			expect(health.rate).toBeNull();
			expect(health.needed).toBe(BITRATE);
		}
		const none = streamHealth({ rate: null, bitrate: BITRATE, playbackRate: 1, phase: "recovering", now: 0 });
		expect(none.state).toBe("measuring");
	});

	it("measures for the warm-up, then shows the rate", () => {
		const { seen } = run(2 * BITRATE, 4_000);
		const firstRate = seen.findIndex((h) => h.state === "rate");
		expect(firstRate).toBe(WARMUP_MS / 200);
		expect(seen.slice(0, firstRate).every((h) => h.state === "measuring")).toBe(true);
		expect(seen.slice(firstRate).every((h) => h.state === "rate")).toBe(true);
	});

	it("leaving the recovery starts the average over", () => {
		const { health, now } = run(2 * BITRATE, 10_000);
		const away = streamHealth({ rate: 0, bitrate: BITRATE, playbackRate: 1, phase: "peers", previous: health, now });
		expect(away.memory).toBeNull();
		const back = streamHealth({ rate: 0, bitrate: BITRATE, playbackRate: 1, phase: "recovering", previous: away, now: now + 200 });
		expect(back.state).toBe("measuring");
	});

	it("starts over when the clock goes back", () => {
		const { health } = run(2 * BITRATE, 10_000);
		const h = streamHealth({ rate: BITRATE, bitrate: BITRATE, playbackRate: 1, phase: "recovering", previous: health, now: 0 });
		expect(h.state).toBe("measuring");
		expect(h.memory?.since).toBe(0);
	});
});

describe("streamHealth: colour from the ratio", () => {
	it("red when slower than the video, yellow when even, green well above", () => {
		expect(run(0.5 * BITRATE, 30_000).health).toMatchObject({ state: "rate", level: 0, color: "oklch(0.63 0.2 25)" });
		const even = run(BITRATE, 30_000).health;
		expect(even.state).toBe("rate");
		expect(even.ratio).toBeCloseTo(1, 2);
		expect(even.level).toBeCloseTo(0.5, 1);
		expect(even.hue).toBeCloseTo(85, -1);
		expect(run(2 * BITRATE, 30_000).health).toMatchObject({ state: "rate", level: 1, color: "oklch(0.7 0.17 150)" });
	});

	it("nothing arriving is red", () => {
		const { health } = run(0, 30_000);
		expect(health.state).toBe("rate");
		expect(health.ratio).toBe(0);
		expect(health.level).toBe(0);
	});

	it("the playback speed scales the need", () => {
		// 1.6× the bitrate: green at 1×, under the need at 2× (0.8: red), even at 1.6×.
		const at1 = run(1.6 * BITRATE, 30_000).health;
		expect(at1.needed).toBe(BITRATE);
		expect(at1.level).toBe(1);
		const at2 = run(1.6 * BITRATE, 30_000, { playbackRate: 2 }).health;
		expect(at2.needed).toBe(2 * BITRATE);
		expect(at2.ratio).toBeCloseTo(0.8, 2);
		expect(at2.level).toBeLessThan(0.05);
		const at16 = run(1.6 * BITRATE, 30_000, { playbackRate: 1.6 }).health;
		expect(at16.ratio).toBeCloseTo(1, 2);
		// A bad speed counts as 1×.
		expect(run(1.6 * BITRATE, 1_000, { playbackRate: Number.NaN }).health.needed).toBe(BITRATE);
		expect(run(1.6 * BITRATE, 1_000, { playbackRate: 0 }).health.needed).toBe(BITRATE);
	});

	it("a speed change moves the ratio at once (the rate's average is kept)", () => {
		const fast = run(1.6 * BITRATE, 30_000);
		const h = streamHealth({ rate: 1.6 * BITRATE, bitrate: BITRATE, playbackRate: 3, phase: "recovering", previous: fast.health, now: fast.now });
		expect(h.state).toBe("rate");
		// The text at once; the colour within the hysteresis band of 1.6 / 3.
		expect(h.ratio!).toBeCloseTo(1.6 / 3, 6);
		expect(h.held!).toBeLessThanOrEqual((1.6 / 3) * (1 + HYSTERESIS) + 1e-9);
		expect(h.level).toBe(0);
	});
});

describe("streamHealth: smoothing (EMA over time)", () => {
	it("follows a step with the time constant, whatever the call rate", () => {
		for (const stepMs of [100, 200, 1_000]) {
			const before = run(BITRATE, 60_000, { stepMs });
			// A step to 2× the bitrate: after one time constant, 1 - 1/e of the way.
			const after = run(2 * BITRATE, RATE_TAU_MS, { stepMs, from: { health: before.health, now: before.now } });
			const expected = BITRATE + BITRATE * (1 - Math.exp(-(RATE_TAU_MS + stepMs) / RATE_TAU_MS));
			expect(after.health.rate! / expected).toBeCloseTo(1, 2);
		}
	});

	it("is a time-weighted average: a long gap weighs more than a short one", () => {
		let h = run(BITRATE, 60_000).health;
		const now = 60_000;
		// One sample of 0 after 200 ms, then one of 0 after 5 s: the second pulls much harder.
		const short = streamHealth({ rate: 0, bitrate: BITRATE, playbackRate: 1, phase: "recovering", previous: h, now: now + 200 });
		h = run(BITRATE, 60_000).health;
		const long = streamHealth({ rate: 0, bitrate: BITRATE, playbackRate: 1, phase: "recovering", previous: h, now: now + 5_000 });
		expect(short.rate!).toBeGreaterThan(0.95 * BITRATE);
		expect(long.rate!).toBeLessThan(0.4 * BITRATE);
	});

	it("has no bias towards zero at the start", () => {
		const { health } = run(3 * BITRATE, WARMUP_MS);
		expect(health.rate! / (3 * BITRATE)).toBeCloseTo(1, 6);
	});

	it("smooths out bursts", () => {
		// 4× the bitrate one second, nothing the next: on average 2×, always green.
		const { seen } = run((t) => (Math.floor(t / 1_000) % 2 === 0 ? 4 * BITRATE : 0), 60_000);
		const late = seen.slice(Math.floor(20_000 / 200));
		for (const h of late) {
			expect(h.rate!).toBeGreaterThan(1.6 * BITRATE);
			expect(h.level).toBe(1);
		}
	});
});

describe("streamHealth: hysteresis", () => {
	it("holdRatio moves only out of the band, and only as far as its edge", () => {
		expect(holdRatio(null, 1)).toBe(1);
		expect(holdRatio(1, 1.04)).toBe(1);
		expect(holdRatio(1, 0.96)).toBe(1);
		expect(holdRatio(1, 1.2)).toBeCloseTo(1.2 / (1 + HYSTERESIS), 10);
		expect(holdRatio(1, 0.8)).toBeCloseTo(0.8 * (1 + HYSTERESIS), 10);
		expect(holdRatio(Number.NaN, 0.7)).toBe(0.7);
	});

	it("no flicker: a rate wavering around a threshold leaves the colour alone", () => {
		// Settle at exactly the yellow ratio, then waver ±8 % every 3 s.
		const settled = run(BITRATE, 60_000);
		const { seen } = run((t) => BITRATE * (Math.floor(t / 3_000) % 2 === 0 ? 1.08 : 0.92), 120_000, { from: { health: settled.health, now: settled.now } });
		const colors = new Set(seen.map((h) => h.color));
		const levels = seen.map((h) => h.level);
		expect(colors.size).toBe(1);
		expect(Math.max(...levels) - Math.min(...levels)).toBe(0);
	});

	it("no flicker at the red threshold either", () => {
		const settled = run(RED_RATIO * BITRATE, 60_000);
		const { seen } = run((t) => BITRATE * RED_RATIO * (Math.floor(t / 2_000) % 2 === 0 ? 1.1 : 0.9), 120_000, { from: { health: settled.health, now: settled.now } });
		expect(new Set(seen.map((h) => h.level)).size).toBe(1);
	});

	it("settleRatio: held while the smoothed ratio moves, settled once it is steady for SETTLE_MS", () => {
		let m = settleRatio({ held: null, anchor: null, anchorAt: 0 }, 1, 0);
		expect(m).toEqual({ held: 1, anchor: 1, anchorAt: 0 });
		// Within the band and steady: held until SETTLE_MS, then settled.
		m = settleRatio(m, 1.03, 100);
		expect(m.held).toBe(1);
		expect(m.anchor).toBe(1.03);
		m = settleRatio(m, 1.033, 100 + SETTLE_MS - 1);
		expect(m.held).toBe(1);
		m = settleRatio(m, 1.032, 100 + SETTLE_MS);
		expect(m.held).toBe(1.032);
		// Moving (more than STEADY from the anchor): the clock restarts.
		m = settleRatio(m, 1.045, 100 + SETTLE_MS + 100);
		expect(m).toEqual({ held: 1.032, anchor: 1.045, anchorAt: 100 + SETTLE_MS + 100 });
		// Out of the band: to its edge at once.
		m = settleRatio(m, 2, 100 + SETTLE_MS + 200);
		expect(m.held).toBeCloseTo(2 / (1 + HYSTERESIS), 10);
	});

	it("the text shows the smoothed ratio, the colour the held one", () => {
		const settled = run(BITRATE, 60_000);
		const h = streamHealth({ rate: 1.3 * BITRATE, bitrate: BITRATE, playbackRate: 1, phase: "recovering", previous: settled.health, now: settled.now });
		expect(h.ratio!).toBeGreaterThan(1.01);
		expect(h.held!).toBeCloseTo(1, 6);
		expect(h.level).toBeCloseTo(0.5, 6);
	});

	describe("a ramp ends on its true colour and text", () => {
		/** Flat at `from` × the bitrate for 30 s, a 20 s ramp to `to`, then flat for 30 s. */
		const ramp = (from: number, to: number) =>
			run((t) => BITRATE * (t < 30_000 ? from : t < 50_000 ? from + ((to - from) * (t - 30_000)) / 20_000 : to), 80_000).health;

		it("up to 1.0 (yellow)", () => {
			const h = ramp(0.5, 1);
			expect(h.ratio!).toBeCloseTo(1, 2);
			expect(h.held!).toBeCloseTo(1, 2);
			expect(Math.abs(h.level - 0.5)).toBeLessThanOrEqual(0.01);
			expect(h.hue!).toBeCloseTo(85, 0);
		});

		it("up to 1.5 (fully green)", () => {
			const h = ramp(0.5, 1.5);
			expect(h.ratio!).toBeCloseTo(1.5, 2);
			expect(h.level).toBeGreaterThanOrEqual(0.99);
			expect(h.level.toFixed(2)).toBe("1.00");
		});

		it("down to 0.8 (fully red)", () => {
			const h = ramp(2, 0.8);
			expect(h.ratio!).toBeCloseTo(0.8, 2);
			expect(h.level).toBeLessThanOrEqual(0.01);
			expect(h.level.toFixed(2)).toBe("0.00");
		});
	});

	it("a ratio oscillating ±4 % around 1.0 doesn't flicker the colour", () => {
		const settled = run(BITRATE, 60_000);
		for (const halfMs of [200, 500, 1_000, 2_000, 3_000, 5_000]) {
			const { seen } = run((t) => BITRATE * (Math.floor(t / halfMs) % 2 === 0 ? 1.04 : 0.96), 120_000, { from: { health: settled.health, now: settled.now } });
			const levels = seen.map((h) => h.level);
			// Slow swings keep the smoothed ratio moving: the colour doesn't change at all.
			if (halfMs >= 2_000) expect(new Set(seen.map((h) => h.color)).size, `half-period ${halfMs} ms`).toBe(1);
			// Fast ones barely move the average: at most a settle every few seconds, by a hair.
			expect(Math.max(...levels) - Math.min(...levels), `half-period ${halfMs} ms`).toBeLessThanOrEqual(0.02);
			// The text follows the smoothed ratio (within the ±4 %).
			for (const h of seen) expect(Math.abs(h.ratio! - 1)).toBeLessThanOrEqual(0.04 + 1e-9);
		}
	});

	it("a real change still goes through, the colour's ratio within the band of the smoothed one", () => {
		const slow = run(0.5 * BITRATE, 60_000);
		expect(slow.health.level).toBe(0);
		const fast = run(2 * BITRATE, 60_000, { from: { health: slow.health, now: slow.now } });
		expect(fast.health.level).toBe(1);
		const ratio = fast.health.rate! / fast.health.needed!;
		expect(fast.health.ratio!).toBeCloseTo(ratio, 10);
		expect(fast.health.held!).toBeGreaterThanOrEqual(ratio / (1 + HYSTERESIS) - 1e-9);
		expect(fast.health.held!).toBeLessThanOrEqual(ratio * (1 + HYSTERESIS) + 1e-9);
		// Back down: red again.
		const again = run(0.4 * BITRATE, 60_000, { from: { health: fast.health, now: fast.now } });
		expect(again.health.level).toBe(0);
	});
});
