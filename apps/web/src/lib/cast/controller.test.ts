// The Cast controller (U4-05): the host of the machine. A recording fake
// adapter and fake timers check the command mapping (adapter calls, the
// page's player, timers, diagnostics) and that every way a cast fails gives
// playback back to the page at the receiver's last known position. One
// test runs the real adapter against the fake Cast SDK and TV of
// test-fakes.ts.

import { afterEach, describe, expect, it, vi } from "vitest";
import { createCastAdapter, type AdapterEvent, type CastAdapter } from "./adapter";
import { createCastController, type CastDiagEvent, type CastFile } from "./controller";
import { CONNECT_TIMEOUT_MS, deviceLabel, ERROR_TIMEOUT_MS, LOAD_TIMEOUT_MS, PICK_TIMEOUT_MS, REJOIN_TIMEOUT_MS, STATUS_TIMEOUT_MS, type CastErrorCode } from "./machine";
import { fakePage, FakeTv, memorySource, testBytes } from "./test-fakes";
import { castView } from "./view";

afterEach(() => vi.useRealTimers());

type Call = { type: string } & Record<string, unknown>;

/** An adapter that records its calls; `emit` plays the SDK and the receiver. `sync`: answers inside the call (the controller must queue it). */
function fakeAdapter(options: { syncFailConnect?: boolean } = {}, log: string[] = []) {
	const calls: Call[] = [];
	const record = (call: Call) => {
		calls.push(call);
		log.push(`adapter.${call.type}`);
	};
	const listeners = new Set<(e: AdapterEvent) => void>();
	const emit = (e: AdapterEvent) => {
		for (const l of [...listeners]) l(e);
	};
	const adapter: CastAdapter = {
		available: false,
		setCastable: (value) => void record({ type: "setCastable", value }),
		subscribe(l) {
			listeners.add(l);
			return () => listeners.delete(l);
		},
		connect(c) {
			record({ type: "connect", ...c });
			if (options.syncFailConnect) emit({ type: "sessionFailed", cast: c.cast, reason: "error" });
		},
		rejoin: (c) => void record({ type: "rejoin", ...c }),
		load: (c) => void record({ type: "load", ...c }),
		play: (c) => void record({ type: "play", ...c }),
		pause: (c) => void record({ type: "pause", ...c }),
		seek: (c) => void record({ type: "seek", ...c }),
		setRate: (c) => void record({ type: "setRate", ...c }),
		setAudio: (c) => void record({ type: "setAudio", ...c }),
		disconnect: (c) => void record({ type: "disconnect", ...c }),
		dispose() {
			record({ type: "dispose" });
			listeners.clear();
		},
	};
	return { adapter, calls, emit, listeners };
}

const DEVICE = "Living Room TV";

function setup(options: { syncFailConnect?: boolean } = {}) {
	vi.useFakeTimers();
	/** Adapter and host calls, in order. */
	const log: string[] = [];
	const fake = fakeAdapter(options, log);
	const host: Call[] = [];
	const diag: CastDiagEvent[] = [];
	let made = 0;
	const controller = createCastController({
		host: {
			pauseLocal: () => {
				host.push({ type: "pauseLocal" });
				log.push("host.pauseLocal");
			},
			resumeLocal: (c) => {
				host.push({ type: "resumeLocal", ...c });
				log.push("host.resumeLocal");
			},
		},
		createAdapter: () => {
			made++;
			return fake.adapter;
		},
		onDiagnostics: (e) => void diag.push(e),
	});
	const source = memorySource(testBytes(1000));
	const file: CastFile = { key: "file-1", format: "mp4", source };
	const device = deviceLabel(DEVICE);
	const of = (type: string) => fake.calls.filter((c) => c.type === type);
	return { controller, fake, host, diag, log, source, file, device, of, made: () => made };
}

type Setup = ReturnType<typeof setup>;

/** Available, then a cast started at 12 s, playing, at 1.5×. */
function casting(s: Setup) {
	s.controller.setFile(s.file);
	s.fake.emit({ type: "devices", available: true });
	s.controller.send({ type: "cast", at: 12_000, playing: true, rate: 1.5 });
}

