// WebSocket tracker messages (M5-03): announce with offers, answers,
// strict parsing of what a tracker sends, SDP checks, which trackers may be
// contacted, and a failing tracker dropped after back-off.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	MAX_SDP,
	MAX_TRACKER_FAILURES,
	MAX_WS_TRACKERS,
	WsTracker,
	encodeAnnounce,
	encodeAnswer,
	fromBinaryString,
	parseTrackerMessage,
	toBinaryString,
	validSdp,
	webSocketTrackers,
	type TextSocketLike,
} from "../src/index.ts";
import { publicHost } from "../src/hosts.ts";

const IH = Uint8Array.from({ length: 20 }, (_, i) => i * 7 + 200);
const ME = Uint8Array.from({ length: 20 }, (_, i) => i + 1);
const THEM = Uint8Array.from({ length: 20 }, (_, i) => 255 - i);
const OFFER_ID = Uint8Array.from({ length: 20 }, (_, i) => (i * 13) & 0xff);
export const SDP = [
	"v=0",
	"o=- 4611731400430051336 2 IN IP4 127.0.0.1",
	"s=-",
	"t=0 0",
	"a=group:BUNDLE 0",
	"a=msid-semantic: WMS",
	"m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
	"c=IN IP4 0.0.0.0",
	"a=candidate:1 1 udp 2113937151 abcd.local 54400 typ host generation 0",
	"a=ice-ufrag:abcd",
	"a=ice-pwd:aaaaaaaaaaaaaaaaaaaaaaaa",
	"a=fingerprint:sha-256 00:11:22:33",
	"a=setup:actpass",
	"a=mid:0",
	"a=sctp-port:5000",
	"a=max-message-size:262144",
	"",
].join("\r\n");

const bin = toBinaryString;
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("binary strings", () => {
	it("round-trips 20 bytes, rejects other lengths and wide chars", () => {
		expect(fromBinaryString(bin(IH))).toEqual(IH);
		expect(fromBinaryString(bin(IH).slice(1))).toBeUndefined();
		expect(fromBinaryString("\u0100".repeat(20))).toBeUndefined();
		expect(fromBinaryString(42)).toBeUndefined();
	});
});

describe("announce and answer messages", () => {
	it("encodes an announce with offers as WebTorrent trackers expect", () => {
		const msg = JSON.parse(
			encodeAnnounce({ infoHash: IH, peerId: ME, left: 1000, uploaded: 5, downloaded: 7, event: "started", offers: [{ offerId: OFFER_ID, sdp: SDP }] }),
		) as Record<string, unknown>;
		expect(msg).toEqual({
			action: "announce",
			info_hash: bin(IH),
			peer_id: bin(ME),
			uploaded: 5,
			downloaded: 7,
			left: 1000,
			event: "started",
			numwant: 1,
			offers: [{ offer: { type: "offer", sdp: SDP }, offer_id: bin(OFFER_ID) }],
		});
	});

	it("leaves `left` out while unknown, and sends no offers with `stopped`", () => {
		const msg = JSON.parse(encodeAnnounce({ infoHash: IH, peerId: ME, uploaded: 0, downloaded: 0, event: "stopped", offers: [{ offerId: OFFER_ID, sdp: SDP }] })) as Record<string, unknown>;
		expect(msg.left).toBeUndefined();
		expect(msg.offers).toBeUndefined();
		expect(msg.numwant).toBeUndefined();
	});

	it("caps the offers of one announce", () => {
		const offers = Array.from({ length: 30 }, () => ({ offerId: OFFER_ID, sdp: SDP }));
		const msg = JSON.parse(encodeAnnounce({ infoHash: IH, peerId: ME, uploaded: 0, downloaded: 0, offers })) as { offers: unknown[]; numwant: number };
		expect(msg.offers).toHaveLength(10);
		expect(msg.numwant).toBe(10);
	});

	it("encodes an answer to a peer's offer", () => {
		const msg = JSON.parse(encodeAnswer({ infoHash: IH, peerId: ME, toPeerId: THEM, offerId: OFFER_ID, sdp: SDP })) as Record<string, unknown>;
		expect(msg).toEqual({ action: "announce", info_hash: bin(IH), peer_id: bin(ME), to_peer_id: bin(THEM), answer: { type: "answer", sdp: SDP }, offer_id: bin(OFFER_ID) });
	});
});

