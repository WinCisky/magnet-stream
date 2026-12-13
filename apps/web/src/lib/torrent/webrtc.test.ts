// WebRTC peers on the page side (M5-03): the ICE server setting, which
// pages may use loopback `ws:` trackers, the worker's provider that asks
// the page for connections, and the page's host of RTCPeerConnections
// (with a fake RTCPeerConnection: Node has none).

import { afterEach, describe, expect, it, vi } from "vitest";
import astroConfig from "../../../astro.config.mjs";
import { BridgedRtcProvider, MAX_BRIDGED, SDP_TIMEOUT_MS } from "./rtc-bridge";
import { GATHER_TIMEOUT_MS, MAX_RTC_CONNECTIONS, RtcHost, SETUP_TIMEOUT_MS } from "./rtc-host";
import type { PageMessage, WorkerMessage } from "./session-protocol";
import { DEFAULT_ICE_SERVERS, allowLocalTrackers, resolveIceServers } from "./webrtc-config";

const sdp = (tag: string) => ["v=0", "o=- 1 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "c=IN IP4 0.0.0.0", `a=ice-ufrag:${tag}`, "a=sctp-port:5000", ""].join("\r\n");
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("PUBLIC_WEBRTC_ICE_SERVERS", () => {
	it("unset: one public STUN server; none; off", () => {
		expect(resolveIceServers(undefined)).toEqual(DEFAULT_ICE_SERVERS);
		expect(resolveIceServers(" ")).toEqual(DEFAULT_ICE_SERVERS);
		expect(DEFAULT_ICE_SERVERS.every((u) => u.startsWith("stun:"))).toBe(true);
		expect(resolveIceServers("none")).toEqual([]);
		expect(resolveIceServers("off")).toBeNull();
	});

	it("takes stun:/stuns: URLs only: no TURN, no credentials", () => {
		expect(resolveIceServers("stun:stun.example.org:3478, stuns:stun.example.net")).toEqual(["stun:stun.example.org:3478", "stuns:stun.example.net"]);
		for (const bad of ["turn:turn.example.org", "turns:user:pass@turn.example.org", "stun:user@stun.example.org", "https://stun.example.org", "stun:x:99999", "stun:a,stun:b,stun:c,stun:d,stun:e"]) {
			expect(() => resolveIceServers(bad)).toThrow(/PUBLIC_WEBRTC_ICE_SERVERS/);
		}
	});

	it("an invalid value fails the build", () => {
		const plugin = (astroConfig.vite?.plugins ?? []).flat().find((p) => p && typeof p === "object" && "name" in p && p.name === "magnet-stream:default-gateway") as
			| { configResolved: (c: { env: Record<string, string> }) => void }
			| undefined;
		expect(plugin).toBeDefined();
		expect(() => plugin!.configResolved({ env: { PUBLIC_WEBRTC_ICE_SERVERS: "turn:t.example.org" } })).toThrow(/invalid gateway configuration: PUBLIC_WEBRTC_ICE_SERVERS/);
		expect(() => plugin!.configResolved({ env: { PUBLIC_WEBRTC_ICE_SERVERS: "none" } })).not.toThrow();
	});
});

describe("loopback trackers", () => {
	it("only from an http page on loopback; an https page contacts wss: trackers only", () => {
		expect(allowLocalTrackers("http://localhost:4321")).toBe(true);
		expect(allowLocalTrackers("http://127.0.0.1:8080")).toBe(true);
		expect(allowLocalTrackers("https://localhost:4321")).toBe(false);
		expect(allowLocalTrackers("https://magnet.example.org")).toBe(false);
		expect(allowLocalTrackers("http://192.168.1.10:4321")).toBe(false);
		expect(allowLocalTrackers("null")).toBe(false);
	});
});

class FakeChannel {
	closed = false;
	send() {}
	close() {
		this.closed = true;
	}
	addEventListener() {}
}

describe("the worker's provider (rtc-bridge)", () => {
	function setup() {
		const sent: Extract<WorkerMessage, { type: `rtc-${string}` }>[] = [];
		const provider = new BridgedRtcProvider((m) => sent.push(m));
		return { sent, provider };
	}

	it("asks the page for an offer, hands over its SDP, the answer and the channel, and closes it", async () => {
		const { sent, provider } = setup();
		const pending = provider.offer();
		const id = sent[0].rtc;
		expect(sent).toEqual([{ type: "rtc-create", rtc: id }]);
		const channel = new FakeChannel();
		// The channel comes first (transferred as the page creates it), the SDP once gathered.
		provider.handle({ type: "rtc-channel", rtc: id, channel: channel as unknown as RTCDataChannel });
		provider.handle({ type: "rtc-local", rtc: id, sdp: sdp("a") });
		const offer = await pending;
		expect(offer.sdp).toBe(sdp("a"));
		expect(await offer.channel).toBe(channel);
		offer.accept(sdp("b"));
		expect(sent.at(-1)).toEqual({ type: "rtc-remote", rtc: id, sdp: sdp("b") });
		offer.close();
		expect(sent.at(-1)).toEqual({ type: "rtc-close", rtc: id });
		expect(channel.closed).toBe(true);
		// Late or foreign channels are closed, never used.
		const stray = new FakeChannel();
		provider.handle({ type: "rtc-channel", rtc: id, channel: stray as unknown as RTCDataChannel });
		expect(stray.closed).toBe(true);
	});

	it("asks the page to answer a peer's offer; a failure rejects it", async () => {
		const { sent, provider } = setup();
		const pending = provider.answer(sdp("remote"));
		const id = sent[0].rtc;
		expect(sent).toEqual([{ type: "rtc-create", rtc: id, offer: sdp("remote") }]);
		provider.handle({ type: "rtc-failed", rtc: id });
		await expect(pending).rejects.toThrow(/failed/);
		expect(sent.at(-1)).toEqual({ type: "rtc-close", rtc: id });
	});

	it("never reuses an id across sessions: a late reply for an earlier session's connection is not taken", async () => {
		const first = setup();
		void first.provider.offer().catch(() => {});
		const old = first.sent[0].rtc;
		// The session ends while the page is still gathering for `old`.
		first.provider.closeAll();
		const second = setup();
		const pending = second.provider.offer();
		const id = second.sent[0].rtc;
		expect(id).not.toBe(old);
		// The page's reply for the old connection crosses our rtc-close: ignored, its channel closed.
		const stale = new FakeChannel();
		second.provider.handle({ type: "rtc-channel", rtc: old, channel: stale as unknown as RTCDataChannel });
		second.provider.handle({ type: "rtc-local", rtc: old, sdp: sdp("stale") });
		expect(stale.closed).toBe(true);
		second.provider.handle({ type: "rtc-local", rtc: id, sdp: sdp("fresh") });
		expect((await pending).sdp).toBe(sdp("fresh"));
		second.provider.closeAll();
	});

	it("frees the slot of a connection the page never answers (IMP-02); 16 silent ones do not block the 17th", async () => {
		vi.useFakeTimers();
		try {
			const { sent, provider } = setup();
			const silent = Array.from({ length: MAX_BRIDGED }, () => provider.offer());
			for (const p of silent) p.catch(() => {});
			await expect(provider.offer()).rejects.toThrow(/too many/);
			// Just before the timeout, still held.
			await vi.advanceTimersByTimeAsync(SDP_TIMEOUT_MS - 1);
			expect(sent.filter((m) => m.type === "rtc-close")).toHaveLength(0);
			await vi.advanceTimersByTimeAsync(1);
			for (const p of silent) await expect(p).rejects.toThrow(/timeout/);
			// The page is told to drop each one.
			expect(sent.filter((m) => m.type === "rtc-close")).toHaveLength(MAX_BRIDGED);
			// Room again: a page that answers in time is not timed out.
			const pending = provider.offer();
			const id = sent.at(-1)!.rtc;
			provider.handle({ type: "rtc-local", rtc: id, sdp: sdp("late-ok") });
			const offer = await pending;
			await vi.advanceTimersByTimeAsync(SDP_TIMEOUT_MS * 2);
			expect(sent.at(-1)).toEqual({ type: "rtc-create", rtc: id });
			offer.close();
			expect(sent.at(-1)).toEqual({ type: "rtc-close", rtc: id });
		} finally {
			vi.useRealTimers();
		}
	});

	it("takes the timeout as an option, and clears it when the slot closes first", async () => {
		vi.useFakeTimers();
		try {
			const sent: Extract<WorkerMessage, { type: `rtc-${string}` }>[] = [];
			const provider = new BridgedRtcProvider((m) => sent.push(m), { sdpTimeoutMs: 100 });
			const a = provider.answer(sdp("remote"));
			a.catch(() => {});
			await vi.advanceTimersByTimeAsync(100);
			await expect(a).rejects.toThrow(/timeout/);
			const b = provider.offer();
			b.catch(() => {});
			provider.closeAll();
			const closes = sent.filter((m) => m.type === "rtc-close").length;
			await vi.advanceTimersByTimeAsync(1_000);
			// No second rtc-close from a stale timer.
			expect(sent.filter((m) => m.type === "rtc-close")).toHaveLength(closes);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("bounds the connections it asks for", async () => {
		const { sent, provider } = setup();
		for (let i = 0; i < MAX_BRIDGED; i++) void provider.offer().catch(() => {});
		await expect(provider.offer()).rejects.toThrow(/too many/);
		expect(sent).toHaveLength(MAX_BRIDGED);
		provider.closeAll();
		expect(sent.filter((m) => m.type === "rtc-close")).toHaveLength(MAX_BRIDGED);
	});
});

type Listener = (event: unknown) => void;

/** Just enough RTCPeerConnection for the host. */
class FakePc {
	static made: FakePc[] = [];
	config: RTCConfiguration;
	iceGatheringState = "new";
	connectionState = "new";
	localDescription: { sdp: string } | null = null;
	remote: { type: string; sdp: string } | undefined;
	closed = false;
	channels: FakeChannel[] = [];
	private readonly listeners = new Map<string, Listener[]>();
	constructor(config: RTCConfiguration) {
		this.config = config;
		FakePc.made.push(this);
	}
	addEventListener(type: string, fn: Listener) {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
	}
	removeEventListener() {}
	emit(type: string, event?: unknown) {
		for (const fn of this.listeners.get(type) ?? []) fn(event);
	}
	createDataChannel() {
		const c = new FakeChannel();
		this.channels.push(c);
		return c;
	}
	async createOffer() {
		return { type: "offer", sdp: sdp("local") };
	}
	async createAnswer() {
		return { type: "answer", sdp: sdp("local") };
	}
	async setLocalDescription(d: { sdp: string }) {
		this.localDescription = d;
		this.iceGatheringState = "complete";
	}
	async setRemoteDescription(d: { type: string; sdp: string }) {
		this.remote = d;
	}
	close() {
		this.closed = true;
	}
}

describe("the page's RTCPeerConnections (rtc-host)", () => {
	afterEach(() => {
		FakePc.made = [];
		vi.useRealTimers();
	});

	function setup(ice: readonly string[] = ["stun:stun.example.org"]) {
		const posted: { msg: Extract<PageMessage, { type: `rtc-${string}` }>; transfer?: Transferable[] }[] = [];
		const host = new RtcHost({ iceServers: ice, post: (msg, transfer) => posted.push({ msg, transfer }), create: (c) => new FakePc(c) as unknown as RTCPeerConnection });
		return { posted, host };
	}

	it("makes an offer: the channel is transferred at once, the SDP once gathered, then the remote's answer", async () => {
		const { posted, host } = setup();
		host.handle({ type: "rtc-create", rtc: 7 });
		const pc = FakePc.made[0];
		expect(pc.config).toEqual({ iceServers: [{ urls: ["stun:stun.example.org"] }] });
		// Synchronously, in the creating task: the only moment it can be transferred.
		expect(posted[0].msg).toMatchObject({ type: "rtc-channel", rtc: 7 });
		expect(posted[0].transfer).toEqual([pc.channels[0]]);
		await tick();
		expect(posted[1].msg).toEqual({ type: "rtc-local", rtc: 7, sdp: sdp("local") });
		host.handle({ type: "rtc-remote", rtc: 7, sdp: sdp("remote") });
		await tick();
		expect(pc.remote).toEqual({ type: "answer", sdp: sdp("remote") });
		// A second answer is ignored.
		host.handle({ type: "rtc-remote", rtc: 7, sdp: sdp("again") });
		await tick();
		expect(pc.remote?.sdp).toBe(sdp("remote"));
		host.handle({ type: "rtc-close", rtc: 7 });
		expect(pc.closed).toBe(true);
		expect(host.size).toBe(0);
	});

	it("answers a peer's offer and transfers the channel it opens; no ICE server with `none`", async () => {
		const { posted, host } = setup([]);
		host.handle({ type: "rtc-create", rtc: 3, offer: sdp("remote") });
		const pc = FakePc.made[0];
		expect(pc.config).toEqual({ iceServers: [] });
		await tick();
		expect(pc.remote).toEqual({ type: "offer", sdp: sdp("remote") });
		expect(posted[0].msg).toEqual({ type: "rtc-local", rtc: 3, sdp: sdp("local") });
		const channel = new FakeChannel();
		pc.emit("datachannel", { channel });
		expect(posted[1]).toMatchObject({ msg: { type: "rtc-channel", rtc: 3, channel }, transfer: [channel] });
		// A second channel from the same peer is closed.
		const extra = new FakeChannel();
		pc.emit("datachannel", { channel: extra });
		expect(extra.closed).toBe(true);
		host.close();
		expect(pc.closed).toBe(true);
	});

	it("refuses beyond its bound, bad SDPs, and connections that fail or never come up", async () => {
		vi.useFakeTimers();
		const { posted, host } = setup();
		for (let i = 1; i <= MAX_RTC_CONNECTIONS; i++) host.handle({ type: "rtc-create", rtc: i });
		host.handle({ type: "rtc-create", rtc: 99 });
		expect(posted.at(-1)?.msg).toEqual({ type: "rtc-failed", rtc: 99 });
		expect(host.size).toBe(MAX_RTC_CONNECTIONS);
		// A failed connection is closed and reported.
		FakePc.made[0].connectionState = "failed";
		FakePc.made[0].emit("connectionstatechange");
		expect(FakePc.made[0].closed).toBe(true);
		expect(posted.at(-1)?.msg).toEqual({ type: "rtc-failed", rtc: 1 });
		// One that connected stays; the others time out.
		FakePc.made[1].connectionState = "connected";
		FakePc.made[1].emit("connectionstatechange");
		await vi.advanceTimersByTimeAsync(SETUP_TIMEOUT_MS + GATHER_TIMEOUT_MS);
		expect(host.size).toBe(1);
		expect(FakePc.made[1].closed).toBe(false);
		host.close();
		// An answer to a bad offer is never attempted.
		const before = FakePc.made.length;
		const fresh = setup();
		fresh.host.handle({ type: "rtc-create", rtc: 1, offer: "v=0\r\nm=audio 9 RTP/AVP 0\r\n" });
		expect(FakePc.made.length).toBe(before);
		expect(fresh.posted[0].msg).toEqual({ type: "rtc-failed", rtc: 1 });
	});
});
