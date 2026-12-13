// WebRTC peers (M5-03): the BitTorrent handshake over a data channel, the
// transport after it, and the bounds of the WebRTC side (offers per
// announce, connections, incoming offers, banned peers), with channel,
// provider and tracker doubles.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	RtcTransport,
	WebPeers,
	encodePeerHandshake,
	rtcHandshake,
	toBinaryString,
	type DataChannelLike,
	type RtcAnswer,
	type RtcOffer,
	type RtcProvider,
	type TextSocketLike,
	type WebPeersHost,
} from "../src/index.ts";
import { SDP } from "./ws-tracker.test.ts";
import { FakeChannel, channelPair } from "./rtc-helpers.ts";

const IH = Uint8Array.from({ length: 20 }, (_, i) => i + 100);
const ME = Uint8Array.from({ length: 20 }, (_, i) => i + 1);
const peerId = (n: number) => Uint8Array.from({ length: 20 }, (_, i) => (n * 31 + i) & 0xff);
const bin = toBinaryString;

type Listener = (e: { data?: unknown }) => void;
const pair = channelPair;

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("handshake over a data channel", () => {
	it("exchanges handshakes and hands over the bytes that follow", async () => {
		const [ours, theirs] = pair();
		const got: Uint8Array[] = [];
		theirs.addEventListener("message", (e) => got.push(new Uint8Array(e.data as ArrayBuffer)));
		const pending = rtcHandshake(ours, { infoHash: IH, peerId: ME, timeoutMs: 1_000 });
		ours.open();
		theirs.readyState = "open";
		await tick();
		expect(got[0]).toEqual(encodePeerHandshake(IH, ME));
		// Their handshake, with the first message glued on, in two pieces.
		const hs = encodePeerHandshake(IH, peerId(7));
		const glued = new Uint8Array([...hs, 0, 0, 0, 1, 2]);
		theirs.send(glued.subarray(0, 30));
		theirs.send(glued.subarray(30));
		const transport = await pending;
		expect(transport.remote.peerId).toEqual(peerId(7));
		const data: number[] = [];
		transport.attach({ data: (b) => data.push(...b), close: () => {} });
		expect(data).toEqual([0, 0, 0, 1, 2]);
		expect(ours.binaryType).toBe("arraybuffer");
	});

	it("refuses a handshake for another torrent, and a channel that closes or stays silent", async () => {
		const [a, b] = pair();
		const wrong = rtcHandshake(a, { infoHash: IH, peerId: ME, timeoutMs: 1_000 });
		a.open();
		b.readyState = "open";
		b.send(encodePeerHandshake(Uint8Array.from(IH, (x) => x ^ 1), peerId(1)));
		await expect(wrong).rejects.toThrow(/bad handshake/);
		expect(a.readyState).toBe("closed");

		const [c] = pair();
		const closed = rtcHandshake(c, { infoHash: IH, peerId: ME, timeoutMs: 1_000 });
		c.close();
		await expect(closed).rejects.toThrow(/closed/);

		const [d] = pair();
		await expect(rtcHandshake(d, { infoHash: IH, peerId: ME, timeoutMs: 20 })).rejects.toThrow(/timeout/);
	});

	it("drops a peer that sends text or oversized messages", async () => {
		const [a] = pair();
		const p = rtcHandshake(a, { infoHash: IH, peerId: ME, timeoutMs: 1_000 });
		a.open();
		a.emit("message", "text");
		await expect(p).rejects.toThrow(/bad message/);
		const [c] = pair();
		const q = rtcHandshake(c, { infoHash: IH, peerId: ME, timeoutMs: 1_000 });
		c.open();
		c.emit("message", new ArrayBuffer(300 * 1024));
		await expect(q).rejects.toThrow(/bad message/);
	});
});

