import {
	ExtensionError,
	LOCAL_EXTENSIONS,
	decodeHandshake,
	decodeMetadataMessage,
	decodePex,
	encodeMetadataData,
	encodeMetadataReject,
	encodeOurHandshake,
	type ExtensionHandshake,
	type ExtensionName,
	type MetadataMessage,
	type PexMessage,
} from "./extension.ts";
import { HolepunchError, decodeHolepunch, encodeHolepunch, type HolepunchMessage } from "./holepunch.ts";
import {
	MSG,
	RESERVED_EXTENSION,
	RESERVED_FAST,
	RESERVED_V2,
	WireParser,
	WireProtocolError,
	checkBitfield,
	encodeHashRequest,
	encodeMessage,
	encodeRequest,
	keepAlive,
	pieceSizeOf,
	type Geometry,
	type HashRequest,
	type WireMessage,
} from "./peer-wire.ts";
import type { Transport } from "./transport.ts";
import type { UploadPeer } from "./upload.ts";

export interface PeerEvents {
	unchoke?(): void;
	choke?(): void;
	have?(): void;
	block?(piece: number, begin: number, data: Uint8Array): void;
	reject?(piece: number, begin: number, length: number): void;
	extensions?(handshake: ExtensionHandshake): void;
	metadata?(message: MetadataMessage): void;
	pex?(message: PexMessage): void;
	holepunch?(message: HolepunchMessage): void;
	hashes?(request: HashRequest, hashes: Uint8Array): void;
	hashReject?(request: HashRequest): void;
	request?(piece: number, begin: number, length: number): void;
	cancelRequest?(piece: number, begin: number, length: number): void;
	interest?(interested: boolean): void;
	metadataRequest?(piece: number): void;
	close?(error?: Error): void;
}

export interface PeerConnectionOptions {
	geometry?: Geometry;
	events?: PeerEvents;
	keepAliveMs?: number;
	reqq?: number;
	bitfield?: Uint8Array;
	metadataSize?: number;
}

const MAX_EARLY_HAVES = 100_000;
export const DEFAULT_REQQ = 250;

const blockKey = (piece: number, begin: number) => `${piece}:${begin}`;
const bit = (r: Uint8Array, b: { byte: number; mask: number }) => (r[b.byte] & b.mask) !== 0;

export class PeerConnection implements UploadPeer {
	readonly transport: Transport;
	readonly fast: boolean;
	readonly extended: boolean;
	readonly v2: boolean;
	geometry: Geometry | undefined;
	peerChoking = true;
	amInterested = false;
	closed = false;
	events: PeerEvents;
	remoteExtensions: ExtensionHandshake | undefined;
	unsolicited = 0;
	downloaded = 0;
	readonly connectedAt = Date.now();
	unchokedAt = 0;
	lastBlockAt = 0;
	rejects = 0;
	amChoking = true;
	peerInterested = false;
	uploaded = 0;

	private readonly parser: WireParser;
	private bits: Uint8Array | undefined;
	private earlyHaves: Set<number> | undefined = new Set();
	private haveAll = false;
	private readonly outstanding = new Map<string, number>();
	private keepAliveTimer: ReturnType<typeof setInterval> | undefined;
	lastSentAt = Date.now();

	constructor(transport: Transport, options: PeerConnectionOptions = {}) {
		this.transport = transport;
		this.events = options.events ?? {};
		this.parser = new WireParser(options.geometry);
		this.fast = bit(transport.local.reserved, RESERVED_FAST) && bit(transport.remote.reserved, RESERVED_FAST);
		this.extended = bit(transport.local.reserved, RESERVED_EXTENSION) && bit(transport.remote.reserved, RESERVED_EXTENSION);
		this.v2 = bit(transport.remote.reserved, RESERVED_V2);
		const keepAliveMs = options.keepAliveMs ?? 60_000;
		if (keepAliveMs > 0) this.keepAliveTimer = setInterval(() => this.write(keepAlive()), keepAliveMs);
		const setup: Uint8Array[] = [];
		const bits = options.bitfield && options.geometry && options.bitfield.length === Math.ceil(options.geometry.pieceCount / 8) ? options.bitfield : undefined;
		if (bits && this.fast && isFull(bits, options.geometry!.pieceCount)) setup.push(encodeMessage(MSG.HAVE_ALL));
		else if (bits && bits.some((b) => b !== 0)) setup.push(encodeMessage(MSG.BITFIELD, bits));
		else if (this.fast) setup.push(encodeMessage(MSG.HAVE_NONE));
		if (this.extended) setup.push(extendedMessage(0, encodeOurHandshake({ reqq: options.reqq, metadataSize: options.metadataSize })));
		if (setup.length > 0) this.write(concat(setup));
		if (options.geometry) this.setGeometry(options.geometry);
		queueMicrotask(() => transport.attach({ data: (bytes) => this.onData(bytes), close: (error) => this.shutdown(error) }));
	}

