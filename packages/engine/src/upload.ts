import { METADATA_PIECE_SIZE } from "./extension.ts";
import { MAX_BLOCK, pieceSizeOf, type Geometry } from "./peer-wire.ts";

export interface PieceSource {
	has(piece: number): boolean;
	pieces?(): Iterable<number>;
	read(piece: number, begin: number, length: number): Uint8Array | Promise<Uint8Array>;
}

export interface UploadOptions {
	source?: PieceSource;
	enabled?: boolean;
	rate?: number;
	regularSlots?: number;
	rechokeMs?: number;
	optimisticMs?: number;
	deliveredWindowMs?: number;
	newPeerMs?: number;
	newPeerWeight?: number;
	maxQueuedRequests?: number;
	maxQueuedBytes?: number;
	flushMs?: number;
	maxReads?: number;
	maxRejects?: number;
	random?: () => number;
}

export const UPLOAD_DEFAULTS = {
	enabled: true,
	rate: 2 * 1024 * 1024,
	regularSlots: 4,
	rechokeMs: 10_000,
	optimisticMs: 30_000,
	deliveredWindowMs: 20_000,
	newPeerMs: 60_000,
	newPeerWeight: 3,
	maxQueuedRequests: 250,
	maxQueuedBytes: 2 * 1024 * 1024,
	flushMs: 2_000,
	maxReads: 16,
	maxRejects: 1_000,
} as const;

export interface ChokerPeer {
	id: string;
	interested: boolean;
	seed: boolean;
	connectedAt: number;
	delivered: number;
}

export interface ChokerOptions {
	regularSlots?: number;
	rechokeMs?: number;
	optimisticMs?: number;
	newPeerMs?: number;
	newPeerWeight?: number;
	random?: () => number;
}

export class Choker {
	regular = new Set<string>();
	optimistic: string | undefined;
	private readonly opts: Required<ChokerOptions>;
	private nextRechoke = -Infinity;
	private nextOptimistic = -Infinity;

	constructor(options: ChokerOptions = {}) {
		this.opts = {
			regularSlots: UPLOAD_DEFAULTS.regularSlots,
			rechokeMs: UPLOAD_DEFAULTS.rechokeMs,
			optimisticMs: UPLOAD_DEFAULTS.optimisticMs,
			newPeerMs: UPLOAD_DEFAULTS.newPeerMs,
			newPeerWeight: UPLOAD_DEFAULTS.newPeerWeight,
			random: Math.random,
			...options,
		};
	}

	tick(peers: readonly ChokerPeer[], now: number): Set<string> {
		const valid = new Map<string, ChokerPeer>();
		for (const p of peers) if (p.interested && !p.seed) valid.set(p.id, p);
		for (const id of [...this.regular]) if (!valid.has(id)) this.regular.delete(id);
		if (now >= this.nextRechoke) {
			const ranked = [...valid.values()].filter((p) => p.delivered > 0).sort((a, b) => b.delivered - a.delivered || a.connectedAt - b.connectedAt);
			this.regular = new Set(ranked.slice(0, Math.max(0, this.opts.regularSlots)).map((p) => p.id));
			this.nextRechoke = now + this.opts.rechokeMs;
		}
		if (this.optimistic !== undefined && (!valid.has(this.optimistic) || this.regular.has(this.optimistic))) this.optimistic = undefined;
		if (this.optimistic === undefined || now >= this.nextOptimistic) {
			const pool = [...valid.values()].filter((p) => !this.regular.has(p.id) && p.id !== this.optimistic);
			const next = this.draw(pool, now);
			if (next !== undefined) {
				this.optimistic = next;
				this.nextOptimistic = now + this.opts.optimisticMs;
			} else if (this.optimistic !== undefined) this.nextOptimistic = now + this.opts.optimisticMs;
		}
		const out = new Set(this.regular);
		if (this.optimistic !== undefined) out.add(this.optimistic);
		return out;
	}

