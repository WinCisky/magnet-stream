// The adapter against a fake Cast Web Sender SDK whose TV runs the real
// receiver session (receiver/session.ts) over fake WebRTC data channels,
// with a fake <video> that opens the file through the receiver's byte
// source (head, then tail, as a demuxer does).

import { afterEach, describe, expect, it, vi } from "vitest";
import { createCastAdapter, END_FALLBACK_MS, GONE_GRACE_MS, REQUEST_TIMEOUT_MS, SILENCE_MS, type AdapterEvent, type CastAdapter } from "./adapter";
import { deviceName, PICK_TIMEOUT_MS, STATUS_TIMEOUT_MS, type DeviceLabel } from "./machine";
import { PROTOCOL_VERSION } from "./protocol";
import { RECEIVER_SILENCE_MS } from "./receiver/session";
import { fakePage, FakeTv, memorySource, testBytes, type FakePeerConnection, type TvOptions } from "./test-fakes";

const APP = "ABCD1234";
const FILE = testBytes(1_500_000);

afterEach(() => vi.useRealTimers());

async function setup(options: TvOptions = {}) {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
	const tv = new FakeTv(options);
	const page = fakePage({ tv });
	const adapter = createCastAdapter({ appId: APP, env: page.env, createPeerConnection: tv.net.create, castable: true });
	const events: AdapterEvent[] = [];
	adapter.subscribe((e) => events.push(e));
	const run = (ms: number) => vi.advanceTimersByTimeAsync(ms);
	await run(10);
	return { tv, page, adapter, events, run };
}

const of = <T extends AdapterEvent["type"]>(events: AdapterEvent[], type: T) => events.filter((e): e is Extract<AdapterEvent, { type: T }> => e.type === type);
const last = (events: AdapterEvent[], type: "mediaStatus") => of(events, type).at(-1);

async function started(options: TvOptions = {}) {
	const s = await setup(options);
	s.adapter.connect({ cast: 1 });
	await s.run(200);
	expect(of(s.events, "sessionStarted")).toHaveLength(1);
	return s;
}

async function loaded(s: Awaited<ReturnType<typeof setup>>, adapter: CastAdapter = s.adapter) {
	adapter.load({ at: 5_000, play: true, rate: 1.5, seq: 1, source: memorySource(FILE), format: "mp4" });
	await s.run(500);
}

