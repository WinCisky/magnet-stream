// WebRTC peers (WebTorrent, M5-03; docs/architecture.md §Chunk recovery ›
// Peer sources): a data channel carries the normal peer-wire protocol, from
// the 68-byte handshake on, exactly as a TCP connection would. After the
// handshake it is a Transport (RtcTransport), so the connection manager
// runs a PeerConnection on it like on a tunnelled one: picker, attribution,
// choker and upload (OQ-04) treat it the same. Its bytes count on the
// `webrtc` path, not on a gateway's.
//
// Signalling goes through the magnet's WebSocket trackers (ws-tracker.ts):
// each announce carries a few offers, and peers' offers relayed by a
// tracker are answered. Everything is best effort and runs beside the
// tunnels: nothing in the session waits for a tracker, an offer or a
// channel, and a swarm without WebRTC peers costs nothing but the
// trackers' WebSockets.
//
// The platform side (RTCPeerConnection, ICE, DTLS) is an RtcProvider: in
// the site the page owns the RTCPeerConnections (a dedicated worker has
// none in Chromium) and transfers each RTCDataChannel to the engine's
// worker; tests plug in their own. Bounds: at most `maxPeers` WebRTC
// connections (connected or being set up), `offersPerAnnounce` offers per
// announce, incoming offers rate limited; an offer nobody answers expires.
// Peers are keyed `rtc:<n>` (no address is known or kept), and a peer id
// banned for corrupt data is refused for the rest of the session.

import { DEFAULT_RESERVED } from "./tunnel-client.ts";
import { BufferedTransport, type HandshakeInfo } from "./transport.ts";
import { MAX_OFFERS_PER_ANNOUNCE, WsTracker, validSdp, webSocketTrackers, type OutgoingOffer, type TextSocketFactory } from "./ws-tracker.ts";

/** The part of RTCDataChannel the engine uses (in a worker, or a test double). */
export interface DataChannelLike {
	binaryType: string;
	readonly readyState: string;
	readonly bufferedAmount: number;
	bufferedAmountLowThreshold: number;
	send(data: Uint8Array): void;
	close(): void;
	addEventListener(type: "open" | "message" | "close" | "error" | "bufferedamountlow", listener: (event: { data?: unknown }) => void): void;
}

/** An offer of ours: its SDP (ICE candidates gathered), then the remote's answer. */
export interface RtcOffer {
	readonly sdp: string;
	/** The remote's answer (already validated). */
	accept(answerSdp: string): void;
	/** The data channel (it opens once the connection is up). */
	readonly channel: Promise<DataChannelLike>;
	/** Tear the connection down (idempotent). */
	close(): void;
}

/** Our answer to a remote offer. */
export interface RtcAnswer {
	readonly sdp: string;
	readonly channel: Promise<DataChannelLike>;
	close(): void;
}

/** Where RTCPeerConnections come from (the page, in the site). */
export interface RtcProvider {
	offer(): Promise<RtcOffer>;
	answer(offerSdp: string): Promise<RtcAnswer>;
}

export interface WebRtcOptions {
	provider: RtcProvider;
	/** The magnet's `tr=` (only its WebSocket trackers are used: webSocketTrackers). */
	trackers: readonly string[];
	/** Local tests on an http page: `ws:`/`wss:` to loopback trackers too. */
	allowLocal?: boolean;
	factory?: TextSocketFactory;
	/** WebRTC connections, connected or being set up (default 8). */
	maxPeers?: number;
	/** Offers carried by one announce (default 4, at most 10). */
	offersPerAnnounce?: number;
	/** An offer nobody answered is closed after this long (default 50 s). */
	offerTimeoutMs?: number;
	/** From an answer (ours or theirs) to the peer's handshake (default 30 s). */
	connectTimeoutMs?: number;
	/** Creating one offer or answer (ICE gathering) at most this long (default 15 s). */
	signalTimeoutMs?: number;
}

/** What WebRTC did this session (counts only). */
export interface WebRtcStats {
	/** WebSocket trackers in use, and dropped after failing. */
	trackers: number;
	trackersDropped: number;
	announces: number;
	offersSent: number;
	offersReceived: number;
	/** Answers received to our offers, and sent to theirs. */
	answersReceived: number;
	answersSent: number;
	/** Peers whose handshake completed. */
	connected: number;
	/** Set-ups that failed (no channel, timeout, bad handshake), and offers refused (limits, bans). */
	failed: number;
	refused: number;
}