	setGeometry(geometry: Geometry): void {
		if (this.closed) return;
		const first = this.geometry === undefined;
		this.geometry = { ...geometry };
		this.parser.setGeometry(this.geometry);
		if (!first) return;
		try {
			if (this.bits) checkBitfield(this.bits, geometry.pieceCount);
			else this.bits = new Uint8Array(Math.ceil(geometry.pieceCount / 8));
			for (const piece of this.earlyHaves ?? []) {
				if (piece >= geometry.pieceCount) throw new WireProtocolError(`have for piece ${piece} of ${geometry.pieceCount}`);
				this.bits[piece >> 3] |= 0x80 >> (piece & 7);
			}
			this.earlyHaves = undefined;
		} catch (e) {
			this.fail(e as WireProtocolError);
		}
	}

	has(piece: number): boolean {
		if (piece < 0 || (this.geometry && piece >= this.geometry.pieceCount)) return false;
		if (this.haveAll) return true;
		if (this.earlyHaves?.has(piece)) return true;
		return this.bits !== undefined && (this.bits[piece >> 3] & (0x80 >> (piece & 7))) !== 0;
	}

	get isSeed(): boolean {
		if (this.haveAll) return true;
		const g = this.geometry;
		return g !== undefined && this.pieceCount === g.pieceCount;
	}

	get pieceCount(): number {
		const g = this.geometry;
		if (!g) return 0;
		if (this.haveAll) return g.pieceCount;
		let n = 0;
		for (let p = 0; p < g.pieceCount; p++) if (this.has(p)) n++;
		return n;
	}

	get outstandingRequests(): number {
		return this.outstanding.size;
	}

	get outstandingBytes(): number {
		let n = 0;
		for (const length of this.outstanding.values()) n += length;
		return n;
	}

	get reqq(): number {
		return this.remoteExtensions?.reqq ?? DEFAULT_REQQ;
	}

	supports(name: ExtensionName | string): boolean {
		return (this.remoteExtensions?.m.get(name) ?? 0) > 0;
	}

	interested(): void {
		if (this.amInterested) return;
		this.amInterested = true;
		this.write(encodeMessage(MSG.INTERESTED));
	}

	notInterested(): void {
		if (!this.amInterested) return;
		this.amInterested = false;
		this.write(encodeMessage(MSG.NOT_INTERESTED));
	}

	request(blocks: readonly (readonly [piece: number, begin: number, length: number])[]): number {
		const g = this.geometry;
		if (!g) return 0;
		const parts: Uint8Array[] = [];
		for (const [piece, begin, length] of blocks) {
			if (piece >= g.pieceCount || length <= 0 || length > 16 * 1024) continue;
			if (begin + length > pieceSizeOf(g, piece)) continue;
			const key = blockKey(piece, begin);
			if (this.outstanding.has(key)) continue;
			this.outstanding.set(key, length);
			parts.push(encodeRequest(MSG.REQUEST, piece, begin, length));
		}
		if (parts.length > 0) this.write(concat(parts));
		return parts.length;
	}

	isOutstanding(piece: number, begin: number): boolean {
		return this.outstanding.has(blockKey(piece, begin));
	}