describe("CastAdapter: a cast from start to end", () => {
	it("connects, loads, plays, takes the controls, reports, disconnects", async () => {
		const s = await setup();
		expect(s.events).toEqual([{ type: "devices", available: true }]);
		expect(s.adapter.available).toBe(true);

		s.adapter.connect({ cast: 1 });
		await s.run(200);
		const starting = of(s.events, "sessionStarting");
		const ready = of(s.events, "sessionStarted");
		expect(starting).toHaveLength(1);
		expect(ready).toHaveLength(1);
		expect(ready[0].cast).toBe(1);
		// The device's name only as the machine's opaque label.
		const device = ready[0].device as DeviceLabel;
		expect(deviceName(device)).toBe("Living Room TV");
		expect(String(device)).toBe("[device]");
		expect(JSON.stringify(ready[0])).not.toContain("Living Room");
		expect(s.tv.context.requests).toBe(1);

		const source = memorySource(FILE);
		s.adapter.load({ at: 5_000, play: true, rate: 1.5, seq: 1, source, format: "mp4" });
		await s.run(500);
		// A fresh stream URL, the start position as a media fragment, the bytes as they are.
		expect(s.tv.served).toHaveLength(1);
		expect(s.tv.media.src).toBe(`${s.tv.served[0]}#t=5`);
		expect(s.tv.media.opened).toHaveLength(1);
		expect(s.tv.media.opened[0].head).toEqual(FILE.slice(0, 300_000));
		expect(s.tv.media.opened[0].tail).toEqual(FILE.slice(FILE.length - 70_000));
		expect(s.tv.media.playbackRate).toBe(1.5);
		const statuses = of(s.events, "mediaStatus");
		expect(statuses[0]).toMatchObject({ cast: 1, state: "loading", at: 5_000, ack: 1, rate: 1.5 });
		expect(last(s.events, "mediaStatus")).toMatchObject({ cast: 1, state: "playing", ack: 1, rate: 1.5, duration: 120_000 });

		s.adapter.pause({ seq: 2 });
		await s.run(50);
		expect(s.tv.media.paused).toBe(true);
		expect(last(s.events, "mediaStatus")).toMatchObject({ state: "paused", ack: 2 });

		s.adapter.seek({ at: 60_000, seq: 3 });
		await s.run(50);
		expect(s.tv.media.currentTime).toBe(60);
		expect(last(s.events, "mediaStatus")).toMatchObject({ state: "paused", at: 60_000, ack: 3 });

		s.adapter.play({ seq: 4 });
		s.adapter.setRate({ rate: 10, seq: 5 });
		await s.run(50);
		expect(s.tv.media.playbackRate).toBe(3);
		expect(last(s.events, "mediaStatus")).toMatchObject({ state: "playing", ack: 5, rate: 3 });

		// About once a second while playing.
		const before = of(s.events, "mediaStatus").length;
		await s.run(3_000);
		expect(of(s.events, "mediaStatus").length - before).toBeGreaterThanOrEqual(2);

		// Nothing that names a file or a device ever went to the receiver.
		const wire = JSON.stringify([s.tv.toReceiver, s.tv.senderChannel()!.texts]);
		expect(wire).not.toMatch(/Living Room|\.mp4|magnet:|[0-9a-f]{40}/i);

		s.adapter.disconnect({ cast: 1 });
		await s.run(50);
		expect(of(s.events, "sessionEnded")).toEqual([{ type: "sessionEnded", cast: 1 }]);
		expect(s.tv.session!.ended).toBe(1);
		const count = s.events.length;
		await s.run(15_000);
		expect(s.events).toHaveLength(count);
		// Idempotent: a second disconnect with nothing left answers at once, once.
		s.adapter.disconnect({ cast: 1 });
		await s.run(1);
		expect(of(s.events, "sessionEnded")).toHaveLength(2);
		s.adapter.dispose();
	});

	it("a new load gets a URL never used before (the media cache keys on the URL)", async () => {
		const s = await started();
		await loaded(s);
		s.adapter.load({ at: 0, play: true, rate: 1, seq: 2, source: memorySource(FILE.slice(0, 900_000)), format: "mp4" });
		await s.run(500);
		expect(s.tv.served).toHaveLength(2);
		expect(new Set(s.tv.served).size).toBe(2);
		expect(s.tv.media.src).toBe(s.tv.served[1]);
		expect(s.tv.media.opened[1].tail).toEqual(FILE.slice(900_000 - 70_000, 900_000));
		// Statuses of the old load are not reported for the new one.
		expect(last(s.events, "mediaStatus")).toMatchObject({ ack: 2 });
		s.adapter.dispose();
	});
});

