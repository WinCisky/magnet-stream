import { describe, expect, it } from "vitest";
import {
	CAST_DEFAULTS,
	EVENT_TYPES,
	MAX_POSITION_MS,
	SESSION_EVENT_TYPES,
	STATE_NAMES,
	TABLE,
	TIMER_OF,
	canStartCast,
	castConfig,
	deviceLabel,
	deviceName,
	fromOtherCast,
	ignores,
	initialState,
	isRemote,
	step,
	validEvent,
	type CastCommand,
	type CastConfig,
	type CastEvent,
	type CastEventType,
	type CastInit,
	type CastState,
	type RemoteMediaState,
	type StateName,
	type TimerName,
} from "./machine.ts";

const NAME = "Living Room TV";
const TV = deviceLabel(NAME)!;
const DURATION = 600_000;
const KEY = "file-1";
const REST: readonly StateName[] = ["unavailable", "available"];
const PLAYBACK: readonly StateName[] = ["playing", "paused", "buffering", "ended"];

/** An event as tests write it: an adapter event without `cast` belongs to the current cast. */
type Loose<E> = E extends { cast: number } ? Omit<E, "cast"> & { cast?: number } : E;
type TestEvent = Loose<CastEvent>;

function withCast(s: CastState, e: TestEvent): CastEvent {
	const sessionEvent = (SESSION_EVENT_TYPES as readonly string[]).includes(e.type);
	return (sessionEvent && (e as { cast?: number }).cast === undefined ? { ...e, cast: s.ctx.castId } : e) as CastEvent;
}

/** `step`, with the current cast filled in. */
function act(s: CastState, e: TestEvent) {
	return step(s, withCast(s, e));
}

function run(state: CastState, ...events: TestEvent[]): { state: CastState; commands: CastCommand[] } {
	const commands: CastCommand[] = [];
	for (const event of events) {
		const next = act(state, event);
		state = next.state;
		commands.push(...next.commands);
	}
	return { state, commands };
}

/** The timeout of the timer `state` has armed. */
function fire(state: CastState): CastEvent {
	const timer = state.ctx.timer;
	if (!timer) throw new Error(`no timer armed in ${state.name}`);
	return { type: "timeout", timer: timer.name, id: timer.id };
}

function status(state: RemoteMediaState, at: number, extra: { ack?: number; rate?: number; cast?: number; duration?: number | null } = {}): TestEvent {
	return { type: "mediaStatus", state, at, duration: DURATION, ...extra };
}

const CAST: CastEvent = { type: "cast", at: 42_000, playing: true, rate: 1 };
const STARTED: TestEvent = { type: "sessionStarted", device: TV };
const GONE: TestEvent = { type: "receiverGone" };

/** A state reached from the initial one by real events (so every state tested is reachable). */
function reach(name: StateName, init: CastInit = {}): CastState {
	const base = initialState({ key: KEY, canCast: true, devices: name !== "unavailable", ...init });
	switch (name) {
		case "unavailable":
		case "available":
			return base;
		case "connecting":
			return run(base, CAST).state;
		case "loading":
			return run(base, CAST, STARTED).state;
		case "playing":
		case "buffering":
			return run(base, CAST, STARTED, status(name, 50_000)).state;
		case "paused": // paused on the receiver itself
			return run(base, CAST, STARTED, status("playing", 49_000), status("paused", 50_000)).state;
		case "ended":
			return run(base, CAST, STARTED, status("playing", 50_000), status("ended", DURATION)).state;
		case "reconnecting":
			return run(reach("playing", init), GONE).state;
		case "disconnecting":
			return run(reach("playing", init), { type: "stop" }).state;
		case "error":
			return run(reach("playing", init), { type: "loadFailed", reason: "error" }).state;
	}
}

function types(commands: readonly CastCommand[]): string[] {
	return commands.map((c) => c.type);
}

function plays(name: StateName): boolean {
	return name === "playing" || name === "buffering";
}

function deepFreeze<T>(value: T): T {
	if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
	}
	return value;
}

describe("initial state and configuration", () => {
	it("starts unavailable, with nothing to cast and no timer", () => {
		const s = initialState();
		expect(s.name).toBe("unavailable");
		expect(s.ctx).toMatchObject({ canCast: false, rejected: false, fileKey: null, castId: 0, timer: null });
		expect(s.ctx.config).toEqual(CAST_DEFAULTS);
		expect(initialState({ devices: true }).name).toBe("available");
	});

	it("clamps configured values, and a bad one falls back to the default", () => {
		const c = castConfig({ pickMs: Number.NaN, connectMs: -5, loadMs: 1e12, statusMs: 2_500.4, maxRejoins: 10 });
		expect(c.pickMs).toBe(CAST_DEFAULTS.pickMs);
		expect(c.connectMs).toBe(1);
		expect(c.loadMs).toBe(3_600_000);
		expect(c.statusMs).toBe(2_500);
		expect(c.maxRejoins).toBe(5);
		expect(castConfig({ maxRejoins: -1 }).maxRejoins).toBe(0);
	});

	it("has the defaults the docs give", () => {
		expect(CAST_DEFAULTS).toEqual({
			pickMs: 60_000,
			connectMs: 30_000,
			loadMs: 30_000,
			statusMs: 10_000,
			rejoinMs: 15_000,
			disconnectMs: 5_000,
			errorMs: 5_000,
			maxRejoins: 1,
		});
	});

	it("the transition table can't be changed", () => {
		expect(Object.isFrozen(TABLE)).toBe(true);
		for (const name of STATE_NAMES) expect(Object.isFrozen(TABLE[name]), name).toBe(true);
	});
});

describe("device labels", () => {
	it("hide the name from String, JSON and the state", () => {
		expect(String(TV)).toBe("[device]");
		expect(`${TV}`).toBe("[device]");
		expect(JSON.stringify({ device: TV })).toBe('{"device":"[device]"}');
		expect(deviceName(TV)).toBe(NAME);
		const s = run(reach("connecting"), { type: "sessionStarting", device: TV }).state;
		expect(deviceName(s.ctx.device)).toBe(NAME);
		expect(JSON.stringify(s)).not.toContain(NAME);
	});

	it("are cleaned: controls, invisible characters and bidi marks out, whitespace collapsed, 64 code points at most", () => {
		expect(deviceName(deviceLabel("  Den\u202e TV\u0007\n  2 "))).toBe("Den TV 2");
		expect(deviceName(deviceLabel("A\u200bB\u200dC\u2060D\u2064E\u061cF\ufeffG\u200eH"))).toBe("A B C D E F G H");
		const long = deviceName(deviceLabel("📺".repeat(100)));
		expect([...long!].length).toBe(64);
		expect(deviceLabel("")).toBeNull();
		expect(deviceLabel(" \u0000\ufeff ")).toBeNull();
		expect(deviceLabel(42)).toBeNull();
		// Soft hyphen, combining grapheme joiner, Hangul fillers, Mongolian vowel separator, annotation marks, tags.
		expect(deviceName(deviceLabel("A\u00adB\u034fC\u115fD\u1160E\u3164F\uffa0G\u180eH\ufff9I\ufffaJ\ufffbK\u{e0001}L\u{e0041}M\u{e007f}N"))).toBe("A B C D E F G H I J K L M N");
		expect(deviceLabel("\u3164\u115f\u{e0020}")).toBeNull();
		expect(deviceName(null)).toBeNull();
	});

	it("can't be forged: an object that only looks like one is dropped", () => {
		const forged = { kind: "device" } as never;
		const s = run(reach("connecting"), { type: "sessionStarted", device: forged }).state;
		expect(s.name).toBe("loading");
		expect(s.ctx.device).toBeNull();
	});
});