/** …and the receiver plays it (a status at 20 s of 60 s). */
function playing(s: Setup) {
	casting(s);
	s.fake.emit({ type: "sessionStarting", cast: 1, device: s.device });
	s.fake.emit({ type: "sessionStarted", cast: 1, device: s.device });
	s.fake.emit({ type: "mediaStatus", cast: 1, state: "playing", at: 20_000, duration: 60_000, rate: 1.5, ack: 1 });
}

describe("cast controller: the adapter only for a file that can be cast", () => {
	it("makes no adapter for a file that can't be cast, one for the first that can", () => {
		const s = setup();
		s.controller.setFile({ ...s.file, format: null });
		expect(s.made()).toBe(0);
		expect(s.controller.state.name).toBe("unavailable");
		expect(castView(s.controller.state).button).toBe("hidden");

		s.controller.setFile(s.file);
		expect(s.made()).toBe(1);
		expect(s.of("setCastable")).toEqual([{ type: "setCastable", value: true }]);
		expect(s.controller.state.ctx).toMatchObject({ fileKey: "file-1", canCast: true });
		// No device yet: no button.
		expect(castView(s.controller.state).button).toBe("hidden");
		s.fake.emit({ type: "devices", available: true });
		expect(castView(s.controller.state).button).toBe("idle");

		// The verdict changes for the same file: the adapter stops watching, the button goes.
		s.controller.setFile({ ...s.file, format: null });
		expect(s.made()).toBe(1);
		expect(s.of("setCastable").at(-1)).toEqual({ type: "setCastable", value: false });
		expect(castView(s.controller.state).button).toBe("hidden");
		s.fake.emit({ type: "devices", available: false });
		s.controller.setFile(s.file);
		expect(s.controller.state.name).toBe("unavailable");
		expect(castView(s.controller.state).button).toBe("hidden");
	});

	it("ignores what isn't a UI event", () => {
		const s = setup();
		casting(s);
		const before = s.controller.state;
		s.controller.send({ type: "timeout", timer: "connect", id: before.ctx.timer!.id } as never);
		s.controller.send({ type: "sessionStarted", cast: 1, device: null } as never);
		expect(s.controller.state).toBe(before);
	});
});