/** Bytes of a BitTorrent handshake. */
const HANDSHAKE_LENGTH = 68;
const PROTOCOL = "BitTorrent protocol";
/** A data channel message (and what we send at once) is at most this: SCTP's portable size. */
const CHUNK = 16 * 1024;
/** Above this many bytes buffered in the channel, sends wait for `bufferedamountlow`. */
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;
/** A peer that lets this much pile up in our queue does not read: closed. */
const MAX_QUEUED = 16 * 1024 * 1024;
/** Largest message accepted from a peer (Chromium's SCTP limit is 256 KiB). */
const MAX_MESSAGE = 256 * 1024;
/** Incoming offers answered, at most, per minute. */
const INCOMING_PER_MINUTE = 20;
/** Peers that went, remembered so a late verdict can still ban them. */
const PAST_PEERS = 256;

/** Our 68-byte handshake. */
export function encodeHandshake(infoHash: Uint8Array, peerId: Uint8Array, reserved: Uint8Array = DEFAULT_RESERVED): Uint8Array {
	const out = new Uint8Array(HANDSHAKE_LENGTH);
	out[0] = PROTOCOL.length;
	for (let i = 0; i < PROTOCOL.length; i++) out[1 + i] = PROTOCOL.charCodeAt(i);
	out.set(reserved.subarray(0, 8), 20);
	out.set(infoHash, 28);
	out.set(peerId, 48);
	return out;
}

/** The remote's handshake, if it is one for `infoHash` (null otherwise). */
export function decodeHandshake(bytes: Uint8Array, infoHash: Uint8Array): HandshakeInfo | null {
	if (bytes.length < HANDSHAKE_LENGTH || bytes[0] !== PROTOCOL.length) return null;
	for (let i = 0; i < PROTOCOL.length; i++) if (bytes[1 + i] !== PROTOCOL.charCodeAt(i)) return null;
	for (let i = 0; i < 20; i++) if (bytes[28 + i] !== infoHash[i]) return null;
	return { reserved: bytes.slice(20, 28), peerId: bytes.slice(48, 68) };
}

/**
 * A data channel after the BitTorrent handshakes: a Transport. Sends are
 * cut into 16 KiB messages and wait while the channel holds more than
 * HIGH_WATER; a peer that lets MAX_QUEUED pile up is closed.
 */
export class RtcTransport extends BufferedTransport {
	readonly remote: HandshakeInfo;
	readonly local: { reserved: Uint8Array };
	private readonly channel: DataChannelLike;
	private queue: Uint8Array[] = [];
	private queued = 0;
	private over = false;
	/** Called once when the transport ends (either side). */
	onEnd: (() => void) | undefined;
	/** Payload bytes received and sent (diagnostics). */
	bytesIn = 0;
	bytesOut = 0;

	constructor(channel: DataChannelLike, remote: HandshakeInfo, local: { reserved: Uint8Array }) {
		super();
		this.channel = channel;
		this.remote = remote;
		this.local = local;
		channel.bufferedAmountLowThreshold = LOW_WATER;
		channel.addEventListener("bufferedamountlow", () => this.flush());
	}

	send(bytes: Uint8Array): void {
		if (this.over || bytes.length === 0) return;
		for (let at = 0; at < bytes.length; at += CHUNK) {
			const part = bytes.subarray(at, Math.min(bytes.length, at + CHUNK));
			this.queue.push(part);
			this.queued += part.length;
		}
		if (this.queued > MAX_QUEUED) {
			this.end(new Error("peer does not read"));
			return;
		}
		this.flush();
	}

	close(): void {
		this.end();
	}

	/** For the link: bytes from the peer. */
	receive(bytes: Uint8Array): void {
		this.bytesIn += bytes.length;
		this.deliver(bytes);
	}

	/** The channel closed or failed, or we close it. */
	end(error?: Error): void {
		if (this.over) return;
		this.over = true;
		this.queue = [];
		this.queued = 0;
		try {
			this.channel.close();
		} catch {
			// Already closed.
		}
		this.finish(error);
		const onEnd = this.onEnd;
		this.onEnd = undefined;
		onEnd?.();
	}

	private flush(): void {
		while (!this.over && this.queue.length > 0 && this.channel.bufferedAmount <= HIGH_WATER) {
			if (this.channel.readyState !== "open") {
				this.end(new Error("channel closed"));
				return;
			}
			const part = this.queue.shift()!;
			this.queued -= part.length;
			try {
				this.channel.send(part);
				this.bytesOut += part.length;
			} catch {
				this.end(new Error("send failed"));
				return;
			}
		}
	}
}