describe("starting a cast", () => {
	it("pauses the page, asks for a session of a new cast and arms the pick timer", () => {
		const r = step(reach("available"), CAST);
		expect(r.state.name).toBe("connecting");
		expect(r.commands).toEqual([
			{ type: "pauseLocal" },
			{ type: "connect", cast: 1 },
			{ type: "startTimer", timer: "connect", ms: CAST_DEFAULTS.pickMs, id: 1 },
		]);
		expect(r.state.ctx).toMatchObject({ castId: 1, position: 42_000, playing: true, rate: 1, rejoins: 0 });
		expect(isRemote(r.state)).toBe(true);
	});

	it("never leaves available for a format that can't be cast", () => {
		const s = initialState({ devices: true, key: KEY, canCast: false });
		expect(canStartCast(s)).toBe(false);
		const r = step(s, CAST);
		expect(r.state).toBe(s);
		expect(r.commands).toEqual([]);
		// Nor without a device.
		const u = initialState({ key: KEY, canCast: true });
		expect(step(u, CAST).state).toBe(u);
	});

	it("a file the receiver refused can't be cast again, until another file is opened", () => {
		const failed = run(reach("loading"), { type: "loadFailed", reason: "unsupported" });
		expect(failed.commands).toContainEqual({ type: "showError", code: "unsupported" });
		const back = run(failed.state, fire(failed.state)).state;
		expect(back.name).toBe("available");
		expect(back.ctx).toMatchObject({ canCast: true, rejected: true });
		expect(canStartCast(back)).toBe(false);
		expect(step(back, CAST).state).toBe(back);
		// The same file again (say, the player made anew): still refused.
		const same = run(back, { type: "format", key: KEY, canCast: true }).state;
		expect(canStartCast(same)).toBe(false);
		expect(step(same, CAST).state).toBe(same);
		// Another file: the refusal is gone.
		const next = run(same, { type: "format", key: "file-2", canCast: true }).state;
		expect(canStartCast(next)).toBe(true);
		expect(step(next, CAST).state.name).toBe("connecting");
	});

	it("closing the picker gives playback back with no error", () => {
		const r = act(reach("connecting"), { type: "sessionFailed", reason: "cancelled" });
		expect(r.state.name).toBe("available");
		expect(r.commands).toEqual([
			{ type: "cancelTimer", timer: "connect" },
			{ type: "resumeLocal", at: 42_000, play: true, file: "current" },
		]);
	});

	it("a picked device re-arms the connect timer with connectMs, and the session loads where the cast started", () => {
		const config = { pickMs: 100, connectMs: 200 };
		const s = reach("connecting", { config });
		expect(s.ctx.timer).toEqual({ name: "connect", id: 1 });
		const r1 = act(s, { type: "sessionStarting", device: TV });
		expect(r1.state.name).toBe("connecting");
		expect(r1.commands).toEqual([{ type: "startTimer", timer: "connect", ms: 200, id: 2 }]);
		const r2 = act(r1.state, { type: "sessionStarted", device: null });
		expect(r2.state.name).toBe("loading");
		expect(r2.state.ctx.device).toBe(TV); // kept from the pick
		expect(r2.commands).toEqual([
			{ type: "cancelTimer", timer: "connect" },
			{ type: "load", at: 42_000, play: true, rate: 1, audio: null, seq: 1 },
			{ type: "startTimer", timer: "load", ms: CAST_DEFAULTS.loadMs, id: 3 },
		]);
	});

	it("what the viewer does while connecting goes into the load", () => {
		const r = run(reach("connecting"), { type: "pause" }, { type: "seek", at: 90_000 }, { type: "rate", rate: 1.5 }, STARTED);
		expect(r.commands).toContainEqual({ type: "load", at: 90_000, play: false, rate: 1.5, audio: null, seq: 1 });
		// Nothing was sent before the session existed.
		expect(types(r.commands).filter((t) => ["play", "pause", "seek", "setRate"].includes(t))).toEqual([]);
	});

	it("a session of this cast that starts after the request was given up is ended", () => {
		const timedOut = run(reach("connecting"), fire(reach("connecting"))).state;
		expect(timedOut.name).toBe("error");
		expect(act(timedOut, STARTED).commands).toEqual([{ type: "disconnect" }]);
		const back = run(timedOut, fire(timedOut)).state;
		expect(back.name).toBe("available");
		const r = act(back, STARTED);
		expect(r.state.name).toBe("available");
		expect(r.commands).toEqual([{ type: "disconnect" }]);
	});
});

describe("timeouts", () => {
	const config: CastConfig = {
		pickMs: 11,
		connectMs: 12,
		loadMs: 13,
		statusMs: 14,
		rejoinMs: 15,
		disconnectMs: 16,
		errorMs: 17,
		maxRejoins: 1,
	};
	const msOf: Record<TimerName, number> = { connect: 11, load: 13, status: 14, rejoin: 15, disconnect: 16, error: 17 };
	const after: Record<StateName, StateName | null> = {
		unavailable: null,
		available: null,
		connecting: "error",
		loading: "error",
		playing: "reconnecting",
		paused: "reconnecting",
		buffering: "reconnecting",
		ended: "reconnecting",
		reconnecting: "error",
		disconnecting: "available",
		error: "available",
	};

	for (const name of STATE_NAMES) {
		it(`${name}: ${after[name] ? `its timer leads to ${after[name]}` : "no timer"}`, () => {
			const s = reach(name, { config });
			const timer = TIMER_OF[name];
			expect(s.ctx.timer?.name ?? null).toBe(timer);
			if (!timer) {
				expect(REST).toContain(name);
				return;
			}
			const r = step(s, fire(s));
			expect(r.state.name).toBe(after[name]);
			// The fired timer is not cancelled again; the next state's timer is armed with its configured time.
			expect(r.commands).not.toContainEqual({ type: "cancelTimer", timer });
			const next = TIMER_OF[r.state.name];
			const starts = r.commands.filter((c) => c.type === "startTimer");
			expect(starts).toEqual(next ? [{ type: "startTimer", timer: next, ms: msOf[next], id: r.state.ctx.timer!.id }] : []);
		});
	}

	it("every state but unavailable and available has a timer", () => {
		for (const name of STATE_NAMES) expect(TIMER_OF[name] === null).toBe(REST.includes(name));
	});

	it("each playback status re-arms the watchdog; the old timer's timeout is then ignored", () => {
		const s = reach("playing");
		const old = fire(s);
		const r = act(s, status("playing", 51_000));
		expect(r.commands).toEqual([{ type: "startTimer", timer: "status", ms: CAST_DEFAULTS.statusMs, id: s.ctx.timer!.id + 1 }]);
		const stale = step(r.state, old);
		expect(stale.state).toBe(r.state);
		expect(stale.commands).toEqual([]);
		expect(step(r.state, fire(r.state)).state.name).toBe("reconnecting");
	});

	it("a timeout with another timer's name, or after leaving the state, is ignored", () => {
		const s = reach("loading");
		const t = s.ctx.timer!;
		expect(step(s, { type: "timeout", timer: "status", id: t.id }).state).toBe(s);
		expect(step(s, { type: "timeout", timer: "load", id: t.id + 1 }).state).toBe(s);
		const playing = run(s, status("playing", 0)).state;
		expect(step(playing, { type: "timeout", timer: "load", id: t.id }).state).toBe(playing);
	});

	it("the connect timeout ends the request and plays on where the cast started", () => {
		const s = reach("connecting");
		const r = step(s, fire(s));
		expect(r.state.name).toBe("error");
		expect(r.commands).toEqual([
			{ type: "disconnect" },
			{ type: "resumeLocal", at: 42_000, play: true, file: "current" },
			{ type: "showError", code: "connect_timeout" },
			{ type: "startTimer", timer: "error", ms: CAST_DEFAULTS.errorMs, id: 2 },
		]);
	});
});

describe("statuses from before the load", () => {
	it("while loading, a status older than the load changes nothing", () => {
		const s = reach("loading"); // load seq 1
		const r = act(s, status("playing", 300_000, { ack: 0 }));
		expect(r.state).toBe(s);
		expect(r.commands).toEqual([]);
		const loaded = act(s, status("playing", 42_500, { ack: 1 }));
		expect(loaded.state.name).toBe("playing");
		expect(loaded.state.ctx.position).toBe(42_500);
	});

	it("after a reload on a rejoin, the old media's statuses don't count as loaded", () => {
		const reloading = run(reach("reconnecting"), STARTED).state; // load seq 2
		expect(reloading.ctx.loadSeq).toBe(2);
		const r = act(reloading, status("playing", 300_000, { ack: 1 }));
		expect(r.state).toBe(reloading);
		const stuck = step(reloading, fire(reloading));
		expect(stuck.commands).toContainEqual({ type: "showError", code: "load_timeout" });
		expect(stuck.commands).toContainEqual({ type: "resumeLocal", at: 50_000, play: true, file: "current" });
	});

	it("while reconnecting, a status older than the last load means the media isn't back yet: wait as for a load", () => {
		const r = act(reach("reconnecting"), status("playing", 300_000, { ack: 0 }));
		expect(r.state.name).toBe("loading");
		expect(r.state.ctx.position).toBe(50_000);
		expect(types(r.commands)).toEqual(["cancelTimer", "startTimer"]);
	});
});