describe("the transport after the handshake", () => {
	it("cuts sends into 16 KiB messages and waits while the channel is full", () => {
		const [ch] = pair();
		ch.readyState = "open";
		const t = new RtcTransport(ch, { reserved: new Uint8Array(8), peerId: peerId(1) }, { reserved: new Uint8Array(8) });
		t.send(new Uint8Array(40 * 1024));
		expect(ch.sent.map((s) => s.length)).toEqual([16384, 16384, 8192]);
		ch.bufferedAmount = 2 * 1024 * 1024;
		t.send(new Uint8Array(1000));
		expect(ch.sent).toHaveLength(3);
		ch.bufferedAmount = 0;
		ch.emit("bufferedamountlow");
		expect(ch.sent).toHaveLength(4);
	});

	it("closes a peer that does not read", () => {
		const [ch] = pair();
		ch.readyState = "open";
		ch.bufferedAmount = 2 * 1024 * 1024;
		const t = new RtcTransport(ch, { reserved: new Uint8Array(8), peerId: peerId(1) }, { reserved: new Uint8Array(8) });
		let closed: Error | undefined;
		t.attach({ data: () => {}, close: (e) => (closed = e) });
		const onEnd = vi.fn();
		t.onEnd = onEnd;
		for (let i = 0; i < 20; i++) t.send(new Uint8Array(1024 * 1024));
		expect(t.closed).toBe(true);
		expect(closed?.message).toMatch(/does not read/);
		expect(onEnd).toHaveBeenCalledOnce();
		expect(ch.readyState).toBe("closed");
	});
});

/** A tracker WebSocket double: open at once, records what is sent. */
class TrackerSocket implements TextSocketLike {
	readyState = 0;
	sent: Record<string, unknown>[] = [];
	private readonly listeners = new Map<string, Listener[]>();
	addEventListener(type: string, fn: Listener): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
	}
	emit(type: string, data?: unknown): void {
		for (const fn of this.listeners.get(type) ?? []) fn({ data });
	}
	send(data: string): void {
		this.sent.push(JSON.parse(data) as Record<string, unknown>);
	}
	close(): void {
		this.readyState = 3;
	}
	open(): void {
		this.readyState = 1;
		this.emit("open");
	}
	relay(message: Record<string, unknown>): void {
		this.emit("message", JSON.stringify({ action: "announce", info_hash: bin(IH), ...message }));
	}
}

/** RTCPeerConnections from a test: each offer or answer gets the near end of a channel pair. */
class FakeProvider implements RtcProvider {
	offers: { far: FakeChannel; accepted: string | undefined; closed: boolean }[] = [];
	answers: { far: FakeChannel; closed: boolean }[] = [];
	async offer(): Promise<RtcOffer> {
		const [near, far] = pair();
		const rec = { far, accepted: undefined as string | undefined, closed: false };
		this.offers.push(rec);
		let open!: (c: DataChannelLike) => void;
		const channel = new Promise<DataChannelLike>((r) => (open = r));
		return {
			sdp: SDP,
			accept: (sdp) => {
				rec.accepted = sdp;
				open(near);
			},
			channel,
			close: () => {
				rec.closed = true;
				near.close();
			},
		};
	}
	async answer(): Promise<RtcAnswer> {
		const [near, far] = pair();
		const rec = { far, closed: false };
		this.answers.push(rec);
		return {
			sdp: SDP,
			channel: Promise.resolve(near),
			close: () => {
				rec.closed = true;
				near.close();
			},
		};
	}
}

/** Open both ends and play the remote peer's side of the handshake. */
async function remoteHandshake(far: FakeChannel, near: FakeChannel | undefined, id: Uint8Array): Promise<void> {
	far.readyState = "open";
	near?.open();
	await tick();
	far.send(encodePeerHandshake(IH, id));
	await tick();
}

function setup(opts: { want?: boolean; maxPeers?: number; offersPerAnnounce?: number } = {}) {
	const socket = new TrackerSocket();
	const provider = new FakeProvider();
	const connected: { key: string; transport: RtcTransport }[] = [];
	let want = opts.want ?? true;
	const host: WebPeersHost = {
		infoHash: IH,
		peerId: ME,
		want: () => want,
		counters: () => ({ uploaded: 0, downloaded: 0 }),
		connected: (key, transport) => connected.push({ key, transport }),
	};
	const web = new WebPeers(
		{ provider, trackers: ["wss://t.example/announce", "udp://u.example:1/"], factory: () => socket, maxPeers: opts.maxPeers, offersPerAnnounce: opts.offersPerAnnounce },
		host,
	);
	return { socket, provider, connected, web, setWant: (w: boolean) => (want = w) };
}

