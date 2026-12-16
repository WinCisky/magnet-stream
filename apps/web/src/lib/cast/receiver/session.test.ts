import { afterEach, describe, expect, it, vi } from "vitest";
import { encode } from "../protocol";
import { FakeChannel, FakeMedia, fakeNetwork, type FakePeerConnection } from "../test-fakes";
import { createReceiverSession, type ScreenState } from "./session";

const SDP = "v=0\r\no=- pc1 2 IN IP4 127.0.0.1\r\n";

function receiver() {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
	const net = fakeNetwork();
	const sent: { to: string; text: string }[] = [];
	const screen: ScreenState[] = [];
	let stopped = 0;
	const media = new FakeMedia(new Map());
	const session = createReceiverSession({
		sendSignal: (to, text) => sent.push({ to, text }),
		createPeerConnection: net.create,
		media,
		serve: async () => ({ url: "/stream/x/1", stop: () => {} }),
		show: (s) => screen.push(s),
		stop: () => stopped++,
	});
	// An offerer for the receiver to answer (the sender's side).
	const offerer = net.create({}) as unknown as FakePeerConnection;
	offerer.createDataChannel("bytes");
	return { session, net, sent, screen, media, offerer, stopped: () => stopped, run: (ms: number) => vi.advanceTimersByTimeAsync(ms) };
}

afterEach(() => vi.useRealTimers());

describe("receiver session", () => {
	it("answers only the sender that said hello last", async () => {
		const r = receiver();
		await r.offerer.createOffer();
		r.session.onSignal(encode({ t: "offer", rtc: 1, sdp: SDP }), "stranger");
		await r.run(10);
		expect(r.net.all).toHaveLength(1); // no answering connection made
		r.session.onSignal(encode({ t: "hello", v: 1 }), "sender-a");
		expect(r.sent).toEqual([{ to: "sender-a", text: encode({ t: "hello", v: 1 }) }]);
		r.session.onSignal(encode({ t: "offer", rtc: 1, sdp: SDP }), "sender-b");
		await r.run(10);
		expect(r.net.all).toHaveLength(1);
		r.session.onSignal(encode({ t: "offer", rtc: 1, sdp: SDP }), "sender-a");
		await r.run(10);
		expect(r.net.all).toHaveLength(2);
		expect(r.sent.some((m) => m.to === "sender-a" && JSON.parse(m.text).t === "answer")).toBe(true);
		r.session.dispose();
	});

	it("drops invalid signals and bad sender ids", async () => {
		const r = receiver();
		for (const raw of [undefined, 5, "{", encode({ t: "hello", v: 1 }) + " ".repeat(20_000), JSON.stringify({ t: "hello", v: 1, x: 1 })]) r.session.onSignal(raw, "sender-a");
		for (const id of [undefined, "", 42, "x".repeat(300)]) r.session.onSignal(encode({ t: "hello", v: 1 }), id);
		expect(r.sent).toEqual([]);
		r.session.dispose();
	});

	it("closes a data channel with another label", async () => {
		const r = receiver();
		r.session.onSignal(encode({ t: "hello", v: 1 }), "s");
		await r.offerer.createOffer();
		r.session.onSignal(encode({ t: "offer", rtc: 1, sdp: SDP }), "s");
		await r.run(10);
		const answerer = r.net.all[1];
		const other = new FakeChannel("other");
		answerer.dispatch("datachannel", { channel: other });
		expect(other.readyState).toBe("closed");
		r.session.dispose();
	});

	it("stops the app when no sender connects within a minute, and on bye", async () => {
		const r = receiver();
		expect(r.screen).toEqual(["ready"]);
		await r.run(59_000);
		expect(r.stopped()).toBe(0);
		await r.run(2_000);
		expect(r.stopped()).toBe(1);
		expect(r.screen.at(-1)).toBe("stopped");

		const s = receiver();
		s.session.onSignal(encode({ t: "hello", v: 1 }), "a");
		s.session.onSignal(encode({ t: "bye" }), "someone-else");
		expect(s.stopped()).toBe(0);
		s.session.onSignal(encode({ t: "bye" }), "a");
		expect(s.stopped()).toBe(1);
	});
});

/** A receiver with its data channel open to an in-memory sender; `serve` may be held back. */
async function connected(serve?: Parameters<typeof createReceiverSession>[0]["serve"]) {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
	const net = fakeNetwork();
	const sent: { to: string; text: string }[] = [];
	const media = new FakeMedia(new Map());
	const calls = { play: 0, pause: 0 };
	const play = media.play.bind(media);
	const pause = media.pause.bind(media);
	media.play = () => (calls.play++, play());
	media.pause = () => (calls.pause++, pause());
	let n = 0;
	const stopped: string[] = [];
	const session = createReceiverSession({
		sendSignal: (to, text) => sent.push({ to, text }),
		createPeerConnection: net.create,
		media,
		serve:
			serve ??
			(async () => {
				const url = `/stream/x/${++n}`;
				return { url, stop: () => stopped.push(url) };
			}),
		show: () => {},
		stop: () => {},
	});
	const offerer = net.create({}) as unknown as FakePeerConnection;
	const channel = offerer.createDataChannel("bytes");
	const offer = await offerer.createOffer();
	session.onSignal(encode({ t: "hello", v: 1 }), "A");
	session.onSignal(encode({ t: "offer", rtc: 1, sdp: offer.sdp }), "A");
	await vi.advanceTimersByTimeAsync(10);
	const answer = sent.map((m) => JSON.parse(m.text)).find((m) => m.t === "answer");
	await offerer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
	await vi.advanceTimersByTimeAsync(20);
	expect(channel.readyState).toBe("open");
	const texts: { t: string; [k: string]: unknown }[] = [];
	channel.addEventListener("message", (e: { data: unknown }) => typeof e.data === "string" && texts.push(JSON.parse(e.data)));
	const send = (m: unknown) => channel.send(JSON.stringify(m));
	const statuses = () => texts.filter((m) => m.t === "status");
	return { session, media, calls, send, texts, statuses, sent, stopped, run: (ms: number) => vi.advanceTimersByTimeAsync(ms) };
}