describe("the receiver's `loading` status", () => {
	it("while loading, changes nothing: the position stays where the cast started and the load timer runs on", () => {
		const s = reach("loading");
		const r = act(s, status("loading", 0, { ack: 1 }));
		expect(r.state.name).toBe("loading");
		expect(r.commands).toEqual([]);
		expect(r.state.ctx.position).toBe(42_000);
		expect(r.state.ctx.timer).toEqual(s.ctx.timer);
	});

	it("a receiver stuck loading ends in load_timeout, at the cast's position", () => {
		const s = reach("loading");
		const stuck = run(s, status("loading", 0, { ack: 1 }), status("loading", 0, { ack: 1 }), status("loading", 0)).state;
		const r = step(stuck, fire(s));
		expect(r.state.name).toBe("error");
		expect(r.commands).toContainEqual({ type: "showError", code: "load_timeout" });
		expect(r.commands).toContainEqual({ type: "resumeLocal", at: 42_000, play: true, file: "current" });
	});

	it("while playing, moves no position and doesn't feed the watchdog", () => {
		const s = reach("playing");
		const r = act(s, status("loading", 0, { ack: 5 }));
		expect(r.state.name).toBe("buffering"); // waiting, as asked to play
		expect(r.commands).toEqual([]);
		expect(r.state.ctx.position).toBe(50_000);
		expect(r.state.ctx.timer).toEqual(s.ctx.timer);
		expect(step(r.state, fire(s)).state.name).toBe("reconnecting");
		expect(act(reach("paused"), status("loading", 0)).state.name).toBe("paused");
	});

	it("while reconnecting, means the media is coming back: wait for it as for a load", () => {
		const s = run(reach("reconnecting"), { type: "seek", at: 200_000 }).state;
		const r = act(s, status("loading", 0));
		expect(r.state.name).toBe("loading");
		expect(r.commands).toEqual([
			{ type: "cancelTimer", timer: "rejoin" },
			{ type: "startTimer", timer: "load", ms: CAST_DEFAULTS.loadMs, id: r.state.ctx.timer!.id },
		]);
		expect(run(r.state, status("playing", 50_000)).commands).toContainEqual({ type: "seek", at: 200_000, seq: 2 });
	});
});

describe("adapter events of another cast are dropped", () => {
	it("(A) a late sessionEnded of the previous cast doesn't fail the next one", () => {
		const prev = run(reach("playing"), { type: "stop" });
		const back = run(prev.state, fire(prev.state)).state; // the session never confirmed its end
		const next = run(back, CAST).state;
		expect(next.ctx.castId).toBe(2);
		const late = { type: "sessionEnded", cast: 1 } as const;
		expect(fromOtherCast(next, late)).toBe(true);
		const r = step(next, late);
		expect(r.state).toBe(next);
		expect(r.commands).toEqual([]);
		// This cast's own end still counts.
		expect(act(next, { type: "sessionEnded" }).state.name).toBe("error");
	});

	it("(B) the given-up picker of the previous cast neither starts nor cancels the next one", () => {
		const first = reach("connecting");
		const timedOut = run(first, fire(first)).state;
		const next = run(timedOut, fire(timedOut), CAST).state;
		expect(next.name).toBe("connecting");
		for (const late of [
			{ type: "sessionStarting", cast: 1, device: TV },
			{ type: "sessionStarted", cast: 1, device: TV },
			{ type: "sessionFailed", cast: 1, reason: "cancelled" },
			{ type: "receiverGone", cast: 1 },
		] as CastEvent[]) {
			const r = step(next, late);
			expect(r.state, late.type).toBe(next);
			expect(r.commands, late.type).toEqual([]);
		}
		expect(act(next, STARTED).state.name).toBe("loading");
	});

	it("(C) statuses and losses of the previous cast don't act on the next one's load or playback", () => {
		const done = run(reach("playing"), { type: "stop" }, { type: "sessionEnded" }).state;
		const loading = run(done, CAST, STARTED).state;
		expect(loading.name).toBe("loading");
		for (const late of [
			{ type: "mediaStatus", cast: 1, state: "playing", at: 300_000 },
			{ type: "receiverGone", cast: 1 },
			{ type: "loadFailed", cast: 1, reason: "unsupported" },
		] as CastEvent[]) {
			expect(step(loading, late).state, late.type).toBe(loading);
		}
		const playing = run(loading, status("playing", 43_000)).state;
		expect(playing.name).toBe("playing");
		expect(playing.ctx.position).toBe(43_000);
		expect(step(playing, { type: "receiverGone", cast: 1 }).state).toBe(playing);
		expect(step(playing, { type: "receiverGone", cast: 3 }).state).toBe(playing); // nor a cast to come
	});

	it("an adapter event without a valid cast number is malformed", () => {
		const s = reach("loading");
		for (const cast of [undefined, -1, 1.5, "1", null]) {
			expect(step(s, { type: "receiverGone", cast } as never).state).toBe(s);
		}
	});

	it("devices, UI events and timeouts have no cast number", () => {
		const s = reach("playing");
		expect(fromOtherCast(s, { type: "devices", available: false })).toBe(false);
		expect(fromOtherCast(s, { type: "stop" })).toBe(false);
		expect(fromOtherCast(s, fire(s))).toBe(false);
	});
});

describe("rejoin once, then fall back", () => {
	it("a lost session rejoins once (reloading at the position), and the second loss ends the cast", () => {
		const s = reach("playing");
		const r1 = act(s, GONE);
		expect(r1.state.name).toBe("reconnecting");
		expect(r1.state.ctx.rejoins).toBe(1);
		expect(r1.commands).toEqual([
			{ type: "cancelTimer", timer: "status" },
			{ type: "rejoin", cast: 1 },
			{ type: "startTimer", timer: "rejoin", ms: CAST_DEFAULTS.rejoinMs, id: r1.state.ctx.timer!.id },
		]);
		expect(isRemote(r1.state)).toBe(true);

		const r2 = act(r1.state, STARTED);
		expect(r2.state.name).toBe("loading");
		expect(r2.commands).toContainEqual({ type: "load", at: 50_000, play: true, rate: 1, audio: null, seq: 2 });

		const r3 = run(r2.state, status("playing", 61_000));
		expect(r3.state.name).toBe("playing");

		const r4 = act(r3.state, GONE);
		expect(r4.state.name).toBe("error");
		expect(r4.commands).toEqual([
			{ type: "cancelTimer", timer: "status" },
			{ type: "disconnect" },
			{ type: "resumeLocal", at: 61_000, play: true, file: "current" },
			{ type: "showError", code: "receiver_lost" },
			{ type: "startTimer", timer: "error", ms: CAST_DEFAULTS.errorMs, id: r4.state.ctx.timer!.id },
		]);
		expect(run(r4.state, fire(r4.state)).state.name).toBe("available");
	});

	it("silence from the receiver counts as a loss: watchdog, rejoin, then the rejoin timeout", () => {
		let s = reach("paused");
		s = run(s, status("paused", 70_000)).state;
		s = run(s, fire(s)).state;
		expect(s.name).toBe("reconnecting");
		const r = step(s, fire(s));
		expect(r.state.name).toBe("error");
		expect(r.commands).toContainEqual({ type: "resumeLocal", at: 70_000, play: false, file: "current" });
		expect(r.commands).toContainEqual({ type: "showError", code: "receiver_lost" });
	});

	it("a rate not applied before the session was lost is sent again when the media is back", () => {
		const s = run(reach("playing"), { type: "rate", rate: 2 }, GONE).state; // setRate seq 2, never acknowledged
		const r = act(s, status("playing", 52_000, { ack: 1, rate: 1 }));
		expect(r.state.name).toBe("playing");
		expect(r.commands).toContainEqual({ type: "setRate", rate: 2, seq: 3 });
		expect(r.state.ctx.rate).toBe(2);
		// Applied before the loss: nothing to send, the receiver's rate in force is taken.
		const applied = act(s, status("playing", 52_000, { ack: 2, rate: 1.75 }));
		expect(types(applied.commands)).toEqual(["cancelTimer", "startTimer"]);
		expect(applied.state.ctx.rate).toBe(1.75);
	});

	it("a rejoin that finds the media intact goes on without a reload", () => {
		const s = reach("reconnecting");
		const r = act(s, status("playing", 52_000));
		expect(r.state.name).toBe("playing");
		expect(types(r.commands)).toEqual(["cancelTimer", "startTimer"]);
		expect(r.state.ctx.position).toBe(52_000);
	});

	it("a failed rejoin, or the session ending meanwhile, falls back", () => {
		for (const event of [{ type: "sessionFailed", reason: "error" }, { type: "sessionEnded" }, GONE] as TestEvent[]) {
			const r = act(reach("reconnecting"), event);
			expect(r.state.name).toBe("error");
			expect(r.commands).toContainEqual({ type: "resumeLocal", at: 50_000, play: true, file: "current" });
			expect(r.commands).toContainEqual({ type: "showError", code: "receiver_lost" });
		}
	});

	it("maxRejoins bounds the attempts per cast, and a new cast starts again from none", () => {
		const none = run(reach("playing", { config: { maxRejoins: 0 } }), GONE).state;
		expect(none.name).toBe("error");

		let s = reach("playing", { config: { maxRejoins: 2 } });
		for (let i = 1; i <= 2; i++) {
			s = run(s, GONE).state;
			expect(s.name).toBe("reconnecting");
			expect(s.ctx.rejoins).toBe(i);
			s = run(s, STARTED, status("playing", 50_000)).state;
		}
		expect(run(s, GONE).state.name).toBe("error");

		let again = run(reach("reconnecting"), fire(reach("reconnecting"))).state;
		again = run(again, fire(again), CAST, STARTED, status("playing", 0), GONE).state;
		expect(again.name).toBe("reconnecting");
		expect(again.ctx.castId).toBe(2);
	});
});