/**
 * Speak the handshake on a data channel: send ours as soon as it is open,
 * read the remote's (it must name `infoHash`), then hand the channel over
 * as an RtcTransport (bytes after the handshake included). Rejects on a bad
 * handshake, a close or the timeout, and closes the channel.
 */
export function rtcHandshake(channel: DataChannelLike, opts: { infoHash: Uint8Array; peerId: Uint8Array; reserved?: Uint8Array; timeoutMs?: number }): Promise<RtcTransport> {
	const reserved = opts.reserved ?? DEFAULT_RESERVED;
	return new Promise((resolve, reject) => {
		channel.binaryType = "arraybuffer";
		let transport: RtcTransport | undefined;
		let head = new Uint8Array(0);
		let done = false;
		const fail = (why: string) => {
			if (transport) {
				transport.end(new Error(why));
				return;
			}
			if (done) return;
			done = true;
			clearTimeout(timer);
			try {
				channel.close();
			} catch {
				// Already closed.
			}
			reject(new Error(why));
		};
		const timer = setTimeout(() => fail("handshake timeout"), opts.timeoutMs ?? 30_000);
		let sent = false;
		const hello = () => {
			if (sent || done) return;
			sent = true;
			try {
				channel.send(encodeHandshake(opts.infoHash, opts.peerId, reserved));
			} catch {
				fail("send failed");
			}
		};
		channel.addEventListener("open", hello);
		channel.addEventListener("close", () => fail("closed"));
		channel.addEventListener("error", () => fail("channel error"));
		channel.addEventListener("message", (event) => {
			const bytes = messageBytes(event.data);
			if (!bytes) {
				fail("bad message");
				return;
			}
			if (transport) {
				transport.receive(bytes);
				return;
			}
			if (done) return;
			const joined = new Uint8Array(head.length + bytes.length);
			joined.set(head);
			joined.set(bytes, head.length);
			head = joined;
			if (head.length < HANDSHAKE_LENGTH) return;
			const remote = decodeHandshake(head, opts.infoHash);
			if (!remote) {
				fail("bad handshake");
				return;
			}
			done = true;
			clearTimeout(timer);
			hello();
			transport = new RtcTransport(channel, remote, { reserved });
			const rest = head.subarray(HANDSHAKE_LENGTH);
			if (rest.length > 0) transport.receive(rest.slice());
			resolve(transport);
		});
		if (channel.readyState === "open") hello();
		else if (channel.readyState === "closing" || channel.readyState === "closed") fail("closed");
	});
}

function messageBytes(data: unknown): Uint8Array | undefined {
	if (data instanceof ArrayBuffer) return data.byteLength <= MAX_MESSAGE ? new Uint8Array(data) : undefined;
	if (ArrayBuffer.isView(data)) return data.byteLength <= MAX_MESSAGE ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : undefined;
	return undefined;
}

/** What the session tells WebPeers, and what it gets from it. */
export interface WebPeersHost {
	infoHash: Uint8Array;
	peerId: Uint8Array;
	/** More peers are worth looking for (offers are made only then). */
	want(): boolean;
	/** Bytes still missing (undefined: unknown), uploaded and downloaded so far. */
	counters(): { left?: number; uploaded: number; downloaded: number };
	/** A peer whose handshake completed: the session attaches it (or closes it). */
	connected(key: string, transport: RtcTransport): void;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

interface PendingOffer {
	offer: RtcOffer;
	tracker: WsTracker;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * The session's WebRTC side: its WebSocket trackers, the offers in flight,
 * the connections being set up and the peers connected (see the top of
 * this file).
 */
export class WebPeers {
	readonly trackers: WsTracker[];
	private readonly opts: Required<Omit<WebRtcOptions, "factory" | "allowLocal">> & Pick<WebRtcOptions, "factory">;
	private readonly host: WebPeersHost;
	private readonly offers = new Map<string, PendingOffer>();
	/** Connections being set up (answer given or received, handshake pending), by remote peer id (hex). */
	private readonly connecting = new Set<string>();
	/** Connected peers: key → remote peer id (hex). */
	private readonly peers = new Map<string, string>();
	private readonly banned = new Set<string>();
	/**
	 * Peers that went: key → remote peer id (hex), the latest PAST_PEERS. A
	 * piece verified after its sender closed may still name it as corrupt.
	 */
	private readonly past = new Map<string, string>();
	private incoming: number[] = [];
	private nextKey = 0;
	private running = false;
	/** Offers being created for an announce. */
	private making = 0;
	private readonly counts = { offersSent: 0, offersReceived: 0, answersReceived: 0, answersSent: 0, connected: 0, failed: 0, refused: 0 };