const load = (id: number, at = 0, seq = id) => ({ t: "load", id, size: 1_000_000, format: "mp4", at, rate: 1, play: true, seq });

describe("receiver session: loads and commands", () => {
	it("reports a media error at once: no support or a decode error before the first frame is `unsupported`, later a decode error is `decode`", async () => {
		const failures = async (code: number, firstFrame: boolean) => {
			const r = await connected();
			r.send(load(1));
			await r.run(10);
			if (firstFrame) {
				r.media.readyState = 4;
				r.media.dispatch("loadeddata");
			}
			r.media.error = { code };
			r.media.dispatch("error");
			await r.run(10);
			const failed = r.texts.filter((m) => m.t === "failed");
			r.session.dispose();
			return failed;
		};
		expect(await failures(4, false)).toEqual([{ t: "failed", id: 1, code: "unsupported" }]);
		expect(await failures(3, false)).toEqual([{ t: "failed", id: 1, code: "unsupported" }]);
		expect(await failures(3, true)).toEqual([{ t: "failed", id: 1, code: "decode" }]);
		expect(await failures(2, false)).toEqual([{ t: "failed", id: 1, code: "network" }]);
	});

	it("ignores commands for another load", async () => {
		const r = await connected();
		r.send(load(1));
		await r.run(10);
		expect(r.calls.play).toBe(1);
		r.send({ t: "pause", id: 2, seq: 9 });
		r.send({ t: "play", id: 2, seq: 10 });
		r.send({ t: "seek", id: 2, at: 50_000, seq: 11 });
		r.send({ t: "rate", id: 2, rate: 2, seq: 12 });
		await r.run(10);
		expect(r.calls).toEqual({ play: 1, pause: 0 });
		expect(r.media.playbackRate).toBe(1);
		expect(r.statuses().every((m) => m.ack === 1)).toBe(true);
		r.send({ t: "pause", id: 1, seq: 13 });
		await r.run(10);
		expect(r.calls.pause).toBe(1);
		expect(r.statuses().at(-1)).toMatchObject({ id: 1, ack: 13 });
		r.session.dispose();
	});

	it("a serve() that resolves after a newer load is stopped, the newer one keeps the element", async () => {
		const pending: ((v: { url: string; stop(): void }) => void)[] = [];
		const stopped: string[] = [];
		const r = await connected(
			() =>
				new Promise((resolve) => {
					pending.push(resolve);
				}),
		);
		r.send(load(1));
		await r.run(10);
		r.send(load(2));
		await r.run(10);
		expect(pending).toHaveLength(2);
		pending[1]({ url: "/stream/x/2", stop: () => stopped.push("2") });
		await r.run(1);
		pending[0]({ url: "/stream/x/1", stop: () => stopped.push("1") });
		await r.run(1);
		expect(stopped).toEqual(["1"]);
		expect(r.media.src).toBe("/stream/x/2");
		r.session.dispose();
	});

	it("a seek before the media loads moves the start (fragment, status) and the element is put there", async () => {
		let resolveServe: (v: { url: string; stop(): void }) => void = () => {};
		const r = await connected(() => new Promise((resolve) => (resolveServe = resolve)));
		r.send(load(1, 5_000));
		await r.run(10);
		r.send({ t: "seek", id: 1, at: 20_000, seq: 2 });
		await r.run(10);
		expect(r.statuses().at(-1)).toMatchObject({ state: "loading", at: 20_000, ack: 2 });
		resolveServe({ url: "/stream/x/1", stop: () => {} });
		await r.run(1);
		expect(r.media.src).toBe("/stream/x/1#t=20");
		r.session.dispose();
	});

	it("answers and candidates go to the sender that made the offer, even if another said hello since", async () => {
		const r = receiver();
		await r.offerer.createOffer();
		r.session.onSignal(encode({ t: "hello", v: 1 }), "A");
		r.session.onSignal(encode({ t: "offer", rtc: 1, sdp: SDP }), "A");
		r.session.onSignal(encode({ t: "hello", v: 1 }), "B");
		await r.run(20);
		const sentTo = r.sent.map((m) => ({ to: m.to, t: JSON.parse(m.text).t }));
		expect(sentTo.filter((m) => m.t === "answer" || m.t === "cand").every((m) => m.to === "A")).toBe(true);
		expect(sentTo.some((m) => m.t === "cand")).toBe(true);
		expect(sentTo.filter((m) => m.t === "hello").map((m) => m.to)).toEqual(["A", "B"]);
		r.session.dispose();
	});

	it("drops candidates for another attempt (rtc)", async () => {
		const r = receiver();
		await r.offerer.createOffer();
		r.session.onSignal(encode({ t: "hello", v: 1 }), "A");
		r.session.onSignal(encode({ t: "offer", rtc: 3, sdp: SDP }), "A");
		await r.run(10);
		const answerer = r.net.all[1];
		const cand = (rtc: number) => encode({ t: "cand", rtc, c: { candidate: "candidate:1 1 udp 1 x.local 9 typ host", sdpMid: "0", sdpMLineIndex: 0 } });
		r.session.onSignal(cand(4), "A");
		await r.run(1);
		expect(answerer.remoteCandidates).toHaveLength(0);
		r.session.onSignal(cand(3), "A");
		await r.run(1);
		expect(answerer.remoteCandidates).toHaveLength(1);
		r.session.dispose();
	});
});