describe("the position carried to the page", () => {
	it("is the last remote position from the media statuses", () => {
		const r = run(reach("loading"), status("playing", 10_000), status("playing", 20_000), { type: "loadFailed", reason: "error" });
		expect(r.state.name).toBe("error");
		expect(r.commands.filter((c) => c.type === "resumeLocal")).toEqual([{ type: "resumeLocal", at: 20_000, play: true, file: "current" }]);
		expect(r.commands).toContainEqual({ type: "showError", code: "load_failed" });
	});

	it("keeps the remote's play state: paused stays paused, ended resumes paused at the end", () => {
		expect(run(reach("paused"), { type: "sessionEnded" }).commands).toContainEqual({ type: "resumeLocal", at: 50_000, play: false, file: "current" });
		expect(run(reach("ended"), { type: "stop" }).commands).toContainEqual({ type: "resumeLocal", at: DURATION, play: false, file: "current" });
		expect(run(reach("buffering"), GONE, GONE).commands).toContainEqual({ type: "resumeLocal", at: 50_000, play: true, file: "current" });
	});

	it("with no status yet, is where the cast started (connect failure, load timeout, lost while loading)", () => {
		const failures: TestEvent[][] = [
			[{ type: "sessionFailed", reason: "error" }],
			[GONE],
			[{ type: "sessionEnded" }],
			[STARTED, { type: "loadFailed", reason: "error" }],
			[STARTED, GONE, GONE],
			[STARTED, { type: "sessionEnded" }],
		];
		for (const events of failures) {
			const r = run(reach("connecting"), ...events);
			expect(r.state.name).toBe("error");
			expect(r.commands.filter((c) => c.type === "resumeLocal")).toEqual([{ type: "resumeLocal", at: 42_000, play: true, file: "current" }]);
		}
		const loading = reach("loading");
		const timedOut = step(loading, fire(loading));
		expect(timedOut.commands).toContainEqual({ type: "resumeLocal", at: 42_000, play: true, file: "current" });
		expect(timedOut.commands).toContainEqual({ type: "showError", code: "load_timeout" });
	});

	it("follows a seek the receiver hasn't applied yet (its status is older than the seek)", () => {
		let s = reach("playing");
		const sent = act(s, { type: "seek", at: 300_000 });
		expect(sent.commands).toEqual([{ type: "seek", at: 300_000, seq: 2 }]);
		s = sent.state;
		s = run(s, status("playing", 51_000, { ack: 1 })).state; // in flight before the seek
		expect(s.ctx.position).toBe(300_000);
		const lostNow = run(s, GONE, GONE);
		expect(lostNow.commands).toContainEqual({ type: "resumeLocal", at: 300_000, play: true, file: "current" });
		// Once the receiver reports the seek applied, its positions count again.
		s = run(s, status("playing", 301_000, { ack: 2 })).state;
		expect(s.ctx.position).toBe(301_000);
	});

	it("takes every status when the receiver sends no ack", () => {
		const s = run(reach("playing"), { type: "seek", at: 300_000 }, status("playing", 51_000)).state;
		expect(s.ctx.position).toBe(51_000);
	});

	it("is kept within the file: a status past the duration, a seek past it, a status with no duration", () => {
		expect(run(reach("playing"), status("playing", DURATION + 5_000)).state.ctx.position).toBe(DURATION);
		expect(run(reach("playing"), { type: "seek", at: 10 * DURATION }).commands).toEqual([{ type: "seek", at: DURATION, seq: 2 }]);
		const fresh = run(reach("loading"), status("playing", 1e15, { duration: null })).state;
		expect(fresh.ctx.position).toBe(MAX_POSITION_MS);
		expect(validEvent({ type: "mediaStatus", cast: 1, state: "playing", at: 1e15 })).toMatchObject({ at: MAX_POSITION_MS, duration: null });
	});

	it("stop gives playback back at once; the session ends meanwhile", () => {
		const r = act(reach("playing"), { type: "stop" });
		expect(r.state.name).toBe("disconnecting");
		expect(r.commands).toEqual([
			{ type: "cancelTimer", timer: "status" },
			{ type: "disconnect" },
			{ type: "resumeLocal", at: 50_000, play: true, file: "current" },
			{ type: "startTimer", timer: "disconnect", ms: CAST_DEFAULTS.disconnectMs, id: r.state.ctx.timer!.id },
		]);
		expect(isRemote(r.state)).toBe(false);
		const ended = act(r.state, { type: "sessionEnded" });
		expect(ended.state.name).toBe("available");
		expect(ended.commands).toEqual([{ type: "cancelTimer", timer: "disconnect" }]);
		expect(ended.state.ctx.device).toBeNull();
		const timedOut = step(r.state, fire(r.state));
		expect(timedOut.state.name).toBe("available");
		expect(timedOut.commands).toEqual([]);
	});

	it("Cancel while connecting gives playback back where it was", () => {
		const r = act(reach("connecting"), { type: "stop" });
		expect(r.state.name).toBe("disconnecting");
		expect(r.commands).toContainEqual({ type: "resumeLocal", at: 42_000, play: true, file: "current" });
		expect(act(r.state, { type: "sessionFailed", reason: "cancelled" }).state.name).toBe("available");
	});

	it("ends in unavailable when the devices went away meanwhile", () => {
		const s = run(reach("playing"), { type: "devices", available: false }, { type: "stop" }, { type: "sessionEnded" }).state;
		expect(s.name).toBe("unavailable");
	});
});

describe("the file", () => {
	it("while casting, the same file is only recorded; another file ends the cast, its position marked as the old file's", () => {
		const s = reach("playing");
		const same = act(s, { type: "format", key: KEY, canCast: false });
		expect(same.state.name).toBe("playing");
		expect(same.commands).toEqual([]);
		expect(same.state.ctx.canCast).toBe(false);
		for (const name of ["connecting", "loading", "playing", "reconnecting"] as StateName[]) {
			const r = act(reach(name), { type: "format", key: "file-2", canCast: true });
			expect(r.state.name, name).toBe("disconnecting");
			expect(r.commands, name).toContainEqual({ type: "disconnect" });
			expect(r.commands, name).toContainEqual({ type: "resumeLocal", at: reach(name).ctx.position, play: true, file: "previous" });
			expect(r.state.ctx.fileKey, name).toBe("file-2");
		}
	});

	it("an over-long or missing key is malformed", () => {
		expect(initialState({ key: "k".repeat(257) }).ctx.fileKey).toBeNull();
		expect(initialState({ key: "k".repeat(256) }).ctx.fileKey).toBe("k".repeat(256));
		const s = reach("available");
		expect(step(s, { type: "format", key: "k".repeat(257), canCast: false }).state).toBe(s);
		expect(step(s, { type: "format", canCast: false } as never).state).toBe(s);
	});
});