describe("parsing what a tracker sends", () => {
	const parse = (v: unknown) => parseTrackerMessage(typeof v === "string" ? v : JSON.stringify(v), IH, ME);

	it("reads an announce answer with interval and swarm size", () => {
		expect(parse({ action: "announce", info_hash: bin(IH), interval: 120, complete: 2, incomplete: 3, "tracker id": "t1" })).toEqual({
			type: "announced",
			interval: 120,
			complete: 2,
			incomplete: 3,
			trackerId: "t1",
		});
	});

	it("reads a relayed offer and a relayed answer", () => {
		expect(parse({ action: "announce", info_hash: bin(IH), peer_id: bin(THEM), offer_id: bin(OFFER_ID), offer: { type: "offer", sdp: SDP } })).toEqual({
			type: "offer",
			peerId: THEM,
			offerId: OFFER_ID,
			sdp: SDP,
		});
		expect(parse({ action: "announce", info_hash: bin(IH), peer_id: bin(THEM), offer_id: bin(OFFER_ID), answer: { type: "answer", sdp: SDP } })).toMatchObject({ type: "answer" });
	});

	it("reads a failure without keeping its text", () => {
		expect(parse({ "failure reason": "go away" })).toEqual({ type: "failure" });
	});

	it("drops another torrent, our own echo, bad ids, wrong types and bad SDPs", () => {
		const other = Uint8Array.from(IH, (b) => b ^ 1);
		const offer = { action: "announce", info_hash: bin(IH), peer_id: bin(THEM), offer_id: bin(OFFER_ID), offer: { type: "offer", sdp: SDP } };
		expect(parse({ ...offer, info_hash: bin(other) })).toBeNull();
		expect(parse({ ...offer, peer_id: bin(ME) })).toBeNull();
		expect(parse({ ...offer, peer_id: "short" })).toBeNull();
		expect(parse({ ...offer, offer_id: "x".repeat(19) })).toBeNull();
		expect(parse({ ...offer, offer: { type: "answer", sdp: SDP } })).toBeNull();
		expect(parse({ ...offer, offer: { type: "offer", sdp: 42 } })).toBeNull();
		expect(parse({ ...offer, offer: { type: "offer", sdp: SDP.replace("webrtc-datachannel", "webrtc-datachannel\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111") } })).toBeNull();
		expect(parse({ ...offer, answer: { type: "answer", sdp: SDP } })).toBeNull();
		const { peer_id: _drop, ...anonymous } = offer;
		expect(parse(anonymous)).toBeNull();
		expect(parse({ action: "scrape", info_hash: bin(IH) })).toBeNull();
		expect(parse("not json")).toBeNull();
		expect(parse([1, 2])).toBeNull();
		expect(parse("x".repeat(70_000))).toBeNull();
		expect(parseTrackerMessage(new Uint8Array(4), IH, ME)).toBeNull();
	});

	it("checks SDPs: data channel only, printable, bounded", () => {
		expect(validSdp(SDP)).toBe(true);
		expect(validSdp(SDP.replace("v=0", "x=0"))).toBe(false);
		expect(validSdp(SDP + "a=x:\u0000\r\n")).toBe(false);
		expect(validSdp(SDP + "a=x:é\r\n")).toBe(false);
		expect(validSdp("v=0\r\n" + "a=x\r\n".repeat(300))).toBe(false);
		expect(validSdp(SDP + "a=x:" + "y".repeat(MAX_SDP) + "\r\n")).toBe(false);
		expect(validSdp(SDP + "a=candidate:1 1 udp 1 1.2.3.4 5 typ host\r\n".repeat(40))).toBe(false);
		expect(validSdp(SDP.replace(/m=application.*\r\n/, ""))).toBe(false);
		expect(validSdp(SDP.replace("webrtc-datachannel", "webrtc-datachannel\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel"))).toBe(false);
	});
});