describe("cast controller: a cast from start to stop", () => {
	it("maps the machine's commands to the adapter, the page's player and the timers", () => {
		const s = setup();
		casting(s);
		// Inside the call (the click): the page's player pauses, then the picker opens.
		expect(s.host).toEqual([{ type: "pauseLocal" }]);
		expect(s.of("connect")).toEqual([{ type: "connect", cast: 1 }]);
		expect(castView(s.controller.state)).toMatchObject({ button: "connecting", line: { text: "Connecting…", tail: null, kind: "progress" }, menu: { action: "Cancel" } });
		expect(vi.getTimerCount()).toBe(1);

		s.fake.emit({ type: "sessionStarting", cast: 1, device: s.device });
		expect(castView(s.controller.state).line).toEqual({ text: `Connecting to ${DEVICE}…`, tail: null, kind: "progress" });
		s.fake.emit({ type: "sessionStarted", cast: 1, device: s.device });
		// The load carries the page's bytes and the container.
		const [load] = s.of("load");
		expect(load).toMatchObject({ at: 12_000, play: true, rate: 1.5, seq: 1, format: "mp4" });
		expect(load.source).toBe(s.source);
		expect(castView(s.controller.state).frame).toEqual({ title: `Playing on ${DEVICE}`, detail: "Loading…", spinner: true });

		s.fake.emit({ type: "mediaStatus", cast: 1, state: "playing", at: 20_000, duration: 60_000, rate: 1.5, ack: 1 });
		expect(s.controller.state.name).toBe("playing");
		expect(castView(s.controller.state).frame).toEqual({ title: `Playing on ${DEVICE}`, detail: null, spinner: false });

		// The page's controls drive the receiver.
		s.controller.send({ type: "pause" });
		s.controller.send({ type: "seek", at: 45_000 });
		s.controller.send({ type: "rate", rate: 2 });
		s.controller.send({ type: "play" });
		expect(s.fake.calls.slice(-4)).toEqual([
			{ type: "pause", seq: 2 },
			{ type: "seek", at: 45_000, seq: 3 },
			{ type: "setRate", rate: 2, seq: 4 },
			{ type: "play", seq: 5 },
		]);
		expect(s.host).toEqual([{ type: "pauseLocal" }]);

		// Stop: the page plays on at once, from the seek asked for.
		s.controller.send({ type: "stop" });
		expect(s.of("disconnect")).toEqual([{ type: "disconnect", cast: 1 }]);
		expect(s.host.at(-1)).toEqual({ type: "resumeLocal", at: 45_000, play: true, file: "current" });
		expect(castView(s.controller.state).button).toBe("hidden");
		s.fake.emit({ type: "sessionEnded", cast: 1 });
		expect(s.controller.state.name).toBe("available");
		expect(castView(s.controller.state).button).toBe("idle");
		expect(vi.getTimerCount()).toBe(0);
		expect(s.diag).toEqual([{ type: "started" }, { type: "stopped" }]);
	});

	it("runs an answer given inside a command after it (no re-entry)", () => {
		const s = setup({ syncFailConnect: true });
		casting(s);
		expect(s.log).toEqual(["adapter.setCastable", "host.pauseLocal", "adapter.connect", "adapter.disconnect", "host.resumeLocal"]);
		expect(s.host).toEqual([{ type: "pauseLocal" }, { type: "resumeLocal", at: 12_000, play: true, file: "current" }]);
		expect(s.controller.state).toMatchObject({ name: "error", ctx: { error: "connect_failed", timer: { name: "error" } } });
		// Only the error timer: the connect timer of the step that asked for the session was started
		// before the answer was processed (and cancelled by it), not after it.
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(ERROR_TIMEOUT_MS);
		expect(s.controller.state.name).toBe("available");
		expect(vi.getTimerCount()).toBe(0);
		expect(s.diag).toEqual([{ type: "started" }, { type: "fallback" }, { type: "failed", code: "connect_failed" }]);
	});

	it("cancel while connecting, and the picker closed: back here, no error", () => {
		const s = setup();
		casting(s);
		s.controller.send({ type: "stop" });
		expect(s.host.at(-1)).toEqual({ type: "resumeLocal", at: 12_000, play: true, file: "current" });
		s.fake.emit({ type: "sessionEnded", cast: 1 });
		s.controller.send({ type: "cast", at: 3_000, playing: false, rate: 1 });
		s.fake.emit({ type: "sessionFailed", cast: 2, reason: "cancelled" });
		expect(s.host.at(-1)).toEqual({ type: "resumeLocal", at: 3_000, play: false, file: "current" });
		expect(s.controller.state.name).toBe("available");
		expect(castView(s.controller.state).line).toBeNull();
		expect(s.diag).toEqual([{ type: "started" }, { type: "stopped" }, { type: "started" }, { type: "cancelled" }]);
	});

	it("another file during a cast: the old file's position isn't this one's (`previous`)", () => {
		const s = setup();
		playing(s);
		s.controller.setFile({ ...s.file, key: "file-2" });
		expect(s.host.at(-1)).toEqual({ type: "resumeLocal", at: 20_000, play: true, file: "previous" });
		expect(s.of("disconnect")).toHaveLength(1);
	});
});