	cancel(piece: number, begin: number, urgent = true): boolean {
		const key = blockKey(piece, begin);
		const length = this.outstanding.get(key);
		if (length === undefined) return false;
		this.outstanding.delete(key);
		this.write(encodeRequest(MSG.CANCEL, piece, begin, length), urgent);
		return true;
	}

	sendExtended(name: ExtensionName | string, payload: Uint8Array): boolean {
		const id = this.remoteExtensions?.m.get(name);
		if (!id) return false;
		this.write(extendedMessage(id, payload));
		return true;
	}

	sendHolepunch(message: HolepunchMessage, mode: "normal" | "lazy" = "normal"): boolean {
		const id = this.remoteExtensions?.m.get("ut_holepunch");
		if (!id) return false;
		this.write(extendedMessage(id, encodeHolepunch(message)), mode);
		return true;
	}

	requestHashes(request: HashRequest): void {
		this.write(encodeHashRequest(MSG.HASH_REQUEST, request));
	}

	chokePeer(): void {
		if (this.amChoking) return;
		this.amChoking = true;
		this.write(encodeMessage(MSG.CHOKE), "lazy");
	}

	unchokePeer(): void {
		if (!this.amChoking) return;
		this.amChoking = false;
		this.write(encodeMessage(MSG.UNCHOKE), "lazy");
	}

	sendHave(piece: number): void {
		const payload = new Uint8Array(4);
		new DataView(payload.buffer).setUint32(0, piece);
		this.write(encodeMessage(MSG.HAVE, payload), "lazy");
	}

	sendPiece(piece: number, begin: number, data: Uint8Array): void {
		const payload = new Uint8Array(8 + data.length);
		const view = new DataView(payload.buffer);
		view.setUint32(0, piece);
		view.setUint32(4, begin);
		payload.set(data, 8);
		this.uploaded += data.length;
		this.write(encodeMessage(MSG.PIECE, payload), "lazy");
	}

	rejectRequest(piece: number, begin: number, length: number): void {
		if (!this.fast) return;
		this.write(encodeRequest(MSG.REJECT, piece, begin, length), "lazy");
	}

	sendMetadataPiece(piece: number, totalSize: number, data: Uint8Array): boolean {
		const id = this.remoteExtensions?.m.get("ut_metadata");
		if (!id) return false;
		this.write(extendedMessage(id, encodeMetadataData(piece, totalSize, data)), "lazy");
		return true;
	}

	rejectMetadata(piece: number): void {
		const id = this.remoteExtensions?.m.get("ut_metadata");
		if (id) this.write(extendedMessage(id, encodeMetadataReject(piece)), "lazy");
	}

	close(): void {
		this.shutdown();
		this.transport.close();
	}

	sendKeepAlive(): void {
		this.write(keepAlive());
	}

	private write(bytes: Uint8Array, mode: "normal" | "urgent" | "lazy" | boolean = "normal"): void {
		if (this.closed || this.transport.closed) return;
		this.lastSentAt = Date.now();
		const how = mode === true ? "urgent" : mode === false ? "normal" : mode;
		if (how === "urgent" && this.transport.sendUrgent) this.transport.sendUrgent(bytes);
		else if (how === "lazy" && this.transport.sendLazy) this.transport.sendLazy(bytes);
		else this.transport.send(bytes);
	}

	private fail(error: WireProtocolError): void {
		this.shutdown(error);
		this.transport.close();
	}

	private onData(bytes: Uint8Array): void {
		if (this.closed) return;
		let messages: WireMessage[];
		try {
			messages = this.parser.push(bytes);
		} catch (e) {
			this.fail(e instanceof WireProtocolError ? e : new WireProtocolError(String(e)));
			return;
		}
		for (const m of messages) {
			if (this.closed) return;
			this.onMessage(m);
		}
	}