describe("which WebSocket trackers are contacted", () => {
	it("only wss: from the magnet, never to local addresses", () => {
		expect(
			webSocketTrackers([
				"udp://tracker.example:1337/announce",
				"https://tracker.example/announce",
				"ws://tracker.example/announce",
				"wss://tracker.example/announce",
				"wss://tracker.example/announce#x",
				"wss://user:pw@tracker.example/",
				"wss://127.0.0.1:8000/",
				"wss://localhost/",
				"wss://localhost./",
				"wss://tracker.localhost/",
				"wss://0x7f.1/",
				"wss://[::ffff:127.0.0.1]/",
				"wss://100.64.0.1/",
				"wss://192.168.1.1/",
				"wss://10.0.0.1/",
				"wss://[::1]/",
				"wss://[fe80::1]/",
				"wss://2130706433/",
				"not a url",
			]),
		).toEqual(["wss://tracker.example/announce"]);
	});

	it("refuses local names and the rest of the private ranges, as web seeds do (IMP-03)", () => {
		const local = [
			"wss://router.lan/announce",
			"wss://nas.local/",
			"wss://tracker.internal/",
			"wss://box.home.arpa/",
			"wss://printer.home/",
			"wss://srv.corp/",
			"wss://intranet.intranet/",
			"wss://host.localdomain/",
			"wss://tracker/",
			"wss://tracker./",
			"wss://[fe80::1]/",
			"wss://[fc00::1]/",
			"wss://[fd12:3456::1]/",
			"wss://[::ffff:10.0.0.1]/",
			"wss://[::ffff:192.168.0.1]/",
			"wss://[::]/",
			"wss://0.0.0.0/",
			"wss://169.254.1.1/",
			"wss://172.16.0.1/",
			"wss://router.lan../",
			"wss://nas.local.../",
			"wss://localhost../",
		];
		for (const url of local) expect(webSocketTrackers([url]), url).toEqual([]);
		// Public names and addresses still pass, under the same filter as web seeds.
		expect(webSocketTrackers(["wss://tracker.openwebtorrent.example/", "wss://8.8.8.8/", "wss://[2001:4860:4860::8888]/", "wss://lan.example.org/"])).toEqual([
			"wss://tracker.openwebtorrent.example/",
			"wss://8.8.8.8/",
			"wss://[2001:4860:4860::8888]/",
			"wss://lan.example.org/",
		]);
		for (const url of [...local, "wss://8.8.8.8/", "wss://lan.example.org/"]) {
			const host = new URL(url).hostname;
			expect(webSocketTrackers([url]).length === 1, url).toBe(publicHost(host.replace(/\.$/, "")));
		}
	});

	it("allows ws: and wss: to loopback only when asked (local tests on an http page)", () => {
		expect(webSocketTrackers(["ws://127.0.0.1:9/announce", "ws://192.0.2.1/announce", "wss://localhost:9/", "ws://tracker.example/"], true)).toEqual([
			"ws://127.0.0.1:9/announce",
			"wss://localhost:9/",
		]);
	});

	it("keeps at most a few", () => {
		const many = Array.from({ length: 10 }, (_, i) => `wss://t${i}.example/announce`);
		expect(webSocketTrackers(many)).toHaveLength(MAX_WS_TRACKERS);
	});
});

/** A WebSocket double: the test opens, answers and closes it. */
class FakeSocket implements TextSocketLike {
	readyState = 0;
	sent: string[] = [];
	private readonly listeners = new Map<string, ((e: { data?: unknown }) => void)[]>();
	addEventListener(type: string, fn: (e: { data?: unknown }) => void): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
	}
	send(data: string): void {
		this.sent.push(data);
	}
	close(): void {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.emit("close");
	}
	open(): void {
		this.readyState = 1;
		this.emit("open");
	}
	emit(type: string, data?: unknown): void {
		for (const fn of this.listeners.get(type) ?? []) fn({ data });
	}
}