describe("cast controller: every failure gives playback back here, at the position", () => {
	const cases: { code: CastErrorCode; at: number; run: (s: Setup) => void }[] = [
		{
			code: "connect_failed",
			at: 12_000,
			run: (s) => {
				casting(s);
				s.fake.emit({ type: "sessionFailed", cast: 1, reason: "error" });
			},
		},
		{
			code: "connect_timeout",
			at: 12_000,
			run: (s) => {
				casting(s);
				vi.advanceTimersByTime(PICK_TIMEOUT_MS);
			},
		},
		{
			code: "connect_timeout",
			at: 12_000,
			run: (s) => {
				casting(s);
				s.fake.emit({ type: "sessionStarting", cast: 1, device: s.device });
				vi.advanceTimersByTime(CONNECT_TIMEOUT_MS);
			},
		},
		{
			code: "load_timeout",
			at: 12_000,
			run: (s) => {
				casting(s);
				s.fake.emit({ type: "sessionStarted", cast: 1, device: s.device });
				vi.advanceTimersByTime(LOAD_TIMEOUT_MS);
			},
		},
		{
			code: "load_failed",
			at: 20_000,
			run: (s) => {
				playing(s);
				s.fake.emit({ type: "loadFailed", cast: 1, reason: "error" });
			},
		},
		{
			code: "unsupported",
			at: 12_000,
			run: (s) => {
				casting(s);
				s.fake.emit({ type: "sessionStarted", cast: 1, device: s.device });
				s.fake.emit({ type: "loadFailed", cast: 1, reason: "unsupported" });
			},
		},
		{
			code: "receiver_lost",
			at: 33_000,
			run: (s) => {
				playing(s);
				// Lost (its status timer), rejoined without the media, loaded again, lost for good.
				vi.advanceTimersByTime(STATUS_TIMEOUT_MS);
				expect(s.of("rejoin")).toEqual([{ type: "rejoin", cast: 1 }]);
				s.fake.emit({ type: "sessionStarted", cast: 1, device: s.device });
				s.fake.emit({ type: "mediaStatus", cast: 1, state: "playing", at: 33_000, duration: 60_000, ack: 6 });
				s.fake.emit({ type: "receiverGone", cast: 1 });
			},
		},
		{
			code: "receiver_lost",
			at: 20_000,
			run: (s) => {
				playing(s);
				s.fake.emit({ type: "receiverGone", cast: 1 });
				vi.advanceTimersByTime(REJOIN_TIMEOUT_MS);
			},
		},
		{
			code: "session_ended",
			at: 20_000,
			run: (s) => {
				playing(s);
				s.fake.emit({ type: "sessionEnded", cast: 1 });
			},
		},
	];

	for (const c of cases) {
		it(`${c.code}: resumed at ${c.at} ms, one status line for 5 s, then the button again`, () => {
			const s = setup();
			c.run(s);
			const resumes = s.host.filter((h) => h.type === "resumeLocal");
			expect(resumes).toEqual([{ type: "resumeLocal", at: c.at, play: true, file: "current" }]);
			expect(s.of("disconnect")).toHaveLength(1);
			expect(s.controller.state).toMatchObject({ name: "error", ctx: { error: c.code } });
			const view = castView(s.controller.state);
			expect(view.line).toMatchObject({ kind: c.code === "session_ended" ? "info" : "error" });
			expect(view.line!.text + view.line!.tail).toMatch(/: playing here$/);
			expect(view.line!.tail).toBe(": playing here");
			expect(view.button).toBe("hidden");
			expect(view.remote).toBe(false);
			if (c.code === "session_ended") {
				// Ended from the TV or Chrome's Cast menu: counted apart, not as a failure.
				expect(s.diag).toContainEqual({ type: "endedElsewhere" });
				expect(s.diag.filter((d) => d.type === "failed" || d.type === "fallback" || d.type === "stopped")).toEqual([]);
			} else {
				expect(s.diag).toContainEqual({ type: "failed", code: c.code });
				expect(s.diag).toContainEqual({ type: "fallback" });
			}

			vi.advanceTimersByTime(ERROR_TIMEOUT_MS);
			expect(castView(s.controller.state).line).toBeNull();
			// A refused file can't be cast again; any other can.
			expect(castView(s.controller.state).button).toBe(c.code === "unsupported" ? "hidden" : "idle");
			expect(vi.getTimerCount()).toBe(0);
			// No device name in what the diagnostics get.
			expect(JSON.stringify(s.diag)).not.toContain(DEVICE);
		});
	}

	it("a receiver lost then rejoined plays on, and counts the rejoin", () => {
		const s = setup();
		playing(s);
		s.fake.emit({ type: "receiverGone", cast: 1 });
		expect(castView(s.controller.state).frame).toEqual({ title: `Playing on ${DEVICE}`, detail: "Reconnecting…", spinner: true });
		// The media was intact: its status brings it back, with no new load.
		s.fake.emit({ type: "mediaStatus", cast: 1, state: "playing", at: 21_000, duration: 60_000, ack: 1 });
		expect(s.controller.state.name).toBe("playing");
		expect(s.of("load")).toHaveLength(1);
		expect(s.host).toEqual([{ type: "pauseLocal" }]);
		expect(s.diag).toEqual([{ type: "started" }, { type: "rejoin" }, { type: "rejoined" }]);
	});
});