describe("what was asked while loading is sent with the first status", () => {
	it("pause, seek and rate", () => {
		const s = run(reach("loading"), { type: "pause" }, { type: "seek", at: 120_000 }, { type: "rate", rate: 2 }).state;
		const r = act(s, status("playing", 42_000));
		expect(r.state.name).toBe("paused"); // what was asked; the receiver's report follows
		expect(r.commands).toEqual([
			{ type: "cancelTimer", timer: "load" },
			{ type: "seek", at: 120_000, seq: 2 },
			{ type: "pause", seq: 3 },
			{ type: "setRate", rate: 2, seq: 4 },
			{ type: "startTimer", timer: "status", ms: CAST_DEFAULTS.statusMs, id: r.state.ctx.timer!.id },
		]);
		expect(r.state.ctx).toMatchObject({ position: 120_000, playing: false, rate: 2, pendingSeek: false });
	});

	it("a receiver that loads paused while play was asked is told to play", () => {
		const r = act(reach("loading"), status("paused", 42_000));
		expect(r.state.name).toBe("playing");
		expect(r.commands).toContainEqual({ type: "play", seq: 2 });
		expect(r.state.ctx.playing).toBe(true);
	});

	it("nothing extra when the receiver already does what was asked", () => {
		const r = act(reach("loading"), status("playing", 42_000));
		expect(types(r.commands)).toEqual(["cancelTimer", "startTimer"]);
	});

	it("a seek asked while reconnecting is sent once the media is back", () => {
		const s = run(reach("reconnecting"), { type: "seek", at: 200_000 }).state;
		expect(run(s, status("playing", 50_000)).commands).toContainEqual({ type: "seek", at: 200_000, seq: 2 });
		expect(run(s, STARTED).commands).toContainEqual({ type: "load", at: 200_000, play: true, rate: 1, audio: null, seq: 2 });
	});
});

describe("controls while the media plays on the receiver", () => {
	it("are sent, numbered; the state shows what was asked, and a status older than it doesn't undo it", () => {
		const s = reach("playing");
		const r = act(s, { type: "pause" });
		expect(r.commands).toEqual([{ type: "pause", seq: 2 }]);
		expect(r.state.name).toBe("paused");
		expect(r.state.ctx.playing).toBe(false);
		const stale = act(r.state, status("playing", 51_000, { ack: 1 }));
		expect(stale.state.name).toBe("paused");
		expect(stale.state.ctx.playing).toBe(false);
		expect(stale.state.ctx.position).toBe(51_000); // no seek pending: the position counts
		const applied = act(stale.state, status("paused", 51_200, { ack: 2 }));
		expect(applied.state.name).toBe("paused");

		const play = act(applied.state, { type: "play" });
		expect(play.state.name).toBe("playing");
		expect(act(play.state, status("paused", 51_200, { ack: 2 })).state.name).toBe("playing");
		expect(act(play.state, status("buffering", 51_200, { ack: 3 })).state.name).toBe("buffering");
	});

	it("a seek from ended leaves ended at once, and an older ended status doesn't bring it back", () => {
		const s = reach("ended"); // seq 1, paused at the end
		const r = act(s, { type: "seek", at: 100_000 });
		expect(r.state.name).toBe("paused");
		expect(r.commands).toEqual([{ type: "seek", at: 100_000, seq: 2 }]);
		const stale = act(r.state, status("ended", DURATION, { ack: 1 }));
		expect(stale.state.name).toBe("paused");
		expect(stale.state.ctx.position).toBe(100_000);
		expect(act(stale.state, status("paused", 100_000, { ack: 2 })).state.name).toBe("paused");
		// Asked to play first: waiting for data at the new place.
		const playing = run(s, { type: "play" }, { type: "seek", at: 100_000 }).state;
		expect(playing.name).toBe("playing");
		const fromEnd = run(s, { type: "seek", at: 1_000 }, { type: "play" }).state;
		expect(fromEnd.name).toBe("playing");
		// A rejoin that finds the media at the end sends the seek asked meanwhile, and leaves ended.
		const back = run(reach("ended"), GONE, { type: "seek", at: 100_000 }, { type: "play" });
		const after = act(back.state, status("ended", DURATION));
		expect(after.state.name).toBe("buffering");
		expect(after.commands).toContainEqual({ type: "seek", at: 100_000, seq: 2 });
		expect(after.commands).toContainEqual({ type: "play", seq: 3 });
		const paused = act(run(reach("ended"), GONE, { type: "seek", at: 100_000 }).state, status("ended", DURATION));
		expect(paused.state.name).toBe("paused");
	});

	it("a pause on the receiver itself is followed", () => {
		const s = run(reach("playing"), status("paused", 55_000, { ack: 1 })).state;
		expect(s.name).toBe("paused");
		expect(s.ctx.playing).toBe(false);
	});

	it("rate and play from ended are sent", () => {
		const r = run(reach("ended"), { type: "rate", rate: 1.25 }, { type: "play" });
		expect(r.commands).toEqual([
			{ type: "setRate", rate: 1.25, seq: 2 },
			{ type: "play", seq: 3 },
		]);
		expect(r.state.name).toBe("playing");
		expect(r.state.ctx.playing).toBe(true);
	});

	it("the rate in force follows the receiver's report, once it has applied what was asked", () => {
		let s = run(reach("playing"), status("playing", 50_000, { rate: 2 })).state;
		expect(s.ctx.rate).toBe(2);
		s = run(s, { type: "rate", rate: 3 }).state; // seq 2
		s = run(s, status("playing", 50_500, { ack: 1, rate: 2 })).state;
		expect(s.ctx.rate).toBe(3);
		s = run(s, status("playing", 51_000, { ack: 2, rate: 2.5 })).state; // the receiver clamped it
		expect(s.ctx.rate).toBe(2.5);
		// At load: the receiver's rate is taken, unless another was asked meanwhile.
		expect(run(reach("loading"), status("playing", 42_000, { rate: 1.5 })).state.ctx.rate).toBe(1.5);
		const asked = run(reach("loading"), { type: "rate", rate: 2 }, status("playing", 42_000, { rate: 1 }));
		expect(asked.state.ctx.rate).toBe(2);
		expect(asked.commands).toContainEqual({ type: "setRate", rate: 2, seq: 2 });
	});
});