describe("one tracker's life", () => {
	afterEach(() => vi.useRealTimers());

	const handlers = () => ({
		prepare: vi.fn(async () => ({ uploaded: 0, downloaded: 0, offers: [{ offerId: OFFER_ID, sdp: SDP }] })),
		offer: vi.fn(),
		answer: vi.fn(),
		dropped: vi.fn(),
	});

	it("announces once open, relays offers and answers, and re-announces at the bounded interval", async () => {
		vi.useFakeTimers();
		const sockets: FakeSocket[] = [];
		const tracker = new WsTracker({ url: "wss://t.example/", infoHash: IH, peerId: ME, factory: () => sockets[sockets.push(new FakeSocket()) - 1] });
		const h = handlers();
		tracker.start(h);
		expect(tracker.pending).toBe(true);
		sockets[0].open();
		await vi.advanceTimersByTimeAsync(0);
		expect(sockets[0].sent).toHaveLength(1);
		expect(JSON.parse(sockets[0].sent[0])).toMatchObject({ event: "started", numwant: 1 });
		// A 5 s interval is raised to the 60 s floor; the counts include us.
		sockets[0].emit("message", JSON.stringify({ action: "announce", info_hash: bin(IH), interval: 5, complete: 1, incomplete: 1 }));
		expect(tracker.pending).toBe(false);
		expect(tracker.others).toBe(1);
		sockets[0].emit("message", JSON.stringify({ action: "announce", info_hash: bin(IH), peer_id: bin(THEM), offer_id: bin(OFFER_ID), offer: { type: "offer", sdp: SDP } }));
		sockets[0].emit("message", JSON.stringify({ action: "announce", info_hash: bin(IH), peer_id: bin(THEM), offer_id: bin(OFFER_ID), answer: { type: "answer", sdp: SDP } }));
		expect(h.offer).toHaveBeenCalledOnce();
		expect(h.answer).toHaveBeenCalledOnce();
		expect(tracker.sendAnswer(THEM, OFFER_ID, SDP)).toBe(true);
		expect(JSON.parse(sockets[0].sent[1])).toMatchObject({ to_peer_id: bin(THEM), answer: { type: "answer" } });
		await vi.advanceTimersByTimeAsync(59_000);
		expect(sockets[0].sent).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(sockets[0].sent).toHaveLength(3);
		expect(JSON.parse(sockets[0].sent[2]).event).toBeUndefined();
		tracker.stop();
		expect(JSON.parse(sockets[0].sent[3])).toMatchObject({ event: "stopped" });
	});

	it("sends the session's real counters with `stopped` (IMP-05)", async () => {
		const sockets: FakeSocket[] = [];
		const factory = () => sockets[sockets.push(new FakeSocket()) - 1];
		// With a counters handler: the numbers now, not those of the last announce.
		const now = { left: 1_000, uploaded: 5_000, downloaded: 9_000 };
		const a = new WsTracker({ url: "wss://a.example/", infoHash: IH, peerId: ME, factory });
		a.start({ ...handlers(), prepare: async () => ({ left: 2_000, uploaded: 10, downloaded: 20, offers: [] }), counters: () => now });
		sockets[0].open();
		await tick();
		a.stop();
		expect(JSON.parse(sockets[0].sent.at(-1)!)).toMatchObject({ event: "stopped", left: 1_000, uploaded: 5_000, downloaded: 9_000 });
		// Without one (or if it throws): those of the last announce, never zeros.
		const b = new WsTracker({ url: "wss://b.example/", infoHash: IH, peerId: ME, factory });
		b.start({
			...handlers(),
			prepare: async () => ({ left: 2_000, uploaded: 10, downloaded: 20, offers: [] }),
			counters: () => {
				throw new Error("gone");
			},
		});
		sockets[1].open();
		await tick();
		b.stop();
		expect(JSON.parse(sockets[1].sent.at(-1)!)).toMatchObject({ event: "stopped", left: 2_000, uploaded: 10, downloaded: 20 });
		// `left` stays out while unknown (no metadata yet).
		const c = new WsTracker({ url: "wss://c.example/", infoHash: IH, peerId: ME, factory });
		c.start({ ...handlers(), counters: () => ({ uploaded: 3, downloaded: 4 }) });
		sockets[2].open();
		await tick();
		c.stop();
		const last = JSON.parse(sockets[2].sent.at(-1)!) as Record<string, unknown>;
		expect(last).toMatchObject({ event: "stopped", uploaded: 3, downloaded: 4 });
		expect(last).not.toHaveProperty("left");
	});

	it("tells its owner each time its connection ends: close, failure reason, stop (IMP-04)", async () => {
		vi.useFakeTimers();
		try {
			const sockets: FakeSocket[] = [];
			const tracker = new WsTracker({ url: "wss://t.example/", infoHash: IH, peerId: ME, factory: () => (sockets.push(new FakeSocket()), sockets.at(-1)!) });
			const ended = vi.fn();
			tracker.start({ prepare: async () => ({ uploaded: 0, downloaded: 0, offers: [] }), offer: () => {}, answer: () => {}, ended });
			sockets[0].open();
			expect(tracker.connected).toBe(true);
			sockets[0].close();
			expect(ended).toHaveBeenCalledTimes(1);
			expect(tracker.connected).toBe(false);
			// Reconnected after the back-off, then refused by the tracker.
			await vi.advanceTimersByTimeAsync(5_000);
			sockets[1].open();
			sockets[1].emit("message", JSON.stringify({ "failure reason": "no" }));
			expect(ended).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(10_000);
			sockets[2].open();
			tracker.stop();
			expect(ended).toHaveBeenCalledTimes(3);
		} finally {
			vi.useRealTimers();
		}
	});

	it("rate limits what a tracker sends", async () => {
		const socket = new FakeSocket();
		const tracker = new WsTracker({ url: "wss://t.example/", infoHash: IH, peerId: ME, factory: () => socket });
		const h = handlers();
		tracker.start(h);
		socket.open();
		const offer = JSON.stringify({ action: "announce", info_hash: bin(IH), peer_id: bin(THEM), offer_id: bin(OFFER_ID), offer: { type: "offer", sdp: SDP } });
		for (let i = 0; i < 200; i++) socket.emit("message", offer);
		expect(h.offer.mock.calls.length).toBeLessThanOrEqual(60);
		expect(tracker.stats.rejected).toBeGreaterThanOrEqual(140);
		tracker.stop();
	});

	it("backs off after failures and drops a tracker that keeps failing", async () => {
		vi.useFakeTimers();
		const sockets: FakeSocket[] = [];
		const tracker = new WsTracker({ url: "wss://t.example/", infoHash: IH, peerId: ME, factory: () => sockets[sockets.push(new FakeSocket()) - 1] });
		const h = handlers();
		tracker.start(h);
		// Refused: the tracker's failure counts like a close.
		sockets[0].open();
		sockets[0].emit("message", JSON.stringify({ "failure reason": "no" }));
		expect(sockets).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(4_999);
		expect(sockets).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(sockets).toHaveLength(2);
		// Never opens: the open timeout, then 10 s, 20 s, 40 s.
		let elapsed = 0;
		while (!tracker.dropped && elapsed < 600_000) {
			await vi.advanceTimersByTimeAsync(1_000);
			elapsed += 1_000;
		}
		expect(tracker.dropped).toBe(true);
		expect(h.dropped).toHaveBeenCalledOnce();
		expect(sockets).toHaveLength(MAX_TRACKER_FAILURES);
		expect(tracker.active).toBe(false);
		expect(tracker.pending).toBe(false);
		// Dropped for the session: start() does nothing.
		tracker.start(h);
		expect(sockets).toHaveLength(MAX_TRACKER_FAILURES);
	});
});