	reset(): void {
		this.regular.clear();
		this.optimistic = undefined;
		this.nextRechoke = -Infinity;
		this.nextOptimistic = -Infinity;
	}

	private draw(pool: readonly ChokerPeer[], now: number): string | undefined {
		if (pool.length === 0) return undefined;
		const weight = (p: ChokerPeer) => (now - p.connectedAt < this.opts.newPeerMs ? Math.max(1, this.opts.newPeerWeight) : 1);
		const total = pool.reduce((n, p) => n + weight(p), 0);
		let r = Math.min(Math.max(this.opts.random(), 0), 0.999999) * total;
		for (const p of pool) {
			r -= weight(p);
			if (r < 0) return p.id;
		}
		return pool[pool.length - 1].id;
	}
}

export class TokenBucket {
	private tokens: number;
	private at: number;
	rate: number;
	readonly burst: number;

	constructor(rate: number, burst: number, now: number) {
		this.rate = Math.max(0, rate);
		this.burst = Math.max(1, burst);
		this.tokens = this.burst;
		this.at = now;
	}

	available(now: number): number {
		this.refill(now);
		return this.tokens;
	}

	take(n: number, now: number): boolean {
		this.refill(now);
		if (n > this.tokens) return false;
		this.tokens -= n;
		return true;
	}

	private refill(now: number): void {
		if (now > this.at) this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) * this.rate) / 1000);
		this.at = Math.max(this.at, now);
	}
}

export type RequestVerdict = "serve" | "choked" | "no_metadata" | "bad_piece" | "too_large" | "bad_range" | "missing" | "queue_full";

export interface RequestContext {
	choking: boolean;
	geometry: Geometry | undefined;
	available(piece: number): boolean;
	queued: number;
	queuedBytes: number;
	maxQueued: number;
	maxQueuedBytes: number;
}

export function checkRequest(r: { piece: number; begin: number; length: number }, ctx: RequestContext): RequestVerdict {
	if (ctx.choking) return "choked";
	const g = ctx.geometry;
	if (!g) return "no_metadata";
	if (!Number.isInteger(r.piece) || r.piece < 0 || r.piece >= g.pieceCount) return "bad_piece";
	if (!Number.isInteger(r.length) || r.length < 1 || r.length > MAX_BLOCK) return "too_large";
	if (!Number.isInteger(r.begin) || r.begin < 0 || r.begin + r.length > pieceSizeOf(g, r.piece)) return "bad_range";
	if (!ctx.available(r.piece)) return "missing";
	if (ctx.queued + 1 > ctx.maxQueued || ctx.queuedBytes + r.length > ctx.maxQueuedBytes) return "queue_full";
	return "serve";
}

export interface UploadPeer {
	readonly fast: boolean;
	readonly closed: boolean;
	readonly isSeed: boolean;
	readonly peerInterested: boolean;
	readonly amChoking: boolean;
	has(piece: number): boolean;
	chokePeer(): void;
	unchokePeer(): void;
	sendHave(piece: number): void;
	sendPiece(piece: number, begin: number, data: Uint8Array): void;
	rejectRequest(piece: number, begin: number, length: number): void;
	sendMetadataPiece(piece: number, totalSize: number, data: Uint8Array): boolean;
	rejectMetadata(piece: number): void;
}

interface Request {
	piece: number;
	begin: number;
	length: number;
}

interface PeerState {
	id: string;
	peer: UploadPeer;
	connectedAt: number;
	queue: Request[];
	reading: Map<string, Request>;
	queuedBytes: number;
	rejects: number;
	history: [number, number][];
	uploaded: number;
}

export interface UploadStats {
	bytes: number;
	blocks: number;
	rejected: number;
	ignored: number;
	refused: Record<string, number>;
	metadataPieces: number;
	metadataRejected: number;
	unchokes: number;
	reads: number;
}