describe("the transition table is exhaustive", () => {
	// One column per event (some types in several variants; `x:` = the same
	// adapter event from another cast). In each cell: `.` ignored (same state
	// object, no command), `~` handled and staying, or the next state:
	// U unavailable, A available, C connecting, L loading, P playing,
	// Z paused, B buffering, E ended, R reconnecting, D disconnecting, X error.
	const other = (s: CastState) => s.ctx.castId + 1;
	const COLUMNS: { key: string; type: CastEventType; make: (s: CastState) => CastEvent }[] = [
		{ key: "cast", type: "cast", make: () => CAST },
		{ key: "stop", type: "stop", make: () => ({ type: "stop" }) },
		{ key: "play", type: "play", make: () => ({ type: "play" }) },
		{ key: "pause", type: "pause", make: () => ({ type: "pause" }) },
		{ key: "seek", type: "seek", make: () => ({ type: "seek", at: 5_000 }) },
		{ key: "rate", type: "rate", make: () => ({ type: "rate", rate: 1.5 }) },
		{ key: "audio", type: "audio", make: () => ({ type: "audio", audio: { index: 1, lang: "eng", codec: "aac" } }) },
		{ key: "format", type: "format", make: () => ({ type: "format", key: KEY, canCast: false }) },
		{ key: "format:new", type: "format", make: () => ({ type: "format", key: "file-2", canCast: true }) },
		{ key: "dev+", type: "devices", make: () => ({ type: "devices", available: true }) },
		{ key: "dev-", type: "devices", make: () => ({ type: "devices", available: false }) },
		{ key: "starting", type: "sessionStarting", make: (s) => ({ type: "sessionStarting", cast: s.ctx.castId, device: TV }) },
		{ key: "started", type: "sessionStarted", make: (s) => ({ type: "sessionStarted", cast: s.ctx.castId, device: TV }) },
		{ key: "fail:cancel", type: "sessionFailed", make: (s) => ({ type: "sessionFailed", cast: s.ctx.castId, reason: "cancelled" }) },
		{ key: "fail:error", type: "sessionFailed", make: (s) => ({ type: "sessionFailed", cast: s.ctx.castId, reason: "error" }) },
		{ key: "ended", type: "sessionEnded", make: (s) => ({ type: "sessionEnded", cast: s.ctx.castId }) },
		{ key: "st:loading", type: "mediaStatus", make: (s) => withCast(s, status("loading", 0)) },
		{ key: "st:playing", type: "mediaStatus", make: (s) => withCast(s, status("playing", 7_000)) },
		{ key: "st:paused", type: "mediaStatus", make: (s) => withCast(s, status("paused", 7_000)) },
		{ key: "st:buffering", type: "mediaStatus", make: (s) => withCast(s, status("buffering", 7_000)) },
		{ key: "st:ended", type: "mediaStatus", make: (s) => withCast(s, status("ended", DURATION)) },
		{ key: "st:old", type: "mediaStatus", make: (s) => withCast(s, status("playing", 7_000, { ack: 0 })) },
		{ key: "loadFailed", type: "loadFailed", make: (s) => ({ type: "loadFailed", cast: s.ctx.castId, reason: "error" }) },
		{ key: "gone", type: "receiverGone", make: (s) => ({ type: "receiverGone", cast: s.ctx.castId }) },
		{ key: "timeout", type: "timeout", make: (s) => (s.ctx.timer ? fire(s) : { type: "timeout", timer: "connect", id: 1 }) },
		{ key: "stale", type: "timeout", make: (s) => ({ type: "timeout", timer: s.ctx.timer?.name ?? "status", id: (s.ctx.timer?.id ?? 0) + 100 }) },
		{ key: "x:starting", type: "sessionStarting", make: (s) => ({ type: "sessionStarting", cast: other(s), device: TV }) },
		{ key: "x:started", type: "sessionStarted", make: (s) => ({ type: "sessionStarted", cast: other(s), device: TV }) },
		{ key: "x:failed", type: "sessionFailed", make: (s) => ({ type: "sessionFailed", cast: other(s), reason: "cancelled" }) },
		{ key: "x:ended", type: "sessionEnded", make: (s) => ({ type: "sessionEnded", cast: other(s) }) },
		{ key: "x:status", type: "mediaStatus", make: (s) => withCast(s, status("playing", 7_000, { cast: other(s) })) },
		{ key: "x:loadFailed", type: "loadFailed", make: (s) => ({ type: "loadFailed", cast: other(s), reason: "unsupported" }) },
		{ key: "x:gone", type: "receiverGone", make: (s) => ({ type: "receiverGone", cast: s.ctx.castId > 0 ? s.ctx.castId - 1 : other(s) }) },
	];

	const MATRIX = `
		               cast stop play pause seek rate audio format format:new dev+ dev- starting started fail:cancel fail:error ended st:loading st:playing st:paused st:buffering st:ended st:old loadFailed gone timeout stale x:starting x:started x:failed x:ended x:status x:loadFailed x:gone
		unavailable    .    .    .    .     .    .    .    ~      ~          A    ~    .        ~       .           .          .     .          .          .         .            .        .      .          .    .       .     .          .         .        .       .        .            .
		available      C    .    .    .     .    .    .    ~      ~          ~    U    .        ~       .           .          .     .          .          .         .            .        .      .          .    .       .     .          .         .        .       .        .            .
		connecting     .    D    ~    ~     ~    ~    ~    ~      D          ~    ~    ~        L       A           X          X     .          .          .         .            .        .      .          X    X       .     .          .         .        .       .        .            .
		loading        .    D    ~    ~     ~    ~    ~    ~      D          ~    ~    .        .       .           .          X     ~          P          P         B            E        .      X          R    X       .     .          .         .        .       .        .            .
		playing        .    D    ~    Z     ~    ~    ~    ~      D          ~    ~    .        .       .           .          X     B          P          Z         B            E        P      X          R    R       .     .          .         .        .       .        .            .
		paused         .    D    P    ~     ~    ~    ~    ~      D          ~    ~    .        .       .           .          X     Z          P          Z         B            E        P      X          R    R       .     .          .         .        .       .        .            .
		buffering      .    D    ~    Z     ~    ~    ~    ~      D          ~    ~    .        .       .           .          X     B          P          Z         B            E        P      X          R    R       .     .          .         .        .       .        .            .
		ended          .    D    P    ~     Z    ~    ~    ~      D          ~    ~    .        .       .           .          X     Z          P          Z         B            E        P      X          R    R       .     .          .         .        .       .        .            .
		reconnecting   .    D    ~    ~     ~    ~    ~    ~      D          ~    ~    .        L       X           X          X     L          P          P         B            E        L      X          X    X       .     .          .         .        .       .        .            .
		disconnecting  .    .    .    .     .    .    .    ~      ~          ~    ~    .        ~       A           A          A     .          .          .         .            .        .      .          A    A       .     .          .         .        .       .        .            .
		error          .    .    .    .     .    .    .    ~      ~          ~    ~    .        ~       .           .          .     .          .          .         .            .        .      .          .    A       .     .          .         .        .       .        .            .
	`;
	const LETTERS: Record<string, StateName> = {
		U: "unavailable",
		A: "available",
		C: "connecting",
		L: "loading",
		P: "playing",
		Z: "paused",
		B: "buffering",
		E: "ended",
		R: "reconnecting",
		D: "disconnecting",
		X: "error",
	};
	const lines = MATRIX.trim()
		.split("\n")
		.map((line) => line.trim().split(/\s+/));
	const header = lines[0];
	const rows = new Map(lines.slice(1).map(([name, ...cells]) => [name as StateName, cells]));

	it("the matrix covers every state, every event type, and another cast's version of each adapter event", () => {
		expect(header).toEqual(COLUMNS.map((c) => c.key));
		expect([...rows.keys()].sort()).toEqual([...STATE_NAMES].sort());
		for (const cells of rows.values()) expect(cells).toHaveLength(COLUMNS.length);
		expect(new Set(COLUMNS.map((c) => c.type))).toEqual(new Set(EVENT_TYPES));
		expect(new Set(COLUMNS.filter((c) => c.key.startsWith("x:")).map((c) => c.type))).toEqual(new Set(SESSION_EVENT_TYPES));
		for (const name of STATE_NAMES) expect(Object.keys(TABLE[name]).sort()).toEqual([...EVENT_TYPES].sort());
	});

	for (const name of STATE_NAMES) {
		it(`${name}: every event is handled or explicitly ignored`, () => {
			const cells = rows.get(name)!;
			const from = deepFreeze(reach(name));
			COLUMNS.forEach((column, i) => {
				const cell = cells[i];
				const event = column.make(from);
				const r = step(from, event);
				const where = `${name} × ${column.key}`;
				if (column.key.startsWith("x:")) expect(fromOtherCast(from, event), where).toBe(true);
				if (cell === ".") {
					expect(r.state, where).toBe(from);
					expect(r.commands, where).toEqual([]);
				} else {
					expect(r.state.name, where).toBe(cell === "~" ? name : LETTERS[cell]);
					// Every state reached keeps exactly its own timer armed.
					expect(r.state.ctx.timer?.name ?? null, where).toBe(TIMER_OF[r.state.name]);
				}
			});
			// The machine's own table agrees on what is ignored outright.
			for (const type of EVENT_TYPES) {
				const allIgnored = COLUMNS.every((c, i) => c.type !== type || cells[i] === ".");
				expect(ignores(name, type), `${name} × ${type}`).toBe(allIgnored);
			}
		});
	}
});

