import {
	AnnounceStatus,
	CLIENT_CONN_MAX,
	CLIENT_CONN_MIN,
	CLOSE_SLOT_GRACE_MS,
	CloseReason,
	FAILED_CONNECT_HOLD_MS,
	FailReason,
	GATEWAY_CONN_MIN,
	MAX_ANNOUNCE_TRACKERS,
	MAX_CONNECTIONS_PER_SOCKET,
	SUBPROTOCOL,
	Transport,
	decodeMessage,
	encodeFrames,
	formatAddress,
	isTrackerUrlText,
	parseAddress,
	type Frame,
	type PeerAddress,
} from "@magnet-stream/tunnel-protocol";
import { BufferedTransport, type HandshakeInfo } from "./transport.ts";
import { UpstreamBatcher, type FlushMode } from "./upstream.ts";

export { AnnounceStatus, type AnnounceStatusCode } from "@magnet-stream/tunnel-protocol";

export interface WebSocketLike {
	binaryType: string;
	readonly readyState: number;
	readonly protocol: string;
	send(data: Uint8Array): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: "open" | "close" | "error" | "message", listener: (event: { data?: unknown; code?: number }) => void): void;
}

export type WebSocketFactory = (url: string, protocols: string) => WebSocketLike;

export interface OpenRequest {
	address: PeerAddress | string;
	infoHash: Uint8Array;
	peerId: Uint8Array;
	reserved?: Uint8Array;
	timeoutMs?: number;
	transport?: number;
	urgent?: boolean;
}

export interface AnnounceRequest {
	infoHash: Uint8Array;
	peerId: Uint8Array;
	reserved?: Uint8Array;
	trackers?: readonly string[];
	timeoutMs?: number;
}

export interface AcceptedPeer {
	transport: TunnelTransport;
	infoHash: Uint8Array;
	address: string;
	peerTransport: number;
}

export interface TunnelStats {
	messagesSent: number;
	framesSent: number;
	messagesReceived: number;
	framesReceived: number;
	bytesSent: number;
	bytesReceived: number;
	lazyMessages: number;
}

export interface TunnelClientOptions {
	maxConnections?: number;
	batchMs?: number;
	lazyMs?: number;
	now?: () => number;
}

export class TunnelOpenError extends Error {
	readonly reason: number;
	constructor(reason: number, message?: string) {
		super(message ?? `tunnel open failed: ${failReasonName(reason)}`);
		this.name = "TunnelOpenError";
		this.reason = reason;
	}
}

export type TunnelConnectFailure = "error" | "timeout" | "subprotocol";

export class TunnelConnectError extends Error {
	readonly kind: TunnelConnectFailure;
	constructor(kind: TunnelConnectFailure, message: string) {
		super(message);
		this.name = "TunnelConnectError";
		this.kind = kind;
	}
}

export class TunnelSessionError extends Error {
	readonly code: number;
	constructor(code: number, message: string) {
		super(message);
		this.name = "TunnelSessionError";
		this.code = code;
	}
}

export class TunnelAnnounceTimeoutError extends Error {
	constructor() {
		super("no answer to announce");
		this.name = "TunnelAnnounceTimeoutError";
	}
}

export class TunnelClosedError extends Error {
	readonly reason: number;
	constructor(reason: number) {
		super(`tunnel connection closed: ${closeReasonName(reason)}`);
		this.name = "TunnelClosedError";
		this.reason = reason;
	}
}

export function failReasonName(code: number): string {
	return Object.entries(FailReason).find(([, v]) => v === code)?.[0].toLowerCase() ?? `code_${code}`;
}

export function closeReasonName(code: number): string {
	return Object.entries(CloseReason).find(([, v]) => v === code)?.[0].toLowerCase() ?? `code_${code}`;
}

export const DEFAULT_RESERVED = Uint8Array.of(0, 0, 0, 0, 0, 0x10, 0, 0x04);
const MAX_DATA_FRAME = 256 * 1024;
const WS_OPEN = 1;

interface Pending {
	resolve(t: TunnelTransport): void;
	reject(e: Error): void;
	timer: ReturnType<typeof setTimeout>;
	reserved: Uint8Array;
	startedAt: number;
}

export class TunnelClient {
	readonly stats: TunnelStats = { messagesSent: 0, framesSent: 0, messagesReceived: 0, framesReceived: 0, bytesSent: 0, bytesReceived: 0, lazyMessages: 0 };
	private readonly ws: WebSocketLike;
	private readonly pending = new Map<number, Pending>();
	private readonly transports = new Map<number, TunnelTransport>();
	private held: number[] = [];
	private readonly now: () => number;
	private nextConn = CLIENT_CONN_MIN;
	private ended: Error | undefined;
	private readonly batcher: UpstreamBatcher | undefined;
	onClose: ((error?: Error) => void) | undefined;
	onAccept: ((peer: AcceptedPeer) => void) | undefined;
	onAnnounced: ((infoHash: Uint8Array, status: number) => void) | undefined;
	private readonly announces = new Map<string, Uint8Array>();
	private readonly active = new Set<string>();
	private readonly announceWaits = new Map<string, { resolve(status: number): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }[]>();