const key = (piece: number, begin: number) => `${piece}:${begin}`;

export class Uploader {
	readonly stats: UploadStats = { bytes: 0, blocks: 0, rejected: 0, ignored: 0, refused: {}, metadataPieces: 0, metadataRejected: 0, unchokes: 0, reads: 0 };
	onSent: ((id: string, bytes: number) => void) | undefined;
	private readonly opts: Required<Omit<UploadOptions, "source" | "random">> & Pick<UploadOptions, "source" | "random">;
	private readonly now: () => number;
	private readonly peers = new Map<string, PeerState>();
	private readonly choker: Choker;
	private readonly bucket: TokenBucket;
	private readonly availableSet = new Set<number>();
	private geometry: Geometry | undefined;
	private infoDict: Uint8Array | undefined;
	private setting: boolean;
	private active = false;
	private reads = 0;
	private turn = 0;

	constructor(options: UploadOptions = {}, now: () => number = Date.now) {
		this.opts = { ...UPLOAD_DEFAULTS, ...options };
		this.now = now;
		this.setting = this.opts.enabled;
		this.choker = new Choker({
			regularSlots: this.opts.regularSlots,
			rechokeMs: this.opts.rechokeMs,
			optimisticMs: this.opts.optimisticMs,
			newPeerMs: this.opts.newPeerMs,
			newPeerWeight: this.opts.newPeerWeight,
			...(this.opts.random ? { random: this.opts.random } : {}),
		});
		const rate = Math.max(MAX_BLOCK, this.opts.rate);
		this.bucket = new TokenBucket(rate, Math.max(METADATA_PIECE_SIZE, MAX_BLOCK, rate / 2), now());
	}

	get on(): boolean {
		return this.setting && this.opts.source !== undefined;
	}

	get enabled(): boolean {
		return this.setting;
	}

	get isActive(): boolean {
		return this.active;
	}

	get unchoked(): number {
		let n = 0;
		for (const s of this.peers.values()) if (!s.peer.amChoking && !s.peer.closed) n++;
		return n;
	}

	get availableCount(): number {
		return this.availableSet.size;
	}

	isAvailable(piece: number): boolean {
		return this.availableSet.has(piece);
	}

	setEnabled(on: boolean): void {
		if (on === this.setting) return;
		this.setting = on;
		if (!this.on) {
			this.chokeAll();
			return;
		}
		for (const s of this.peers.values()) for (const piece of this.availableSet) if (!s.peer.has(piece)) s.peer.sendHave(piece);
	}

	setInfo(geometry: Geometry, infoDict?: Uint8Array): void {
		this.geometry = geometry;
		if (infoDict && infoDict.length > 0) this.infoDict = infoDict;
		for (const piece of this.opts.source?.pieces?.() ?? []) this.offer(piece);
	}

	get metadataSize(): number | undefined {
		return this.on ? this.infoDict?.length : undefined;
	}

	offer(piece: number): boolean {
		const g = this.geometry;
		const source = this.opts.source;
		if (!g || !source || !Number.isInteger(piece) || piece < 0 || piece >= g.pieceCount) return false;
		if (this.availableSet.has(piece) || !source.has(piece)) return false;
		this.availableSet.add(piece);
		if (this.on) for (const s of this.peers.values()) if (!s.peer.closed && !s.peer.has(piece)) s.peer.sendHave(piece);
		return true;
	}

	bitfield(): Uint8Array | undefined {
		const g = this.geometry;
		if (!this.on || !g || this.availableSet.size === 0) return undefined;
		const bits = new Uint8Array(Math.ceil(g.pieceCount / 8));
		for (const p of this.availableSet) bits[p >> 3] |= 0x80 >> (p & 7);
		return bits;
	}

	add(id: string, peer: UploadPeer, connectedAt = this.now()): void {
		this.peers.set(id, { id, peer, connectedAt, queue: [], reading: new Map(), queuedBytes: 0, rejects: 0, history: [], uploaded: 0 });
	}