describe("CastAdapter: connecting", () => {
	it("repeats hello while the receiver's namespace isn't up (invalid_parameter)", async () => {
		const s = await setup({ launchMs: 2_500 });
		s.adapter.connect({ cast: 7 });
		await s.run(5_000);
		expect(s.tv.session!.rejected.filter((e) => e === "invalid_parameter").length).toBeGreaterThanOrEqual(2);
		expect(of(s.events, "sessionStarted")).toMatchObject([{ cast: 7 }]);
		s.adapter.dispose();
	});

	it("times out when the receiver never answers, and stops the receiver app", async () => {
		const s = await setup({ launchMs: null });
		s.adapter.connect({ cast: 1 });
		await s.run(19_000);
		expect(of(s.events, "sessionFailed")).toEqual([]);
		await s.run(2_000);
		expect(of(s.events, "sessionFailed")).toEqual([{ type: "sessionFailed", reason: "error", cast: 1 }]);
		expect(s.tv.session!.ended).toBe(1);
		await s.run(10_000);
		expect(of(s.events, "sessionEnded")).toEqual([]);
		s.adapter.dispose();
	});

	it("times out when WebRTC never connects", async () => {
		const s = await setup({ connect: false });
		s.adapter.connect({ cast: 1 });
		await s.run(21_000);
		expect(of(s.events, "sessionFailed")).toEqual([{ type: "sessionFailed", reason: "error", cast: 1 }]);
		expect(of(s.events, "sessionStarted")).toEqual([]);
		s.adapter.dispose();
	});

	it("the picker closed is `cancelled`, every other SDK code is `error`", async () => {
		for (const [pick, reason] of [
			["cancel", "cancelled"],
			["session_error", "error"],
		] as const) {
			const s = await setup({ pick });
			s.adapter.connect({ cast: 3 });
			await s.run(50);
			expect(of(s.events, "sessionFailed")).toEqual([{ type: "sessionFailed", reason, cast: 3 }]);
			s.adapter.dispose();
			vi.useRealTimers();
		}
	});

	it("a picker left open fails within the machine's pick time; a connect meanwhile fails at once, never ignored", async () => {
		const s = await setup({ pick: "hang" });
		s.adapter.connect({ cast: 1 });
		await s.run(10);
		s.adapter.connect({ cast: 2 });
		await s.run(10);
		expect(of(s.events, "sessionFailed")).toEqual([{ type: "sessionFailed", reason: "error", cast: 2 }]);
		await s.run(REQUEST_TIMEOUT_MS);
		expect(of(s.events, "sessionFailed")).toEqual([
			{ type: "sessionFailed", reason: "error", cast: 2 },
			{ type: "sessionFailed", reason: "error", cast: 1 },
		]);
		expect(REQUEST_TIMEOUT_MS).toBeLessThanOrEqual(60_000);
		s.adapter.dispose();
	});

	it("disconnect while the picker is open: sessionEnded at once, the session it starts later is ended silently", async () => {
		const s = await setup();
		s.adapter.connect({ cast: 1 });
		s.adapter.disconnect({ cast: 1 });
		await s.run(1);
		expect(s.events.slice(1)).toEqual([{ type: "sessionEnded", cast: 1 }]);
		await s.run(5_000);
		// The picker then picked a device: that session was ended, and nothing was said about it.
		expect(s.tv.session!.ended).toBe(1);
		expect(s.events.slice(1)).toEqual([{ type: "sessionEnded", cast: 1 }]);
		s.adapter.dispose();
	});

	for (const [label, hello] of [
		["a newer one", { t: "hello", v: PROTOCOL_VERSION + 1, audioTracks: true }],
		["protocol 1 (no audioTracks)", { t: "hello", v: 1 }],
	] as const) {
		it(`a ready receiver speaking another protocol version (${label}) fails at once, before any offer`, async () => {
			const s = await setup({ toSender: (m) => (JSON.parse(m).t === "hello" ? JSON.stringify(hello) : m) });
			s.adapter.connect({ cast: 1 });
			// Picker 10 ms, hello there and back about 2 ms: the answer is judged as soon as it comes.
			await s.run(25);
			expect(of(s.events, "sessionFailed")).toEqual([{ type: "sessionFailed", reason: "error", cast: 1 }]);
			expect(s.tv.toReceiver.map((m) => JSON.parse(m.message).t)).not.toContain("offer");
			expect(s.tv.net.offers.size).toBe(0);
			expect(s.tv.session!.ended).toBe(1);
			await s.run(1_000);
			expect(of(s.events, "sessionStarted")).toEqual([]);
			s.adapter.dispose();
		});
	}


	it("without the SDK, connect and rejoin fail with an event", async () => {
		vi.useFakeTimers();
		const adapter = createCastAdapter({ appId: null, env: null });
		const events: AdapterEvent[] = [];
		adapter.subscribe((e) => events.push(e));
		adapter.connect({ cast: 4 });
		adapter.rejoin({ cast: 4 });
		adapter.disconnect({ cast: 4 });
		await vi.advanceTimersByTimeAsync(1);
		expect(events).toEqual([
			{ type: "sessionFailed", reason: "error", cast: 4 },
			{ type: "sessionFailed", reason: "error", cast: 4 },
			{ type: "sessionEnded", cast: 4 },
		]);
		adapter.dispose();
	});
});