	readonly maxConnections: number;

	constructor(ws: WebSocketLike, options: TunnelClientOptions = {}) {
		this.ws = ws;
		this.now = options.now ?? Date.now;
		this.maxConnections = options.maxConnections ?? MAX_CONNECTIONS_PER_SOCKET;
		if (options.batchMs !== undefined && options.batchMs > 0) {
			this.batcher = new UpstreamBatcher({ intervalMs: options.batchMs, lazyMs: options.lazyMs, send: (frames) => this.writeNow(frames) });
		}
		ws.binaryType = "arraybuffer";
		ws.addEventListener("message", (e) => this.onMessage(e.data));
		ws.addEventListener("close", (e) => this.end(new TunnelSessionError(e.code ?? 1005, `tunnel WebSocket closed (${e.code ?? "?"})`)));
		ws.addEventListener("error", () => this.end(new TunnelSessionError(1006, "tunnel WebSocket error")));
	}

	static connect(url: string, options: { factory?: WebSocketFactory; timeoutMs?: number } & TunnelClientOptions = {}): Promise<TunnelClient> {
		const factory: WebSocketFactory = options.factory ?? ((u, p) => new WebSocket(u, p) as unknown as WebSocketLike);
		const ws = factory(url, SUBPROTOCOL);
		return new Promise((resolve, reject) => {
			let opened = false;
			const timer = setTimeout(() => {
				reject(new TunnelConnectError("timeout", "tunnel WebSocket did not open in time"));
				ws.close();
			}, options.timeoutMs ?? 10_000);
			ws.addEventListener("open", () => {
				opened = true;
				clearTimeout(timer);
				if (ws.protocol !== SUBPROTOCOL) {
					ws.close(1002, "subprotocol");
					reject(new TunnelConnectError("subprotocol", `gateway does not speak ${SUBPROTOCOL}`));
					return;
				}
				resolve(new TunnelClient(ws, options));
			});
			const failed = () => {
				if (opened) return;
				clearTimeout(timer);
				reject(new TunnelConnectError("error", "tunnel WebSocket failed to open"));
			};
			ws.addEventListener("error", failed);
			ws.addEventListener("close", failed);
		});
	}

	get closed(): boolean {
		return this.ended !== undefined;
	}

	get connections(): number {
		return this.pending.size + this.transports.size - this.acceptedCount() + this.heldSlots();
	}

	get accepted(): number {
		return this.acceptedCount();
	}

	get announcing(): number {
		return this.announces.size;
	}

	isAnnounced(infoHash: Uint8Array): boolean {
		return !this.ended && this.active.has(hex(infoHash));
	}

	private acceptedCount(): number {
		let n = 0;
		for (const conn of this.transports.keys()) if (conn >= GATEWAY_CONN_MIN) n++;
		return n;
	}