	remove(id: string): void {
		this.peers.delete(id);
	}

	onRequest(id: string, piece: number, begin: number, length: number): void {
		const s = this.peers.get(id);
		if (!s) return;
		if (!this.on) {
			this.refuse(s, { piece, begin, length }, "off", false);
			return;
		}
		const verdict = checkRequest(
			{ piece, begin, length },
			{
				choking: s.peer.amChoking,
				geometry: this.geometry,
				available: (p) => this.availableSet.has(p),
				queued: s.queue.length + s.reading.size,
				queuedBytes: s.queuedBytes,
				maxQueued: this.opts.maxQueuedRequests,
				maxQueuedBytes: this.opts.maxQueuedBytes,
			},
		);
		if (verdict !== "serve") {
			this.refuse(s, { piece, begin, length }, verdict, true);
			return;
		}
		const k = key(piece, begin);
		if (s.reading.has(k) || s.queue.some((r) => r.piece === piece && r.begin === begin)) return;
		s.queue.push({ piece, begin, length });
		s.queuedBytes += length;
		this.pump();
	}

	onCancel(id: string, piece: number, begin: number, length: number): void {
		const s = this.peers.get(id);
		if (!s) return;
		const k = key(piece, begin);
		const at = s.queue.findIndex((r) => r.piece === piece && r.begin === begin && r.length === length);
		let found: Request | undefined;
		if (at >= 0) found = s.queue.splice(at, 1)[0];
		else if (s.reading.get(k)?.length === length) {
			found = s.reading.get(k);
			s.reading.delete(k);
		}
		if (!found) return;
		s.queuedBytes -= found.length;
		if (s.peer.fast) s.peer.rejectRequest(piece, begin, length);
	}

	onMetadataRequest(id: string, piece: number): void {
		const s = this.peers.get(id);
		if (!s) return;
		const info = this.infoDict;
		const pieces = info ? Math.ceil(info.length / METADATA_PIECE_SIZE) : 0;
		if (!this.on || !info || !Number.isInteger(piece) || piece < 0 || piece >= pieces) {
			this.stats.metadataRejected++;
			s.peer.rejectMetadata(piece);
			return;
		}
		const data = info.subarray(piece * METADATA_PIECE_SIZE, (piece + 1) * METADATA_PIECE_SIZE);
		if (!this.bucket.take(data.length, this.now())) {
			this.stats.metadataRejected++;
			s.peer.rejectMetadata(piece);
			return;
		}
		if (s.peer.sendMetadataPiece(piece, info.length, data)) this.stats.metadataPieces++;
	}

	tick(active: boolean, delivered: (id: string) => number, now = this.now()): void {
		for (const s of this.peers.values()) this.sample(s, delivered(s.id), now);
		this.active = active;
		if (!this.on || !active) {
			this.chokeAll();
			return;
		}
		const window = this.opts.deliveredWindowMs;
		const views: ChokerPeer[] = [];
		for (const s of this.peers.values()) {
			if (s.peer.closed || !s.peer.peerInterested) continue;
			views.push({ id: s.id, interested: true, seed: s.peer.isSeed, connectedAt: s.connectedAt, delivered: this.deliveredSince(s, now - window, delivered(s.id)) });
		}
		const keep = this.choker.tick(views, now);
		for (const s of this.peers.values()) {
			if (s.peer.closed) continue;
			if (keep.has(s.id)) {
				if (s.peer.amChoking) {
					s.peer.unchokePeer();
					this.stats.unchokes++;
				}
			} else if (!s.peer.amChoking) this.choke(s);
		}
		this.pump();
	}

	chokeAll(): void {
		this.choker.reset();
		for (const s of this.peers.values()) if (!s.peer.amChoking || s.queue.length > 0 || s.reading.size > 0) this.choke(s);
	}