describe("CastAdapter: losing the receiver", () => {
	it("the TV ends the session (Chrome's Cast menu, another sender): sessionEnded", async () => {
		const s = await started();
		await loaded(s);
		s.tv.session!.endSession(true);
		await s.run(50);
		expect(of(s.events, "sessionEnded")).toEqual([{ type: "sessionEnded", cast: 1 }]);
		expect(of(s.events, "receiverGone")).toEqual([]);
		s.adapter.dispose();
	});

	it("the data channel closes: receiverGone; rejoin brings a new channel over the same session", async () => {
		const s = await started();
		await loaded(s);
		s.tv.receiverChannel()!.close();
		await s.run(50);
		expect(of(s.events, "receiverGone")).toEqual([]);
		await s.run(GONE_GRACE_MS);
		expect(of(s.events, "receiverGone")).toEqual([{ type: "receiverGone", cast: 1 }]);
		// Nothing more from that link.
		const count = s.events.length;
		await s.run(5_000);
		expect(s.events).toHaveLength(count);

		s.adapter.rejoin({ cast: 1 });
		await s.run(200);
		expect(of(s.events, "sessionStarted")).toHaveLength(2);
		expect(s.tv.context.requests).toBe(1); // no picker
		await loaded(s);
		expect(last(s.events, "mediaStatus")).toMatchObject({ state: "playing", cast: 1 });
		s.adapter.dispose();
	});

	it("the receiver goes silent: receiverGone after the silence limit", async () => {
		const s = await started();
		await loaded(s);
		s.tv.receiverChannel()!.held = true;
		await s.run(SILENCE_MS - 2_000);
		expect(of(s.events, "receiverGone")).toEqual([]);
		await s.run(4_000 + GONE_GRACE_MS);
		expect(of(s.events, "receiverGone")).toEqual([{ type: "receiverGone", cast: 1 }]);
		s.adapter.dispose();
	});

	it("after receiverGone, the session ending says nothing more; a rejoin then fails", async () => {
		const s = await started();
		s.tv.receiverChannel()!.close();
		await s.run(GONE_GRACE_MS + 50);
		expect(of(s.events, "receiverGone")).toHaveLength(1);
		s.tv.session!.endSession(true);
		await s.run(50);
		expect(of(s.events, "sessionEnded")).toEqual([]);
		s.adapter.rejoin({ cast: 1 });
		await s.run(10);
		expect(of(s.events, "sessionFailed")).toEqual([{ type: "sessionFailed", reason: "error", cast: 1 }]);
		s.adapter.dispose();
	});

	it("the receiver left alone stops its app (lost data channel, nobody rejoins)", async () => {
		const s = await started();
		s.tv.senderChannel()!.close();
		await s.run(31_000);
		expect(s.tv.stopped).toBe(1);
		expect(s.tv.screen).toContain("lost");
		s.adapter.dispose();
	});

	it("disconnect reports the end even if the SDK never does", async () => {
		const s = await started();
		s.tv.session!.endSession = () => {};
		s.adapter.disconnect({ cast: 1 });
		await s.run(END_FALLBACK_MS + 10);
		expect(of(s.events, "sessionEnded")).toEqual([{ type: "sessionEnded", cast: 1 }]);
		s.adapter.dispose();
	});
});