	announce(request: AnnounceRequest): Promise<number> {
		if (this.ended) return Promise.reject(this.ended);
		if (request.infoHash.length !== 20 || request.peerId.length !== 20) return Promise.reject(new RangeError("bad info-hash or peer id"));
		const reserved = request.reserved ?? DEFAULT_RESERVED;
		const trackers = (request.trackers ?? [])
			.filter((t) => isTrackerUrlText(t) && /^(https?|udp):\/\//i.test(t))
			.slice(0, MAX_ANNOUNCE_TRACKERS);
		const key = hex(request.infoHash);
		this.announces.set(key, reserved.slice());
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				const list = this.announceWaits.get(key);
				const i = list?.findIndex((w) => w.timer === timer) ?? -1;
				if (list && i >= 0) list.splice(i, 1);
				reject(new TunnelAnnounceTimeoutError());
			}, request.timeoutMs ?? 10_000);
			const list = this.announceWaits.get(key) ?? [];
			list.push({ resolve, reject, timer });
			this.announceWaits.set(key, list);
			this.send([{ type: "announce", conn: 0, infoHash: request.infoHash, reserved, peerId: request.peerId, trackers }], true);
		});
	}

	withdraw(infoHash: Uint8Array): void {
		this.active.delete(hex(infoHash));
		if (!this.announces.delete(hex(infoHash))) return;
		this.send([{ type: "withdraw", conn: 0, infoHash }], true);
	}

	heldSlots(now = this.now()): number {
		if (this.held.length > 0) this.held = this.held.filter((until) => until > now);
		return this.held.length;
	}

	private hold(until: number): void {
		this.held.push(until);
	}

	open(request: OpenRequest): Promise<TunnelTransport> {
		if (this.ended) return Promise.reject(this.ended);
		const address = typeof request.address === "string" ? parseAddress(request.address) : request.address;
		if (!address) return Promise.reject(new TypeError("bad peer address"));
		const conn = this.allocateConn();
		if (conn === undefined) return Promise.reject(new TunnelOpenError(FailReason.TOO_MANY_CONNECTIONS));
		const reserved = request.reserved ?? DEFAULT_RESERVED;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				const p = this.pending.get(conn);
				if (!p || !this.pending.delete(conn)) return;
				this.hold(p.startedAt + FAILED_CONNECT_HOLD_MS + CLOSE_SLOT_GRACE_MS);
				this.send([{ type: "close", conn, reason: CloseReason.NORMAL }]);
				reject(new TunnelOpenError(FailReason.TIMEOUT, "no answer from the gateway"));
			}, request.timeoutMs ?? 20_000);
			this.pending.set(conn, { resolve, reject, timer, reserved, startedAt: this.now() });
			const transport = request.transport ?? Transport.TCP;
			this.send([{ type: "open", conn, infoHash: request.infoHash, reserved, peerId: request.peerId, address, ...(transport === Transport.TCP ? {} : { transport }) }], request.urgent === true);
		});
	}

	close(): void {
		try {
			this.ws.close(1000, "done");
		} catch {}
		this.end();
	}

	send(frames: Frame[], mode: FlushMode | boolean = "normal"): void {
		if (this.ended || this.ws.readyState !== WS_OPEN) return;
		if (this.batcher) {
			this.batcher.enqueue(frames, mode);
			this.stats.lazyMessages = this.batcher.lazyMessages;
		} else this.writeNow(frames);
	}

	pingIfIdle(now: number, interval: number): boolean {
		if (this.ended) return false;
		return this.batcher?.pingIfIdle(now, interval) ?? false;
	}

	private writeNow(frames: Frame[]): void {
		if (this.ended || this.ws.readyState !== WS_OPEN || frames.length === 0) return;
		if (this.batcher) this.stats.lazyMessages = this.batcher.lazyMessages;
		const message = encodeFrames(frames);
		this.stats.messagesSent++;
		this.stats.framesSent += frames.length;
		this.stats.bytesSent += message.length;
		this.ws.send(message);
	}

	release(conn: number, notifyGateway: boolean): void {
		if (this.transports.delete(conn) && conn < GATEWAY_CONN_MIN) this.hold(this.now() + CLOSE_SLOT_GRACE_MS);
		if (notifyGateway) this.send([{ type: "close", conn, reason: CloseReason.NORMAL }], true);
	}

	private allocateConn(): number | undefined {
		if (this.connections >= this.maxConnections) return undefined;
		for (let i = 0; i <= CLIENT_CONN_MAX - CLIENT_CONN_MIN; i++) {
			const conn = this.nextConn;
			this.nextConn = conn >= CLIENT_CONN_MAX ? CLIENT_CONN_MIN : conn + 1;
			if (!this.pending.has(conn) && !this.transports.has(conn)) return conn;
		}
		return undefined;
	}

	private onMessage(data: unknown): void {
		if (this.ended) return;
		if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
			this.fail(new Error("gateway sent a non-binary message"));
			return;
		}
		const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
		this.stats.messagesReceived++;
		this.stats.bytesReceived += bytes.length;
		const decoded = decodeMessage(bytes);
		if (!decoded.ok) {
			this.fail(new Error(`gateway sent a malformed message: ${decoded.error.code}`));
			return;
		}
		this.stats.framesReceived += decoded.frames.length;
		for (const frame of decoded.frames) this.onFrame(frame);
	}

	private onFrame(frame: Frame): void {
		switch (frame.type) {
			case "opened": {
				const p = this.pending.get(frame.conn);
				if (!p) return;
				this.pending.delete(frame.conn);
				clearTimeout(p.timer);
				const t = new TunnelTransport(this, frame.conn, { reserved: frame.reserved.slice(), peerId: frame.peerId.slice() }, p.reserved);
				this.transports.set(frame.conn, t);
				p.resolve(t);
				return;
			}
			case "failed": {
				const p = this.pending.get(frame.conn);
				if (!p) return;
				this.pending.delete(frame.conn);
				clearTimeout(p.timer);
				if (frame.reason === FailReason.TIMEOUT) this.hold(p.startedAt + FAILED_CONNECT_HOLD_MS + CLOSE_SLOT_GRACE_MS);
				else if (frame.reason === FailReason.TOO_MANY_CONNECTIONS) this.hold(this.now() + 2 * CLOSE_SLOT_GRACE_MS);
				else this.hold(this.now() + CLOSE_SLOT_GRACE_MS);
				p.reject(new TunnelOpenError(frame.reason));
				return;
			}
			case "data":
				this.transports.get(frame.conn)?.receive(frame.payload.slice());
				return;
			case "close": {
				const t = this.transports.get(frame.conn);
				if (this.transports.delete(frame.conn) && frame.conn < GATEWAY_CONN_MIN) this.hold(this.now() + CLOSE_SLOT_GRACE_MS);
				t?.remoteClosed(frame.reason);
				const p = this.pending.get(frame.conn);
				if (p) {
					this.pending.delete(frame.conn);
					clearTimeout(p.timer);
					p.reject(new TunnelOpenError(FailReason.INTERNAL_ERROR, `closed while opening: ${closeReasonName(frame.reason)}`));
				}
				return;
			}
			case "accept":
				return this.onAcceptFrame(frame.conn, frame.infoHash, frame.reserved, frame.peerId, frame.address, frame.transport ?? Transport.TCP);
			case "announced": {
				const key = hex(frame.infoHash);
				if (frame.status !== AnnounceStatus.ACTIVE) {
					this.announces.delete(key);
					this.active.delete(key);
				} else if (this.announces.has(key)) this.active.add(key);
				const waits = this.announceWaits.get(key);
				const wait = waits?.shift();
				if (waits && waits.length === 0) this.announceWaits.delete(key);
				if (wait) {
					clearTimeout(wait.timer);
					wait.resolve(frame.status);
				} else this.onAnnounced?.(frame.infoHash.slice(), frame.status);
				return;
			}
			default:
				return;
		}
	}

	private onAcceptFrame(conn: number, infoHash: Uint8Array, reserved: Uint8Array, peerId: Uint8Array, address: PeerAddress, peerTransport: number): void {
		const local = this.announces.get(hex(infoHash));
		const known = peerTransport === Transport.TCP || peerTransport === Transport.UTP;
		if (!local || !known || this.transports.has(conn) || !this.onAccept) {
			this.send([{ type: "close", conn, reason: CloseReason.NORMAL }], true);
			return;
		}
		const t = new TunnelTransport(this, conn, { reserved: reserved.slice(), peerId: peerId.slice() }, local);
		this.transports.set(conn, t);
		this.onAccept({ transport: t, infoHash: infoHash.slice(), address: formatAddress(address), peerTransport });
	}

	private fail(error: Error): void {
		try {
			this.ws.close(1002, "protocol error");
		} catch {}
		this.end(new TunnelSessionError(1002, error.message));
	}

	private end(error?: Error): void {
		if (this.ended) return;
		this.ended = error ?? new TunnelSessionError(1000, "tunnel closed");
		this.batcher?.cancel();
		for (const p of this.pending.values()) {
			clearTimeout(p.timer);
			p.reject(new TunnelOpenError(0, "tunnel session ended"));
		}
		this.pending.clear();
		for (const t of this.transports.values()) t.sessionEnded(this.ended);
		this.transports.clear();
		this.announces.clear();
		this.active.clear();
		for (const waits of this.announceWaits.values()) {
			for (const w of waits) {
				clearTimeout(w.timer);
				w.reject(this.ended);
			}
		}
		this.announceWaits.clear();
		this.onClose?.(error);
	}
}