	reset(): void {
		this.chokeAll();
		this.peers.clear();
		this.active = false;
	}

	uploadedTo(id: string): number {
		return this.peers.get(id)?.uploaded ?? 0;
	}

	queuedFor(id: string): number {
		const s = this.peers.get(id);
		return s ? s.queue.length + s.reading.size : 0;
	}

	private choke(s: PeerState): void {
		if (!s.peer.closed && !s.peer.amChoking) s.peer.chokePeer();
		for (const r of [...s.queue, ...s.reading.values()]) if (s.peer.fast && !s.peer.closed) s.peer.rejectRequest(r.piece, r.begin, r.length);
		s.queue = [];
		s.reading.clear();
		s.queuedBytes = 0;
	}

	private refuse(s: PeerState, r: Request, why: string, answer: boolean): void {
		this.stats.refused[why] = (this.stats.refused[why] ?? 0) + 1;
		if (answer && s.peer.fast && s.rejects < this.opts.maxRejects) {
			s.rejects++;
			this.stats.rejected++;
			s.peer.rejectRequest(r.piece, r.begin, r.length);
		} else this.stats.ignored++;
	}

	private sample(s: PeerState, total: number, now: number): void {
		const last = s.history[s.history.length - 1];
		if (!last || now - last[0] >= 1_000) s.history.push([now, total]);
		const cutoff = now - this.opts.deliveredWindowMs - 2_000;
		while (s.history.length > 1 && s.history[1][0] <= cutoff) s.history.shift();
	}

	private deliveredSince(s: PeerState, from: number, total: number): number {
		let base = s.history[0]?.[1] ?? total;
		for (const [at, value] of s.history) {
			if (at > from) break;
			base = value;
		}
		return Math.max(0, total - base);
	}

	private pump(): void {
		const source = this.opts.source;
		if (!this.on || !this.active || !source) return;
		const states = [...this.peers.values()];
		if (states.length === 0) return;
		const now = this.now();
		let idle = 0;
		while (this.reads < this.opts.maxReads && idle < states.length) {
			const s = states[this.turn++ % states.length];
			const r = s.queue[0];
			if (!r || s.peer.closed || s.peer.amChoking) {
				idle++;
				continue;
			}
			idle = 0;
			if (!source.has(r.piece)) {
				s.queue.shift();
				s.queuedBytes -= r.length;
				this.refuse(s, r, "missing", true);
				continue;
			}
			if (!this.bucket.take(r.length, now)) return;
			s.queue.shift();
			this.read(s, r, source);
		}
	}

	private read(s: PeerState, r: Request, source: PieceSource): void {
		const k = key(r.piece, r.begin);
		s.reading.set(k, r);
		this.reads++;
		this.stats.reads++;
		let pending: Uint8Array | Promise<Uint8Array>;
		try {
			pending = source.read(r.piece, r.begin, r.length);
		} catch (e) {
			pending = Promise.reject(e);
		}
		void Promise.resolve(pending).then(
			(data) => this.served(s, r, k, data),
			() => this.served(s, r, k, undefined),
		);
	}

	private served(s: PeerState, r: Request, k: string, data: Uint8Array | undefined): void {
		this.reads--;
		if (s.reading.get(k) !== r || this.peers.get(s.id) !== s) {
			this.pump();
			return;
		}
		s.reading.delete(k);
		s.queuedBytes -= r.length;
		if (s.peer.closed || s.peer.amChoking || !this.on || !this.active) return;
		if (!(data instanceof Uint8Array) || data.length !== r.length) {
			this.refuse(s, r, "read_failed", true);
		} else {
			s.peer.sendPiece(r.piece, r.begin, data);
			s.uploaded += data.length;
			this.stats.bytes += data.length;
			this.stats.blocks++;
			this.onSent?.(s.id, data.length);
		}
		this.pump();
	}
}