describe("CastAdapter: loads that fail, and what the receiver says", () => {
	it("maps the receiver's media errors", async () => {
		const s = await started();
		s.tv.media.failWith = 4;
		await loaded(s);
		expect(of(s.events, "loadFailed")).toEqual([{ type: "loadFailed", reason: "unsupported", cast: 1 }]);
		expect(s.tv.screen.at(-1)).toBe("unsupported");
		// A decode error before the first frame is the TV not handling the file's codecs: also unsupported.
		s.tv.media.failWith = 3;
		await loaded(s);
		expect(of(s.events, "loadFailed").at(-1)).toEqual({ type: "loadFailed", reason: "unsupported", cast: 1 });
		s.tv.media.failWith = 2;
		await loaded(s);
		expect(of(s.events, "loadFailed").at(-1)).toEqual({ type: "loadFailed", reason: "error", cast: 1 });
		s.adapter.dispose();
	});

	it("a load without a connection, or of a format that can't be cast, fails with an event", async () => {
		const s = await setup();
		s.adapter.load({ at: 0, play: true, rate: 1, seq: 1, source: memorySource(FILE), format: "mp4" });
		await s.run(1);
		expect(of(s.events, "loadFailed")).toMatchObject([{ reason: "error" }]);
		s.adapter.dispose();
		const t = await started();
		t.adapter.load({ at: 0, play: true, rate: 1, seq: 1, source: memorySource(FILE), format: "exe" as never });
		await t.run(1);
		expect(of(t.events, "loadFailed")).toEqual([{ type: "loadFailed", reason: "unsupported", cast: 1 }]);
		t.adapter.dispose();
	});

	it("drops malformed, oversized and stale messages from the receiver", async () => {
		const s = await started();
		await loaded(s);
		const count = of(s.events, "mediaStatus").length;
		s.tv.media.pause();
		s.tv.receiverChannel()!.held = false;
		const rx = s.tv.receiverChannel()!;
		// Signalling junk on the namespace.
		for (const junk of ["", "{", "[]", JSON.stringify({ t: "answer", rtc: 1, sdp: "v=0", x: 1 }), "x".repeat(70_000)]) s.tv.session!.deliver(junk);
		// Data-channel junk: another load, wrong types, unknown fields, binary from the receiver.
		rx.send(JSON.stringify({ t: "status", id: 99, state: "ended", at: 0, duration: null, ack: 9, rate: 1 }));
		rx.send(JSON.stringify({ t: "status", id: 1, state: "ended", at: -5, duration: null, ack: 9, rate: 1 }));
		rx.send(JSON.stringify({ t: "status", id: 1, state: "ended", at: 0, duration: null, ack: 9, rate: 1, name: "x" }));
		rx.send(JSON.stringify({ t: "failed", id: 1, code: "boom" }));
		rx.send(new Uint8Array([0, 0, 0, 1, 2, 3]));
		await s.run(20);
		const after = of(s.events, "mediaStatus").slice(count);
		expect(after.every((e) => e.state !== "ended")).toBe(true);
		expect(of(s.events, "loadFailed")).toEqual([]);
		expect(of(s.events, "sessionStarted")).toHaveLength(1);
		s.adapter.dispose();
	});

	it("dispose ends the session and says nothing more", async () => {
		const s = await started();
		await loaded(s);
		const count = s.events.length;
		s.adapter.dispose();
		await s.run(20_000);
		expect(s.events).toHaveLength(count);
		expect(s.tv.session!.ended).toBe(1);
	});
});

