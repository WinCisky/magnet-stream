import { DEFAULT_RESERVED } from "./tunnel-client.ts";
import { BufferedTransport, type HandshakeInfo } from "./transport.ts";
import { MAX_OFFERS_PER_ANNOUNCE, WsTracker, validSdp, webSocketTrackers, type OutgoingOffer, type TextSocketFactory } from "./ws-tracker.ts";

export interface DataChannelLike {
	binaryType: string;
	readonly readyState: string;
	readonly bufferedAmount: number;
	bufferedAmountLowThreshold: number;
	send(data: Uint8Array): void;
	close(): void;
	addEventListener(type: "open" | "message" | "close" | "error" | "bufferedamountlow", listener: (event: { data?: unknown }) => void): void;
}

export interface RtcOffer {
	readonly sdp: string;
	accept(answerSdp: string): void;
	readonly channel: Promise<DataChannelLike>;
	close(): void;
}

export interface RtcAnswer {
	readonly sdp: string;
	readonly channel: Promise<DataChannelLike>;
	close(): void;
}

export interface RtcProvider {
	offer(): Promise<RtcOffer>;
	answer(offerSdp: string): Promise<RtcAnswer>;
}

export interface WebRtcOptions {
	provider: RtcProvider;
	trackers: readonly string[];
	allowLocal?: boolean;
	factory?: TextSocketFactory;
	maxPeers?: number;
	offersPerAnnounce?: number;
	offerTimeoutMs?: number;
	connectTimeoutMs?: number;
	signalTimeoutMs?: number;
}

export interface WebRtcStats {
	trackers: number;
	trackersDropped: number;
	announces: number;
	offersSent: number;
	offersReceived: number;
	answersReceived: number;
	answersSent: number;
	connected: number;
	failed: number;
	refused: number;
}

const HANDSHAKE_LENGTH = 68;
const PROTOCOL = "BitTorrent protocol";
const CHUNK = 16 * 1024;
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;
const MAX_QUEUED = 16 * 1024 * 1024;
const MAX_MESSAGE = 256 * 1024;
const INCOMING_PER_MINUTE = 20;
const PAST_PEERS = 256;

export function encodeHandshake(infoHash: Uint8Array, peerId: Uint8Array, reserved: Uint8Array = DEFAULT_RESERVED): Uint8Array {
	const out = new Uint8Array(HANDSHAKE_LENGTH);
	out[0] = PROTOCOL.length;
	for (let i = 0; i < PROTOCOL.length; i++) out[1 + i] = PROTOCOL.charCodeAt(i);
	out.set(reserved.subarray(0, 8), 20);
	out.set(infoHash, 28);
	out.set(peerId, 48);
	return out;
}

export function decodeHandshake(bytes: Uint8Array, infoHash: Uint8Array): HandshakeInfo | null {
	if (bytes.length < HANDSHAKE_LENGTH || bytes[0] !== PROTOCOL.length) return null;
	for (let i = 0; i < PROTOCOL.length; i++) if (bytes[1 + i] !== PROTOCOL.charCodeAt(i)) return null;
	for (let i = 0; i < 20; i++) if (bytes[28 + i] !== infoHash[i]) return null;
	return { reserved: bytes.slice(20, 28), peerId: bytes.slice(48, 68) };
}

export class RtcTransport extends BufferedTransport {
	readonly remote: HandshakeInfo;
	readonly local: { reserved: Uint8Array };
	private readonly channel: DataChannelLike;
	private queue: Uint8Array[] = [];
	private queued = 0;
	private over = false;
	onEnd: (() => void) | undefined;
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

	receive(bytes: Uint8Array): void {
		this.bytesIn += bytes.length;
		this.deliver(bytes);
	}

	end(error?: Error): void {
		if (this.over) return;
		this.over = true;
		this.queue = [];
		this.queued = 0;
		try {
			this.channel.close();
		} catch {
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

export interface WebPeersHost {
	infoHash: Uint8Array;
	peerId: Uint8Array;
	want(): boolean;
	counters(): { left?: number; uploaded: number; downloaded: number };
	connected(key: string, transport: RtcTransport): void;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

interface PendingOffer {
	offer: RtcOffer;
	tracker: WsTracker;
	timer: ReturnType<typeof setTimeout>;
}

export class WebPeers {
	readonly trackers: WsTracker[];
	private readonly opts: Required<Omit<WebRtcOptions, "factory" | "allowLocal">> & Pick<WebRtcOptions, "factory">;
	private readonly host: WebPeersHost;
	private readonly offers = new Map<string, PendingOffer>();
	private readonly connecting = new Set<string>();
	private readonly peers = new Map<string, string>();
	private readonly banned = new Set<string>();
	private readonly past = new Map<string, string>();
	private incoming: number[] = [];
	private nextKey = 0;
	private running = false;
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

	get enabled(): boolean {
		return this.trackers.length > 0;
	}

	get size(): number {
		return this.peers.size;
	}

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

	stop(): void {
		if (!this.running) return;
		this.running = false;
		for (const tracker of this.trackers) tracker.stop();
		for (const [id, p] of this.offers) {
			clearTimeout(p.timer);
			p.offer.close();
			this.offers.delete(id);
		}
	}

	private closeOffersOf(tracker: WsTracker): void {
		for (const [id, p] of this.offers) {
			if (p.tracker !== tracker) continue;
			clearTimeout(p.timer);
			this.offers.delete(id);
			p.offer.close();
		}
	}

	ban(key: string): void {
		const id = this.peers.get(key) ?? this.past.get(key);
		if (id) this.banned.add(id);
	}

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