export class TunnelTransport extends BufferedTransport {
	readonly remote: HandshakeInfo;
	readonly local: { reserved: Uint8Array };
	readonly conn: number;
	private readonly client: TunnelClient;

	constructor(client: TunnelClient, conn: number, remote: HandshakeInfo, localReserved: Uint8Array) {
		super();
		this.client = client;
		this.conn = conn;
		this.remote = remote;
		this.local = { reserved: localReserved };
	}

	send(bytes: Uint8Array): void {
		this.write(bytes, "normal");
	}

	sendUrgent(bytes: Uint8Array): void {
		this.write(bytes, "urgent");
	}

	sendLazy(bytes: Uint8Array): void {
		this.write(bytes, "lazy");
	}

	private write(bytes: Uint8Array, mode: FlushMode): void {
		if (this.closed) return;
		const frames: Frame[] = [];
		for (let at = 0; at < bytes.length; at += MAX_DATA_FRAME) {
			frames.push({ type: "data", conn: this.conn, payload: bytes.subarray(at, at + MAX_DATA_FRAME) });
		}
		if (frames.length > 0) this.client.send(frames, mode);
	}

	close(): void {
		if (this.closed) return;
		this.client.release(this.conn, true);
		this.finish();
	}

	receive(bytes: Uint8Array): void {
		this.deliver(bytes);
	}

	remoteClosed(reason: number): void {
		this.finish(reason === CloseReason.NORMAL || reason === CloseReason.REMOTE_CLOSED ? undefined : new TunnelClosedError(reason));
	}

	sessionEnded(error: Error): void {
		this.finish(error);
	}
}

function hex(bytes: Uint8Array): string {
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