describe("CastAdapter: review cases", () => {
	it("a rejoin during the lost channel's grace goes through (the machine's status timer can beat ours)", async () => {
		const s = await started();
		await loaded(s);
		s.tv.receiverChannel()!.close();
		await s.run(GONE_GRACE_MS / 2);
		s.adapter.rejoin({ cast: 1 });
		await s.run(500);
		expect(of(s.events, "sessionFailed")).toEqual([]);
		expect(of(s.events, "receiverGone")).toEqual([]);
		expect(of(s.events, "sessionStarted")).toHaveLength(2);
		expect(s.tv.context.requests).toBe(1);
		// Silent receiver, rejoin before our own watchdog says anything.
		s.tv.receiverChannel()!.held = true;
		await s.run(SILENCE_MS - 3_000);
		s.adapter.rejoin({ cast: 1 });
		await s.run(500);
		expect(of(s.events, "sessionStarted")).toHaveLength(3);
		expect(of(s.events, "sessionFailed")).toEqual([]);
		s.adapter.dispose();
	});

	it("the silence limits fit under the machine's 10 s status timer, grace included", () => {
		expect(SILENCE_MS + GONE_GRACE_MS).toBeLessThan(STATUS_TIMEOUT_MS);
		expect(RECEIVER_SILENCE_MS).toBeLessThan(STATUS_TIMEOUT_MS);
		expect(REQUEST_TIMEOUT_MS).toBeLessThan(PICK_TIMEOUT_MS);
	});

	it("drops answers and candidates of another attempt (rtc)", async () => {
		const s = await setup({ connect: false });
		s.adapter.connect({ cast: 1 });
		await s.run(100);
		const offerer = s.tv.net.all[0] as FakePeerConnection;
		expect(offerer.remoteDescriptions).toBe(1);
		const rtc = Number(JSON.parse(s.tv.toReceiver.find((m) => JSON.parse(m.message).t === "offer")!.message).rtc);
		const answer = (n: number) => JSON.stringify({ t: "answer", rtc: n, sdp: "v=0\r\no=- answer 2 IN IP4 127.0.0.1\r\n" });
		const cand = (n: number) => JSON.stringify({ t: "cand", rtc: n, c: { candidate: "candidate:9 1 udp 1 x.local 9 typ host", sdpMid: "0", sdpMLineIndex: 0 } });
		const candidates = offerer.remoteCandidates.length;
		s.tv.session!.deliver(answer(rtc + 1));
		s.tv.session!.deliver(cand(rtc + 1));
		await s.run(10);
		expect(offerer.remoteDescriptions).toBe(1);
		expect(offerer.remoteCandidates).toHaveLength(candidates);
		s.tv.session!.deliver(cand(rtc));
		await s.run(10);
		expect(offerer.remoteCandidates).toHaveLength(candidates + 1);
		s.adapter.dispose();
	});

	it("disconnect while already ending: one sessionEnded, the session ended once", async () => {
		const s = await started();
		const session = s.tv.session!;
		let ends = 0;
		const end = session.endSession.bind(session);
		session.endSession = (stop: boolean) => {
			ends++;
			end(stop);
		};
		s.adapter.disconnect();
		s.adapter.disconnect();
		await s.run(1);
		s.adapter.disconnect();
		await s.run(END_FALLBACK_MS + 100);
		expect(of(s.events, "sessionEnded")).toEqual([{ type: "sessionEnded", cast: 1 }]);
		expect(ends).toBe(1);
		s.adapter.dispose();
	});

	it("a load with no connection fails for the cast the machine is on", async () => {
		const s = await setup({ pick: "cancel" });
		s.adapter.connect({ cast: 1 });
		await s.run(50);
		s.adapter.connect({ cast: 5 });
		await s.run(50);
		s.adapter.load({ at: 0, play: true, rate: 1, seq: 1, source: memorySource(FILE), format: "mp4" });
		await s.run(1);
		expect(of(s.events, "loadFailed")).toEqual([{ type: "loadFailed", reason: "error", cast: 5 }]);
		s.adapter.dispose();
	});

	it("the receiver gives a silent sender up (its watchdog) and says so on the TV", async () => {
		const s = await started();
		await loaded(s);
		s.tv.senderChannel()!.held = true;
		await s.run(RECEIVER_SILENCE_MS - 1_500);
		expect(s.tv.screen).not.toContain("lost");
		await s.run(2_500);
		expect(s.tv.screen.at(-1)).toBe("lost");
		s.adapter.dispose();
	});
});