describe("events are validated, states never changed in place", () => {
	it("ignores malformed events", () => {
		const s = deepFreeze(reach("playing"));
		const bad: unknown[] = [
			null,
			42,
			{},
			{ type: "nope" },
			{ type: "cast", at: -3, playing: true, rate: 1 },
			{ type: "cast", at: Number.NaN, playing: true, rate: 1 },
			{ type: "seek", at: Number.NaN },
			{ type: "seek", at: Number.POSITIVE_INFINITY },
			{ type: "rate", rate: 0 },
			{ type: "rate", rate: 100 },
			{ type: "mediaStatus", cast: 1, state: "bogus", at: 1 },
			{ type: "mediaStatus", cast: 1, state: "playing", at: -1 },
			{ type: "mediaStatus", cast: 1, state: "playing", at: Number.NaN },
			{ type: "mediaStatus", state: "playing", at: 1 },
			{ type: "receiverGone" },
			{ type: "timeout", timer: "nope", id: 1 },
			{ type: "timeout", timer: "status", id: 1.5 },
		];
		for (const event of bad) {
			const r = step(s, event as CastEvent);
			expect(r.state, JSON.stringify(event)).toBe(s);
			expect(r.commands).toEqual([]);
		}
	});

	it("normalises what it can", () => {
		expect(validEvent({ type: "cast", at: 3, playing: "yes", rate: Number.NaN })).toEqual({ type: "cast", at: 3, playing: false, rate: 1, audio: null });
		expect(validEvent({ type: "cast", at: 1e20, playing: true, rate: 2 })).toEqual({ type: "cast", at: MAX_POSITION_MS, playing: true, rate: 2, audio: null });
		expect(validEvent({ type: "cast", at: 3, playing: true, rate: 1, audio: { index: 1, lang: "ita", codec: "ac3" } })).toMatchObject({ audio: { index: 1, lang: "ita", codec: "ac3" } });
		// A malformed track is no track (the file's default), never a cast refused.
		expect(validEvent({ type: "cast", at: 3, playing: true, rate: 1, audio: { index: -1, lang: "ita", codec: "ac3" } })).toMatchObject({ audio: null });
		expect(validEvent({ type: "audio", audio: null })).toEqual({ type: "audio", audio: null });
		expect(validEvent({ type: "audio", audio: { index: 0, lang: "x y", codec: null } })).toBeNull();
		expect(validEvent({ type: "audio" })).toBeNull();
		expect(validEvent({ type: "sessionStarted", cast: 1, device: null, audioTracks: true })).toEqual({ type: "sessionStarted", cast: 1, device: null, audioTracks: true });
		expect(validEvent({ type: "sessionStarted", cast: 1, device: null, audioTracks: "yes" })).toEqual({ type: "sessionStarted", cast: 1, device: null });
		expect(validEvent({ type: "cast", at: -3, playing: true, rate: 1 })).toBeNull();
		expect(validEvent({ type: "seek", at: -10 })).toEqual({ type: "seek", at: 0 });
		expect(validEvent({ type: "sessionFailed", cast: 2, reason: "receiver_unavailable" })).toEqual({ type: "sessionFailed", cast: 2, reason: "error" });
		expect(validEvent({ type: "loadFailed", cast: 2, reason: 7 })).toEqual({ type: "loadFailed", cast: 2, reason: "error" });
		expect(validEvent({ type: "mediaStatus", cast: 2, state: "paused", at: 5, duration: -1, ack: -2, rate: 99 })).toEqual({
			type: "mediaStatus",
			cast: 2,
			state: "paused",
			at: 5,
			duration: null,
		});
		expect(validEvent({ type: "mediaStatus", cast: 2, state: "paused", at: 5_000, duration: 4_000, ack: 3, rate: 1.5 })).toEqual({
			type: "mediaStatus",
			cast: 2,
			state: "paused",
			at: 4_000,
			duration: 4_000,
			rate: 1.5,
			ack: 3,
		});
		expect(validEvent({ type: "devices", available: 1 })).toEqual({ type: "devices", available: false });
	});

	it("leaves the input state as it was", () => {
		for (const name of STATE_NAMES) {
			const s = deepFreeze(reach(name));
			const before = JSON.stringify(s);
			for (const event of [CAST, STARTED, status("paused", 1), status("loading", 0), { type: "stop" }, fire(reach("loading"))] as TestEvent[]) act(s, event);
			expect(JSON.stringify(s)).toBe(before);
		}
	});
});

// ---------------------------------------------------------------------------
// Random event sequences (seeded): the machine is never stuck

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

const TIMERS: readonly TimerName[] = ["connect", "load", "status", "rejoin", "disconnect", "error"];
const MEDIA: readonly RemoteMediaState[] = ["loading", "playing", "paused", "buffering", "ended"];

function randomEvent(rand: () => number, s: CastState): CastEvent {
	const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
	const at = () => Math.floor(rand() * 7_200_000);
	// Mostly this cast; sometimes the one before, or one to come.
	const cast = () => (rand() < 0.85 ? s.ctx.castId : Math.max(0, s.ctx.castId + pick([-1, 1, 2])));
	const makers: (() => unknown)[] = [
		() => ({ type: "cast", at: at(), playing: rand() < 0.5, rate: pick([1, 1.5, 3]) }),
		() => ({ type: "stop" }),
		() => ({ type: "play" }),
		() => ({ type: "pause" }),
		() => ({ type: "seek", at: at() }),
		() => ({ type: "rate", rate: pick([1, 1.25, 2]) }),
		() => ({ type: "format", key: rand() < 0.85 ? KEY : "file-2", canCast: rand() < 0.8 }),
		() => ({ type: "devices", available: rand() < 0.8 }),
		() => ({ type: "sessionStarting", cast: cast(), device: rand() < 0.5 ? TV : null }),
		() => ({ type: "sessionStarted", cast: cast(), device: rand() < 0.5 ? TV : null }),
		() => ({ type: "sessionStarted", cast: cast(), device: TV }),
		() => ({ type: "sessionFailed", cast: cast(), reason: pick(["cancelled", "error"]) }),
		() => ({ type: "sessionEnded", cast: cast() }),
		() => ({
			type: "mediaStatus",
			cast: cast(),
			state: pick(MEDIA),
			at: at(),
			duration: 7_200_000,
			...(rand() < 0.5 ? { ack: Math.floor(rand() * (s.ctx.seq + 2)) } : {}),
			...(rand() < 0.3 ? { rate: pick([1, 2, 2.5]) } : {}),
		}),
		() => ({ type: "mediaStatus", cast: cast(), state: pick(MEDIA), at: at() }),
		() => ({ type: "loadFailed", cast: cast(), reason: rand() < 0.2 ? "unsupported" : "error" }),
		() => ({ type: "receiverGone", cast: cast() }),
		// The armed timer fires (often: timeouts are how a silent world moves on)…
		() => (s.ctx.timer ? { type: "timeout", timer: s.ctx.timer.name, id: s.ctx.timer.id } : { type: "timeout", timer: pick(TIMERS), id: 1 }),
		() => (s.ctx.timer ? { type: "timeout", timer: s.ctx.timer.name, id: s.ctx.timer.id } : { type: "stop" }),
		// …or a stale one arrives.
		() => ({ type: "timeout", timer: pick(TIMERS), id: Math.floor(rand() * (s.ctx.timerSeq + 1)) }),
		// Malformed input.
		() => pick([{ type: "nope" }, { type: "seek", at: Number.NaN }, { type: "mediaStatus", cast: s.ctx.castId, state: "x", at: 1 }, { type: "receiverGone" }, null]),
		// Another audio track (kept last: the makers above are picked by index).
		() => ({ type: "audio", audio: pick([null, { index: 0, lang: "ita", codec: "ac3" }, { index: 1, lang: "eng", codec: "aac" }]) }),
	];
	// A third of the time, what moves a cast forward from here (so the walk goes deep, not only round the rest states).
	const forward: Record<StateName, () => unknown> = {
		unavailable: () => ({ type: "devices", available: true }),
		available: () => (canStartCast(s) ? makers[0]() : { type: "format", key: "file-2", canCast: true }),
		connecting: () => ({ type: rand() < 0.3 ? "sessionStarting" : "sessionStarted", cast: s.ctx.castId, device: TV }),
		loading: makers[14],
		playing: makers[13],
		paused: makers[13],
		buffering: makers[13],
		ended: makers[13],
		reconnecting: () => (rand() < 0.5 ? makers[14]() : { type: "sessionStarted", cast: s.ctx.castId, device: null }),
		disconnecting: makers[17],
		error: makers[17],
	};
	return (rand() < 0.35 ? forward[s.name]() : pick(makers)()) as CastEvent;
}

/** Fire only the armed timers (the world goes silent): how many until rest? */
function drain(s: CastState): number {
	let n = 0;
	while (!REST.includes(s.name)) {
		if (n > 10) return n;
		s = step(s, fire(s)).state;
		n++;
	}
	return n;
}

function expectedMs(ctx: CastState["ctx"], timer: TimerName): number {
	const c = ctx.config;
	return { connect: ctx.picked ? c.connectMs : c.pickMs, load: c.loadMs, status: c.statusMs, rejoin: c.rejoinMs, disconnect: c.disconnectMs, error: c.errorMs }[timer];
}