describe("the session's WebRTC side", () => {
	afterEach(() => vi.useRealTimers());

	it("uses only the magnet's wss: trackers, announces with offers, and connects a peer that answers", async () => {
		const { socket, provider, connected, web } = setup({ offersPerAnnounce: 3 });
		expect(web.trackers.map((t) => t.url)).toEqual(["wss://t.example/announce"]);
		web.start();
		expect(web.pending).toBe(1);
		socket.open();
		await tick();
		const announce = socket.sent[0] as { offers: { offer_id: string }[]; numwant: number };
		expect(announce.offers).toHaveLength(3);
		expect(provider.offers).toHaveLength(3);
		// The tracker answers (2 peers besides us): offers out count as hope.
		socket.relay({ interval: 120, complete: 1, incomplete: 2 });
		expect(web.pending).toBe(3);
		socket.relay({ peer_id: bin(peerId(9)), offer_id: announce.offers[1].offer_id, answer: { type: "answer", sdp: SDP } });
		expect(provider.offers[1].accepted).toBe(SDP);
		const near = provider.offers[1].far.other!;
		await remoteHandshake(provider.offers[1].far, near, peerId(9));
		expect(connected.map((c) => c.key)).toEqual(["rtc:1"]);
		expect(web.size).toBe(1);
		expect(web.stats).toMatchObject({ trackers: 1, offersSent: 3, answersReceived: 1, connected: 1 });
		// An answer to an offer we do not have (or a second one) does nothing.
		socket.relay({ peer_id: bin(peerId(9)), offer_id: announce.offers[1].offer_id, answer: { type: "answer", sdp: SDP } });
		socket.relay({ peer_id: bin(peerId(3)), offer_id: bin(peerId(77)), answer: { type: "answer", sdp: SDP } });
		expect(web.stats.answersReceived).toBe(1);
		// The connection ends: its slot is free, its RTCPeerConnection closed.
		connected[0].transport.close();
		expect(web.size).toBe(0);
		expect(provider.offers[1].closed).toBe(true);
		web.stop();
		expect(provider.offers.every((o) => o.closed)).toBe(true);
	});

	it("makes no offers while no more peers are wanted, and never more than the connection cap", async () => {
		const quiet = setup({ want: false });
		quiet.web.start();
		quiet.socket.open();
		await tick();
		expect(quiet.socket.sent[0]).toMatchObject({ numwant: 0, offers: [] });
		expect(quiet.provider.offers).toHaveLength(0);
		quiet.web.stop();

		const capped = setup({ maxPeers: 2, offersPerAnnounce: 10 });
		capped.web.start();
		capped.socket.open();
		await tick();
		expect(capped.provider.offers).toHaveLength(2);
		capped.web.stop();
	});

	it("answers peers' offers while there is room, and refuses banned and duplicate peers", async () => {
		const { socket, provider, connected, web } = setup({ want: false, maxPeers: 2 });
		web.start();
		socket.open();
		await tick();
		const offer = (n: number) => socket.relay({ peer_id: bin(peerId(n)), offer_id: bin(peerId(100 + n)), offer: { type: "offer", sdp: SDP } });
		offer(1);
		await tick();
		const answer = socket.sent.find((m) => m.answer !== undefined) as { to_peer_id: string; offer_id: string };
		expect(answer.to_peer_id).toBe(bin(peerId(1)));
		expect(answer.offer_id).toBe(bin(peerId(101)));
		await remoteHandshake(provider.answers[0].far, provider.answers[0].far.other, peerId(1));
		expect(connected).toHaveLength(1);
		// The same peer again: refused. Another: answered. A third: no room.
		offer(1);
		offer(2);
		await tick();
		offer(3);
		await tick();
		expect(provider.answers).toHaveLength(2);
		expect(web.stats.refused).toBe(2);
		// Banned (corrupt data): its peer id is refused for the session.
		web.ban(connected[0].key);
		connected[0].transport.close();
		offer(1);
		await tick();
		expect(provider.answers).toHaveLength(2);
		web.stop();
	});

	it("bans a peer whose corrupt piece is judged after it closed", async () => {
		const { socket, provider, connected, web } = setup({ want: false, maxPeers: 2 });
		web.start();
		socket.open();
		await tick();
		const offer = (n: number, id: number) => socket.relay({ peer_id: bin(peerId(n)), offer_id: bin(peerId(id)), offer: { type: "offer", sdp: SDP } });
		offer(1, 101);
		await tick();
		await remoteHandshake(provider.answers[0].far, provider.answers[0].far.other, peerId(1));
		expect(connected).toHaveLength(1);
		// It goes first, the verdict comes later.
		connected[0].transport.close();
		web.ban(connected[0].key);
		offer(1, 102);
		await tick();
		expect(provider.answers).toHaveLength(1);
		expect(web.stats.refused).toBe(1);
		web.stop();
	});

	it("closes the unanswered offers of a tracker that went away, and keeps the answered one (IMP-04)", async () => {
		const { socket, provider, web } = setup({ offersPerAnnounce: 4 });
		web.start();
		socket.open();
		await tick();
		const announce = socket.sent[0] as { offers: { offer_id: string }[] };
		expect(provider.offers).toHaveLength(4);
		// One is answered before the tracker goes: its connection is being set up.
		socket.relay({ peer_id: bin(peerId(5)), offer_id: announce.offers[2].offer_id, answer: { type: "answer", sdp: SDP } });
		socket.readyState = 3;
		socket.emit("close");
		// At once, not after offerTimeoutMs: the three unanswered ones are closed.
		expect(provider.offers.map((o) => o.closed)).toEqual([true, true, false, true]);
		expect(web.pending).toBe(1);
		web.stop();
	});

	it("never keeps offers made for a tracker whose socket closed while they gathered (IMP-04)", async () => {
		const { socket, provider, web } = setup({ offersPerAnnounce: 3 });
		web.start();
		socket.open();
		// The socket goes before the offers are ready.
		socket.readyState = 3;
		socket.emit("close");
		await tick();
		expect(provider.offers).toHaveLength(3);
		expect(provider.offers.every((o) => o.closed)).toBe(true);
		expect(web.stats.offersSent).toBe(0);
		expect(socket.sent).toHaveLength(0);
		web.stop();
	});

	it("leaves the trackers with the session's counters (IMP-05)", async () => {
		const socket = new TrackerSocket();
		const web = new WebPeers(
			{ provider: new FakeProvider(), trackers: ["wss://t.example/announce"], factory: () => socket, offersPerAnnounce: 0 },
			{ infoHash: IH, peerId: ME, want: () => false, counters: () => ({ left: 7, uploaded: 8, downloaded: 9 }), connected: () => {} },
		);
		web.start();
		socket.open();
		await tick();
		web.stop();
		expect(socket.sent.at(-1)).toMatchObject({ event: "stopped", left: 7, uploaded: 8, downloaded: 9 });
	});

	it("closes an offer nobody answers", async () => {
		vi.useFakeTimers();
		const { socket, provider, web } = setup({ offersPerAnnounce: 1 });
		web.start();
		socket.open();
		await vi.advanceTimersByTimeAsync(0);
		expect(provider.offers).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(50_000);
		expect(provider.offers[0].closed).toBe(true);
		expect(web.pending).toBe(1);
		web.stop();
	});

	it("is off without a WebSocket tracker in the magnet", () => {
		const web = new WebPeers({ provider: new FakeProvider(), trackers: ["udp://u.example:1/", "ws://t.example/"] }, {
			infoHash: IH,
			peerId: ME,
			want: () => true,
			counters: () => ({ uploaded: 0, downloaded: 0 }),
			connected: () => {},
		});
		expect(web.enabled).toBe(false);
	});
});