	constructor(options: WebRtcOptions, host: WebPeersHost) {
		this.host = host;
		this.opts = {
			provider: options.provider,
			trackers: options.trackers,
			factory: options.factory,
			maxPeers: clamp(options.maxPeers ?? 8, 1, 32),
			offersPerAnnounce: clamp(options.offersPerAnnounce ?? 4, 0, MAX_OFFERS_PER_ANNOUNCE),
			offerTimeoutMs: options.offerTimeoutMs ?? 50_000,
			connectTimeoutMs: options.connectTimeoutMs ?? 30_000,
			signalTimeoutMs: options.signalTimeoutMs ?? 15_000,
		};
		this.trackers = webSocketTrackers(options.trackers, options.allowLocal === true).map(
			(url) => new WsTracker({ url, infoHash: host.infoHash, peerId: host.peerId, factory: options.factory }),
		);
	}

	/** Any tracker to use. */
	get enabled(): boolean {
		return this.trackers.length > 0;
	}

	/** Connected WebRTC peers. */
	get size(): number {
		return this.peers.size;
	}

	/**
	 * Something WebRTC may still bring soon (the file-list wait): a tracker
	 * not answered yet, a connection being set up, or offers out while a
	 * tracker says other peers are in its swarm.
	 */
	get pending(): number {
		let n = this.connecting.size;
		for (const t of this.trackers) if (t.pending) n++;
		for (const p of this.offers.values()) if (p.tracker.active && (p.tracker.others ?? 1) > 0) n++;
		return n;
	}

	get stats(): WebRtcStats {
		let announces = 0;
		for (const t of this.trackers) announces += t.stats.announces;
		return {
			trackers: this.trackers.filter((t) => !t.dropped).length,
			trackersDropped: this.trackers.filter((t) => t.dropped).length,
			announces,
			...this.counts,
		};
	}

	/** Join the trackers' swarms (again, after stop()). */
	start(): void {
		if (this.running || this.trackers.length === 0) return;
		this.running = true;
		for (const tracker of this.trackers) {
			tracker.start({
				prepare: () => this.prepare(tracker),
				offer: (t, m) => this.onOffer(t, m),
				answer: (_t, m) => this.onAnswer(m),
				ended: (t) => this.closeOffersOf(t),
				counters: () => this.host.counters(),
			});
		}
	}

	/** Leave the swarms and close every WebRTC connection (the session ends or goes idle). */
	stop(): void {
		if (!this.running) return;
		this.running = false;
		for (const tracker of this.trackers) tracker.stop();
		for (const [id, p] of this.offers) {
			clearTimeout(p.timer);
			p.offer.close();
			this.offers.delete(id);
		}
		// Connected peers are closed by the session (their transports); those being set up fail on their own.
	}

	/**
	 * The tracker that carried these offers went away (IMP-04): nobody can
	 * answer them, so they close now and give their slots back instead of
	 * waiting out offerTimeoutMs. Answered ones (being set up) are not here.
	 */
	private closeOffersOf(tracker: WsTracker): void {
		for (const [id, p] of this.offers) {
			if (p.tracker !== tracker) continue;
			clearTimeout(p.timer);
			this.offers.delete(id);
			p.offer.close();
		}
	}

	/** A peer sent corrupt data: refused for the rest of the session (also when it is already gone). */
	ban(key: string): void {
		const id = this.peers.get(key) ?? this.past.get(key);
		if (id) this.banned.add(id);
	}

	/** Connections we may still open: connected, being set up and offered count. */
	private room(): number {
		return this.opts.maxPeers - this.peers.size - this.connecting.size - this.offers.size - this.making;
	}

	private async prepare(tracker: WsTracker): Promise<{ left?: number; uploaded: number; downloaded: number; offers: OutgoingOffer[] }> {
		const counters = this.host.counters();
		const n = this.running && this.host.want() ? Math.max(0, Math.min(this.opts.offersPerAnnounce, this.room())) : 0;
		this.making += n;
		const made = await Promise.all(
			Array.from({ length: n }, () =>
				closingWithin(this.opts.provider.offer(), this.opts.signalTimeoutMs).then(
					(offer) => offer,
					() => undefined,
				),
			),
		);
		this.making -= n;
		const offers: OutgoingOffer[] = [];
		for (const offer of made) {
			if (!offer) continue;
			// (Its socket may have closed while the offers gathered: they could never be sent.)
			if (!this.running || !tracker.connected || !validSdp(offer.sdp)) {
				offer.close();
				continue;
			}
			const offerId = randomId();
			const id = hex(offerId);
			const timer = setTimeout(() => {
				if (this.offers.get(id)?.offer !== offer) return;
				this.offers.delete(id);
				offer.close();
			}, this.opts.offerTimeoutMs);
			this.offers.set(id, { offer, tracker, timer });
			offers.push({ offerId, sdp: offer.sdp });
		}
		this.counts.offersSent += offers.length;
		return { ...counters, offers };
	}