describe("cast controller: subscribers", () => {
	it("hears every new state until it unsubscribes; nothing after dispose", () => {
		const s = setup();
		const seen: string[] = [];
		const off = s.controller.subscribe((state) => seen.push(state.name));
		const other: string[] = [];
		s.controller.subscribe((state) => other.push(state.name));
		s.controller.setFile(s.file);
		s.fake.emit({ type: "devices", available: true });
		s.controller.send({ type: "cast", at: 0, playing: false, rate: 1 });
		expect(seen.at(-1)).toBe("connecting");
		expect(seen).toContain("available");
		// The state handed over is the controller's.
		const last: { state: unknown } = { state: null };
		const off2 = s.controller.subscribe((state) => (last.state = state));
		s.fake.emit({ type: "sessionStarted", cast: 1, device: s.device });
		expect(last.state).toBe(s.controller.state);
		off2();
		off();
		s.controller.send({ type: "stop" });
		expect(seen.at(-1)).toBe("loading");
		expect(other.at(-1)).toBe("disconnecting");
		// An ignored event changes nothing and tells nobody.
		const count = other.length;
		s.controller.send({ type: "pause" });
		expect(other).toHaveLength(count);
		s.controller.dispose();
		s.fake.emit({ type: "devices", available: false });
		expect(other).toHaveLength(count);
	});

	it("a subscriber that throws doesn't stop the others or the commands", () => {
		const s = setup();
		s.controller.subscribe(() => {
			throw new Error("boom");
		});
		const seen: string[] = [];
		s.controller.subscribe((state) => seen.push(state.name));
		casting(s);
		expect(seen.at(-1)).toBe("connecting");
		expect(vi.getTimerCount()).toBe(1);
	});
});

describe("cast controller: disposal", () => {
	it("disposes the adapter and clears its timers; nothing comes back to the page", () => {
		const s = setup();
		playing(s);
		expect(vi.getTimerCount()).toBe(1);
		s.controller.dispose();
		expect(s.of("dispose")).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
		expect(s.fake.listeners.size).toBe(0);
		s.fake.emit({ type: "receiverGone", cast: 1 });
		s.controller.send({ type: "stop" });
		vi.advanceTimersByTime(60_000);
		expect(s.host).toEqual([{ type: "pauseLocal" }]);
	});
});