	private onMessage(m: WireMessage): void {
		switch (m.type) {
			case "choke":
				this.peerChoking = true;
				if (!this.fast) this.outstanding.clear();
				this.events.choke?.();
				return;
			case "unchoke":
				if (this.peerChoking) this.unchokedAt = Date.now();
				this.peerChoking = false;
				this.events.unchoke?.();
				return;
			case "have":
				if (this.bits && !this.earlyHaves) this.bits[m.piece >> 3] |= 0x80 >> (m.piece & 7);
				else if (this.earlyHaves && this.earlyHaves.size < MAX_EARLY_HAVES) this.earlyHaves.add(m.piece);
				this.events.have?.();
				return;
			case "bitfield":
				this.bits = m.bits;
				if (this.earlyHaves) this.earlyHaves.clear();
				this.events.have?.();
				return;
			case "have_all":
				this.haveAll = true;
				this.events.have?.();
				return;
			case "have_none":
				this.haveAll = false;
				this.earlyHaves?.clear();
				if (this.geometry) this.bits = new Uint8Array(Math.ceil(this.geometry.pieceCount / 8));
				else this.bits = undefined;
				this.events.have?.();
				return;
			case "piece": {
				const key = blockKey(m.piece, m.begin);
				if (this.outstanding.get(key) !== m.data.length) {
					this.unsolicited++;
					return;
				}
				this.outstanding.delete(key);
				this.downloaded += m.data.length;
				this.lastBlockAt = Date.now();
				this.events.block?.(m.piece, m.begin, m.data);
				return;
			}
			case "reject": {
				const key = blockKey(m.piece, m.begin);
				if (!this.outstanding.delete(key)) return;
				this.rejects++;
				this.events.reject?.(m.piece, m.begin, m.length);
				return;
			}
			case "extended":
				this.onExtended(m.id, m.payload);
				return;
			case "hashes":
				this.events.hashes?.(m.request, m.hashes);
				return;
			case "hash_reject":
				this.events.hashReject?.(m.request);
				return;
			case "hash_request":
				this.write(encodeHashRequest(MSG.HASH_REJECT, m.request), "lazy");
				return;
			case "request":
				this.events.request?.(m.piece, m.begin, m.length);
				return;
			case "cancel":
				this.events.cancelRequest?.(m.piece, m.begin, m.length);
				return;
			case "interested":
			case "not_interested": {
				const interested = m.type === "interested";
				if (interested === this.peerInterested) return;
				this.peerInterested = interested;
				this.events.interest?.(interested);
				return;
			}
			default:
				return;
		}
	}

	private onExtended(id: number, payload: Uint8Array): void {
		try {
			if (id === 0) {
				this.remoteExtensions = decodeHandshake(payload);
				this.events.extensions?.(this.remoteExtensions);
			} else if (id === LOCAL_EXTENSIONS.ut_metadata) {
				const msg = decodeMetadataMessage(payload);
				if (msg.type === "request") {
					if (this.events.metadataRequest) this.events.metadataRequest(msg.piece);
					else this.rejectMetadata(msg.piece);
				} else this.events.metadata?.(msg);
			} else if (id === LOCAL_EXTENSIONS.ut_pex) {
				this.events.pex?.(decodePex(payload));
			} else if (id === LOCAL_EXTENSIONS.ut_holepunch) {
				const msg = decodeHolepunch(payload);
				if (msg.type === "rendezvous") this.sendHolepunch({ type: "error", address: msg.address, error: HolepunchError.NOT_CONNECTED }, "lazy");
				else this.events.holepunch?.(msg);
			}
		} catch (e) {
			if (!(e instanceof ExtensionError)) throw e;
		}
	}

	private shutdown(error?: Error): void {
		if (this.closed) return;
		this.closed = true;
		if (this.keepAliveTimer !== undefined) clearInterval(this.keepAliveTimer);
		this.outstanding.clear();
		this.events.close?.(error);
	}
}

function extendedMessage(id: number, payload: Uint8Array): Uint8Array {
	const body = new Uint8Array(1 + payload.length);
	body[0] = id;
	body.set(payload, 1);
	return encodeMessage(MSG.EXTENDED, body);
}

function isFull(bits: Uint8Array, pieceCount: number): boolean {
	for (let p = 0; p < pieceCount; p++) if ((bits[p >> 3] & (0x80 >> (p & 7))) === 0) return false;
	return true;
}

function concat(parts: Uint8Array[]): Uint8Array {
	if (parts.length === 1) return parts[0];
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}