	/** A peer answered one of our offers. */
	private onAnswer(m: { peerId: Uint8Array; offerId: Uint8Array; sdp: string }): void {
		const id = hex(m.offerId);
		const pending = this.offers.get(id);
		if (!pending) return;
		this.offers.delete(id);
		clearTimeout(pending.timer);
		this.counts.answersReceived++;
		const peer = hex(m.peerId);
		if (!this.running || this.banned.has(peer) || this.connecting.has(peer) || [...this.peers.values()].includes(peer)) {
			this.counts.refused++;
			pending.offer.close();
			return;
		}
		pending.offer.accept(m.sdp);
		this.setUp(peer, pending.offer.channel, () => pending.offer.close());
	}

	/** A peer's offer, relayed by `tracker`: answered while there is room. */
	private onOffer(tracker: WsTracker, m: { peerId: Uint8Array; offerId: Uint8Array; sdp: string }): void {
		this.counts.offersReceived++;
		const now = Date.now();
		this.incoming = this.incoming.filter((t) => t > now - 60_000);
		const peer = hex(m.peerId);
		const busy = this.peers.size + this.connecting.size >= this.opts.maxPeers;
		if (!this.running || busy || this.incoming.length >= INCOMING_PER_MINUTE || this.banned.has(peer) || this.connecting.has(peer) || [...this.peers.values()].includes(peer)) {
			this.counts.refused++;
			return;
		}
		this.incoming.push(now);
		this.connecting.add(peer);
		closingWithin(this.opts.provider.answer(m.sdp), this.opts.signalTimeoutMs).then(
			(answer) => {
				if (!this.running || !validSdp(answer.sdp) || !tracker.sendAnswer(m.peerId, m.offerId, answer.sdp)) {
					answer.close();
					this.connecting.delete(peer);
					this.counts.failed++;
					return;
				}
				this.counts.answersSent++;
				this.connecting.delete(peer);
				this.setUp(peer, answer.channel, () => answer.close());
			},
			() => {
				this.connecting.delete(peer);
				this.counts.failed++;
			},
		);
	}

	/** Wait for the channel and the handshake, then hand the peer to the session. */
	private setUp(peer: string, channel: Promise<DataChannelLike>, teardown: () => void): void {
		this.connecting.add(peer);
		const timeoutMs = this.opts.connectTimeoutMs;
		const started = Date.now();
		within(channel, timeoutMs)
			.then((ch) => rtcHandshake(ch, { infoHash: this.host.infoHash, peerId: this.host.peerId, timeoutMs: Math.max(1_000, timeoutMs - (Date.now() - started)) }))
			.then(
				(transport) => {
					this.connecting.delete(peer);
					if (!this.running || this.banned.has(peer)) {
						transport.close();
						teardown();
						this.counts.refused++;
						return;
					}
					const key = `rtc:${++this.nextKey}`;
					this.peers.set(key, peer);
					this.counts.connected++;
					transport.onEnd = () => {
						this.peers.delete(key);
						this.past.set(key, peer);
						if (this.past.size > PAST_PEERS) this.past.delete(this.past.keys().next().value!);
						teardown();
					};
					this.host.connected(key, transport);
				},
				() => {
					this.connecting.delete(peer);
					this.counts.failed++;
					teardown();
				},
			);
	}
}

function clamp(n: number, lo: number, hi: number): number {
	return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : lo;
}

function randomId(): Uint8Array {
	const id = new Uint8Array(20);
	crypto.getRandomValues(id);
	return id;
}

/** An offer or answer made within `ms`; one that comes later is closed at once (its connection is not wanted). */
function closingWithin<T extends { close(): void }>(promise: Promise<T>, ms: number): Promise<T> {
	let late = false;
	return within(
		promise.then((v) => {
			if (late) v.close();
			return v;
		}),
		ms,
	).catch((e: unknown) => {
		late = true;
		throw e;
	});
}

/** `promise`, or a rejection after `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("timeout")), ms);
		promise.then(
			(v) => {
				clearTimeout(timer);
				resolve(v);
			},
			(e: unknown) => {
				clearTimeout(timer);
				reject(e instanceof Error ? e : new Error("failed"));
			},
		);
	});
}
