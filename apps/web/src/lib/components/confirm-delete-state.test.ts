// ConfirmDelete's logic (U2-04): arming, the timeout, the guard against a
// double click or a held key, disabled, and one armed confirmation per page.

import { describe, expect, it } from "vitest";
import { CONFIRM_GUARD_MS, CONFIRM_MS, ConfirmGroup, ConfirmState, type ConfirmClock, type ConfirmPhase } from "./confirm-delete-state";

function fakeClock() {
	let t = 0;
	let next = 0;
	const timers = new Map<number, { at: number; fn: () => void }>();
	const clock: ConfirmClock = {
		now: () => t,
		setTimeout: (fn, ms) => {
			timers.set(++next, { at: t + ms, fn });
			return next;
		},
		clearTimeout: (id) => void timers.delete(id as number),
	};
	const advance = (ms: number) => {
		t += ms;
		for (const [id, timer] of [...timers]) {
			if (timer.at <= t) {
				timers.delete(id);
				timer.fn();
			}
		}
	};
	return { clock, advance };
}

function setup(group = new ConfirmGroup(), clock = fakeClock()) {
	const phases: ConfirmPhase[] = [];
	const state = new ConfirmState((p) => phases.push(p), { group, clock: clock.clock });
	return { state, phases, ...clock, group };
}

describe("ConfirmState", () => {
	it("arms, then goes back to idle after CONFIRM_MS", () => {
		const { state, advance, phases } = setup();
		expect(state.ask(false)).toBe(true);
		expect(state.phase).toBe("confirm");
		advance(CONFIRM_MS - 1);
		expect(state.phase).toBe("confirm");
		advance(1);
		expect(state.phase).toBe("idle");
		expect(phases).toEqual(["confirm", "idle"]);
	});

	it("ignores a confirm click too soon, a repeat, or while disabled", () => {
		const { state, advance } = setup();
		state.ask(false);
		expect(state.accepts(false, false)).toBe(false);
		advance(CONFIRM_GUARD_MS);
		expect(state.accepts(false, true)).toBe(false);
		expect(state.accepts(true, false)).toBe(false);
		expect(state.accepts(false, false)).toBe(true);
	});

	it("runs the deletion with working in between, and survives its error", async () => {
		const { state, advance, phases } = setup();
		state.ask(false);
		advance(CONFIRM_GUARD_MS);
		let release!: () => void;
		const running = state.confirm(() => new Promise<void>((ok) => (release = ok)));
		expect(state.phase).toBe("working");
		// The timeout no longer applies while working.
		advance(CONFIRM_MS);
		expect(state.phase).toBe("working");
		release();
		await running;
		expect(phases).toEqual(["confirm", "working", "idle"]);
		state.ask(false);
		advance(CONFIRM_GUARD_MS);
		await state.confirm(() => Promise.reject(new Error("nope")));
		expect(state.phase).toBe("idle");
	});

	it("doesn't arm while disabled; disarm drops an armed one", () => {
		const { state } = setup();
		expect(state.ask(true)).toBe(false);
		expect(state.phase).toBe("idle");
		state.ask(false);
		state.disarm();
		expect(state.phase).toBe("idle");
	});

	it("arms one at a time in a group", () => {
		const group = new ConfirmGroup();
		const clock = fakeClock();
		const a = setup(group, clock);
		const b = setup(group, clock);
		a.state.ask(false);
		b.state.ask(false);
		expect(a.state.phase).toBe("idle");
		expect(b.state.phase).toBe("confirm");
		expect(group.armed).toBe(b.state);
		b.state.destroy();
		expect(group.armed).toBeNull();
		// Another group is independent.
		const c = setup();
		c.state.ask(false);
		expect(c.state.phase).toBe("confirm");
	});
});