describe("random event sequences (seeded)", () => {
	// Exhaustive random walk: ~2 s here, over 5 s on a loaded CI runner, so it gets a long timeout.
	it("never get stuck, keep the timers in step with the host and always give playback back at the known position", () => {
		const rand = mulberry32(0x5eed_ca57);
		const visited = new Set<string>();
		const statesSeen = new Set<StateName>();
		const otherCastSeen = new Set<StateName>();
		const loadingStatusSeen = new Set<StateName>();
		let maxDrain = 0;
		const RUNS = 300;
		const LENGTH = 250;
		for (let runIndex = 0; runIndex < RUNS; runIndex++) {
			let s = initialState({ key: KEY, canCast: rand() < 0.9, devices: rand() < 0.5, config: { maxRejoins: runIndex % 3 } });
			let local = true; // the page's player has playback
			let lastSeq = 0;
			const host = new Map<TimerName, number>(); // the timers the host runs
			for (let i = 0; i < LENGTH; i++) {
				const event = randomEvent(rand, s);
				const valid = validEvent(event);
				const prev = s;
				const r = step(prev, event);
				s = r.state;
				statesSeen.add(s.name);
				const where = `run ${runIndex} step ${i}: ${prev.name} × ${JSON.stringify(event)} → ${s.name}`;

				if (valid && fromOtherCast(prev, valid)) {
					// Another cast's event: dropped as it is.
					otherCastSeen.add(prev.name);
					expect(r.state, where).toBe(prev);
					expect(r.commands, where).toEqual([]);
				} else if (valid) {
					visited.add(`${prev.name}|${valid.type}`);
					if (valid.type === "mediaStatus" && valid.state === "loading") loadingStatusSeen.add(prev.name);
				}

				// The host fires only armed timers: a matching timeout means that timer is gone.
				if (valid?.type === "timeout" && host.get(valid.timer) === valid.id) host.delete(valid.timer);
				let starts = 0;
				for (const c of r.commands) {
					switch (c.type) {
						case "startTimer":
							starts++;
							expect(c.ms, where).toBe(expectedMs(s.ctx, c.timer));
							host.set(c.timer, c.id); // replaces a timer of the same name; any other must have been cancelled
							break;
						case "cancelTimer":
							expect(host.has(c.timer), where).toBe(true);
							host.delete(c.timer);
							break;
						case "pauseLocal":
							expect(local, where).toBe(true);
							local = false;
							break;
						case "resumeLocal":
							expect(local, where).toBe(false);
							expect(c.at, where).toBe(prev.ctx.position);
							expect(c.play, where).toBe(prev.ctx.playing);
							// The position is the old file's exactly when the cast ended because another file was opened.
							expect(c.file, where).toBe(valid?.type === "format" && valid.key !== prev.ctx.fileKey ? "previous" : "current");
							local = true;
							break;
						case "connect":
						case "rejoin":
							expect(c.cast, where).toBe(s.ctx.castId);
							break;
						case "load":
						case "play":
						case "pause":
						case "seek":
						case "setRate":
							expect(c.seq, where).toBeGreaterThan(lastSeq);
							lastSeq = c.seq;
							break;
						case "showError":
							expect(s.name, where).toBe("error");
							break;
					}
				}
				expect(starts, where).toBeLessThanOrEqual(1);

				// The machine's timer is the host's timer, and the state's own.
				const armed = s.ctx.timer;
				expect(armed?.name ?? null, where).toBe(TIMER_OF[s.name]);
				expect([...host.entries()], where).toEqual(armed ? [[armed.name, armed.id]] : []);

				// Playback is remote exactly while casting.
				expect(local, where).toBe(!isRemote(s));
				// The playback state shown matches the play state asked for.
				if (PLAYBACK.includes(s.name)) expect(s.ctx.playing, where).toBe(plays(s.name));
				if (s.name === "error" && prev.name !== "error") expect(types(r.commands), where).toContain("showError");
				if (prev.name === "available" && !canStartCast(prev)) expect(s.name, where).not.toBe("connecting");
				expect(s.ctx.rejoins, where).toBeLessThanOrEqual(s.ctx.config.maxRejoins);
				if (s.name === "reconnecting") expect(s.ctx.rejoins, where).toBeGreaterThanOrEqual(1);
				expect(s.ctx.position >= 0 && s.ctx.position <= (s.ctx.duration ?? MAX_POSITION_MS), where).toBe(true);
				expect(JSON.stringify(r), where).not.toContain(NAME);

				// Never stuck: with no more events, the timers alone bring it back to rest.
				const n = drain(s);
				expect(n, where).toBeLessThanOrEqual(3);
				maxDrain = Math.max(maxDrain, n);
			}
		}
		// The walk went everywhere: every state, every (state, event type) pair, another cast's events and `loading` statuses in every state.
		expect([...statesSeen].sort()).toEqual([...STATE_NAMES].sort());
		const missing = STATE_NAMES.flatMap((n) => EVENT_TYPES.map((t) => `${n}|${t}`)).filter((k) => !visited.has(k));
		expect(missing).toEqual([]);
		expect([...otherCastSeen].sort()).toEqual([...STATE_NAMES].sort());
		expect([...loadingStatusSeen].sort()).toEqual([...STATE_NAMES].sort());
		expect(maxDrain).toBe(3);
	}, 60_000);
});

describe("the audio track (the receiver plays the viewer's pick where it can)", () => {
	const ITA = { index: 0, lang: "ita", codec: "ac3" };
	const ENG = { index: 1, lang: "eng", codec: "aac" };
	const base = () => initialState({ key: KEY, canCast: true, devices: true });

	it("the track picked before the cast goes with the load, and again with a rejoin's load", () => {
		let r = run(base(), { ...CAST, audio: ENG } as CastEvent, STARTED);
		expect(r.commands).toContainEqual({ type: "load", at: 42_000, play: true, rate: 1, audio: ENG, seq: 1 });
		r = run(r.state, status("playing", 43_000), GONE, STARTED);
		expect(r.commands.filter((c) => c.type === "load")).toEqual([{ type: "load", at: 43_000, play: true, rate: 1, audio: ENG, seq: 2 }]);
		// A cast without one: the file's default.
		expect(run(base(), CAST, STARTED).commands).toContainEqual({ type: "load", at: 42_000, play: true, rate: 1, audio: null, seq: 1 });
	});

	it("a track picked while casting is sent once; while loading, with the first status", () => {
		let s = reach("playing");
		const seq = s.ctx.seq;
		let r = run(s, { type: "audio", audio: ITA });
		expect(r.commands).toEqual([{ type: "setAudio", audio: ITA, seq: seq + 1 }]);
		expect(r.state.name).toBe("playing");
		expect(run(r.state, { type: "audio", audio: { ...ITA } }).commands).toEqual([]);
		s = reach("loading");
		r = run(s, { type: "audio", audio: ITA });
		expect(r.commands).toEqual([]);
		r = run(r.state, status("playing", 42_000));
		expect(r.commands).toContainEqual({ type: "setAudio", audio: ITA, seq: s.ctx.seq + 1 });
		expect(run(r.state, status("playing", 43_000)).commands.filter((c) => c.type === "setAudio")).toEqual([]);
		// At rest a pick changes nothing: the next cast carries it.
		expect(step(base(), { type: "audio", audio: ITA }).state).toEqual(base());
	});

	it("whether the receiver can pick it comes with sessionStarted (its hello) and lasts the cast", () => {
		let s = run(base(), CAST, { type: "sessionStarted", device: TV, audioTracks: false }).state;
		expect(s.ctx.receiverAudio).toBe(false);
		s = run(s, status("playing", 43_000), GONE, STARTED).state;
		expect(s.ctx.receiverAudio).toBe(false);
		expect(run(base(), CAST, { type: "sessionStarted", device: TV, audioTracks: true }).state.ctx.receiverAudio).toBe(true);
		expect(run(base(), CAST).state.ctx.receiverAudio).toBeNull();
	});
});

describe("the receiver's own controls (the TV's remote)", () => {
	it("a pause and a seek made on the TV are followed: state, position, play state", () => {
		const s = reach("playing");
		const ack = s.ctx.seq;
		let r = run(s, status("paused", 90_000, { ack }));
		expect(r.state.name).toBe("paused");
		expect(r.state.ctx).toMatchObject({ playing: false, position: 90_000 });
		expect(r.commands.filter((c) => c.type !== "startTimer" && c.type !== "cancelTimer")).toEqual([]);
		// Played again on the TV, then sought back while playing (seeking: buffering).
		r = run(r.state, status("playing", 90_500, { ack }), status("buffering", 30_000, { ack }));
		expect(r.state.name).toBe("buffering");
		expect(r.state.ctx).toMatchObject({ playing: true, position: 30_000 });
	});

	it("a TV pause sent before the page's own play arrived doesn't undo that play", () => {
		let s = reach("paused");
		s = run(s, { type: "play" }).state;
		const r = run(s, status("paused", 50_000, { ack: s.ctx.seq - 1 }));
		expect(r.state.name).toBe("playing");
	});
});