describe("cast controller with the real adapter and a fake TV", () => {
	it("casts the page's bytes, takes the controls, stops", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
		const tv = new FakeTv({ deviceName: DEVICE });
		const page = fakePage({ tv });
		const host: Call[] = [];
		const controller = createCastController({
			host: { pauseLocal: () => void host.push({ type: "pauseLocal" }), resumeLocal: (c) => void host.push({ type: "resumeLocal", ...c }) },
			createAdapter: () => createCastAdapter({ appId: "ABCD1234", env: page.env, createPeerConnection: tv.net.create }),
		});
		const bytes = testBytes(1_500_000);
		controller.setFile({ key: "k", format: "mp4", source: memorySource(bytes) });
		await vi.advanceTimersByTimeAsync(10);
		expect(controller.state.name).toBe("available");
		controller.send({ type: "cast", at: 5_000, playing: true, rate: 1 });
		await vi.advanceTimersByTimeAsync(800);
		expect(controller.state.name).toBe("playing");
		expect(castView(controller.state).frame?.title).toBe(`Playing on ${DEVICE}`);
		expect(tv.media.opened[0].head).toEqual(bytes.slice(0, 300_000));
		controller.send({ type: "pause" });
		await vi.advanceTimersByTimeAsync(50);
		expect(tv.media.paused).toBe(true);
		expect(controller.state.name).toBe("paused");
		controller.send({ type: "stop" });
		await vi.advanceTimersByTimeAsync(50);
		expect(controller.state.name).toBe("available");
		expect(host.map((h) => h.type)).toEqual(["pauseLocal", "resumeLocal"]);
		expect(host[1]).toMatchObject({ play: false, file: "current" });
		controller.dispose();
	});

	it("the audio track picked here plays on the TV (where it can pick it), and the TV's remote drives the page's controls", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
		const tv = new FakeTv({ deviceName: DEVICE, audioTracks: true });
		const page = fakePage({ tv });
		const controller = createCastController({
			host: { pauseLocal: () => {}, resumeLocal: () => {} },
			createAdapter: () => createCastAdapter({ appId: "ABCD1234", env: page.env, createPeerConnection: tv.net.create }),
		});
		controller.setFile({ key: "k", format: "mkv", source: memorySource(testBytes(1_500_000)) });
		await vi.advanceTimersByTimeAsync(10);
		controller.send({ type: "cast", at: 5_000, playing: true, rate: 1, audio: { index: 1, lang: "eng", codec: "aac" } });
		await vi.advanceTimersByTimeAsync(800);
		expect(controller.state.name).toBe("playing");
		expect(controller.state.ctx.receiverAudio).toBe(true);
		expect(castView(controller.state).audioNote).toBeNull();
		expect(tv.media.audioTracks!.map((t) => t.enabled)).toEqual([false, true]);
		controller.send({ type: "audio", audio: { index: 0, lang: "ita", codec: "ac3" } });
		await vi.advanceTimersByTimeAsync(50);
		expect(tv.media.audioTracks!.map((t) => t.enabled)).toEqual([true, false]);
		// The viewer pauses and seeks with the TV's remote: the page follows at once.
		const receiver = tv.session!.receiver!;
		expect(receiver.local({ t: "pause" })).toBe(true);
		await vi.advanceTimersByTimeAsync(20);
		expect(controller.state.name).toBe("paused");
		receiver.local({ t: "seek", at: 80_000 });
		await vi.advanceTimersByTimeAsync(20);
		expect(controller.state.ctx).toMatchObject({ position: 80_000, playing: false });
		receiver.local({ t: "toggle" });
		await vi.advanceTimersByTimeAsync(20);
		expect(controller.state.name).toBe("playing");
		controller.dispose();
	});

	it("a TV without `audioTracks`: the file's default plays and the audio menu says so", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
		const tv = new FakeTv({ deviceName: DEVICE });
		const page = fakePage({ tv });
		const controller = createCastController({
			host: { pauseLocal: () => {}, resumeLocal: () => {} },
			createAdapter: () => createCastAdapter({ appId: "ABCD1234", env: page.env, createPeerConnection: tv.net.create }),
		});
		controller.setFile({ key: "k", format: "mkv", source: memorySource(testBytes(1_500_000)) });
		await vi.advanceTimersByTimeAsync(10);
		controller.send({ type: "cast", at: 0, playing: true, rate: 1, audio: { index: 1, lang: "eng", codec: "aac" } });
		await vi.advanceTimersByTimeAsync(800);
		expect(controller.state.name).toBe("playing");
		expect(controller.state.ctx.receiverAudio).toBe(false);
		expect(castView(controller.state).audioNote).toBe("Audio language is set by the file on the TV");
		controller.dispose();
	});
});

