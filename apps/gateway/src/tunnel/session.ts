import {
	AnnounceStatus,
	CloseReason,
	DEFAULT_IDLE_TIMEOUT_MS,
	DEFAULT_MAX_PENDING_WRITE_BYTES,
	FailReason,
	MAX_CONNECTIONS_PER_SOCKET,
	SessionCloseCode,
	Transport,
	decodeMessage,
	encodeFrames,
	formatSessionEnd,
	type Frame,
	type OpenFrame,
	type PeerAddress,
} from "@magnet-stream/tunnel-protocol";
import { checkAddress } from "./address-policy";

export const HANDSHAKE_LENGTH = 68;
const PROTOCOL_PREFIX = Uint8Array.of(19, ...new TextEncoder().encode("BitTorrent protocol"));
const CLOSE_WAIT_MS = 1_000;

export interface SocketLike {
	readonly opened: Promise<unknown>;
	readonly closed: Promise<unknown>;
	readonly readable: ReadableStream<Uint8Array>;
	readonly writable: WritableStream<Uint8Array>;
	close(): Promise<void>;
}

export type Connector = (address: PeerAddress) => SocketLike;

export interface SessionIo {
	send(message: Uint8Array): void;
	close(code: number, reason: string): void;
}

export type LogFields = Record<string, string | number | boolean>;

export interface SessionOptions {
	connect: Connector;
	allowPrivate?: boolean;
	connectTimeoutMs?: number;
	handshakeTimeoutMs?: number;
	maxConnections?: number;
	idleTimeoutMs?: number;
	failedConnectHoldMs?: number;
	maxPendingWriteBytes?: number;
	now?: () => number;
	log?: (event: string, fields: LogFields) => void;
}

type State = "opening" | "open" | "closed";

interface Conn {
	id: number;
	state: State;
	socket?: SocketLike;
	connected?: boolean;
	reader?: ReadableStreamDefaultReader<Uint8Array>;
	writer?: WritableStreamDefaultWriter<Uint8Array>;
	writes: Promise<void>;
	pending: number;
	lastActivity: number;
}

function isClosed(c: Conn): boolean {
	return c.state === "closed";
}

class OpenFailure extends Error {
	readonly reason: number;
	constructor(reason: number) {
		super(`open failed: ${reason}`);
		this.reason = reason;
	}
}

const FAIL_NAMES: Record<number, string> = Object.fromEntries(Object.entries(FailReason).map(([k, v]) => [v, k.toLowerCase()]));
const CLOSE_NAMES: Record<number, string> = Object.fromEntries(Object.entries(CloseReason).map(([k, v]) => [v, k.toLowerCase()]));

export class TunnelSession {
	private readonly io: SessionIo;
	private readonly opts: Required<Omit<SessionOptions, "log">> & Pick<SessionOptions, "log">;
	private lastMessageIn: number;
	endReason: string | null = null;
	private readonly conns = new Map<number, Conn>();
	private slots = 0;
	private ended = false;
	private readonly started: number;
	readonly stats = {
		messagesIn: 0,
		messagesOut: 0,
		framesOut: 0,
		bytesUp: 0,
		bytesDown: 0,
		opens: 0,
		opened: 0,
		failed: 0,
		idleClosed: 0,
		overflowClosed: 0,
	};

	constructor(io: SessionIo, options: SessionOptions) {
		this.io = io;
		this.opts = {
			allowPrivate: false,
			connectTimeoutMs: 5_000,
			handshakeTimeoutMs: 10_000,
			maxConnections: MAX_CONNECTIONS_PER_SOCKET,
			idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
			failedConnectHoldMs: 20_000,
			maxPendingWriteBytes: DEFAULT_MAX_PENDING_WRITE_BYTES,
			now: Date.now,
			...options,
		};
		this.started = this.opts.now();
		this.lastMessageIn = this.started;
	}

	get isEnded(): boolean {
		return this.ended;
	}

	closeReason(reason: string): string {
		return formatSessionEnd({
			reason,
			counters: { messagesIn: this.stats.messagesIn, bytesUp: this.stats.bytesUp, bytesDown: this.stats.bytesDown },
		});
	}

	sweep(): void {
		if (this.ended) return;
		const now = this.opts.now();
		if (now - this.lastMessageIn >= this.opts.idleTimeoutMs) {
			this.shutdown("idle", SessionCloseCode.IDLE, CloseReason.SESSION_ENDING);
			return;
		}
		for (const c of [...this.conns.values()]) {
			if (c.state === "open" && now - c.lastActivity >= this.opts.idleTimeoutMs) {
				this.stats.idleClosed++;
				this.end(c, CloseReason.IDLE, true);
			}
		}
	}

	shutdown(reason: string, code: number = SessionCloseCode.SHUTDOWN, connReason: number = CloseReason.SESSION_ENDING): void {
		if (this.ended) return;
		const frames: Frame[] = [...this.conns.values()].map((c) => ({ type: "close", conn: c.id, reason: connReason }));
		if (frames.length > 0) this.emit(frames);
		this.endReason = reason;
		try {
			this.io.close(code, this.closeReason(reason));
		} catch {}
		this.onClose();
	}

	get activeSlots(): number {
		return this.slots;
	}

	onMessage(data: ArrayBuffer | ArrayBufferView | string): void {
		if (this.ended) return;
		this.stats.messagesIn++;
		this.lastMessageIn = this.opts.now();
		if (typeof data === "string") return this.abort(SessionCloseCode.UNSUPPORTED_DATA, "unsupported_data");
		const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
		const decoded = decodeMessage(bytes);
		if (!decoded.ok) {
			this.log("tunnel.protocol_error", { code: decoded.error.code });
			return this.abort(SessionCloseCode.PROTOCOL_ERROR, "protocol_error");
		}
		for (const frame of decoded.frames) {
			if (this.ended) return;
			this.onFrame(frame);
		}
	}

	onClose(): void {
		if (this.ended) return;
		this.ended = true;
		this.endReason ??= "normal";
		for (const c of [...this.conns.values()]) this.end(c, CloseReason.SESSION_ENDING, false);
		this.log("tunnel.session_end", { reason: this.endReason, ms: this.opts.now() - this.started, ...this.stats });
	}

	private onFrame(frame: Frame): void {
		switch (frame.type) {
			case "open":
				return this.open(frame);
			case "data": {
				const c = this.conns.get(frame.conn);
				if (!c) return;
				if (c.state !== "open") {
					this.end(c, CloseReason.PROTOCOL_ERROR, true);
					return;
				}
				this.write(c, frame.payload);
				return;
			}
			case "close": {
				const c = this.conns.get(frame.conn);
				if (c) this.end(c, CloseReason.NORMAL, false);
				return;
			}
			case "ping":
				return;
			case "announce":
				this.log("tunnel.announce", { status: "unsupported" });
				return this.emit([{ type: "announced", conn: 0, infoHash: frame.infoHash.slice(), status: AnnounceStatus.UNSUPPORTED }]);
			case "withdraw":
				return this.emit([{ type: "announced", conn: 0, infoHash: frame.infoHash.slice(), status: AnnounceStatus.STOPPED }]);
			default:
				this.log("tunnel.protocol_error", { code: `unexpected_${frame.type}` });
				return this.abort(SessionCloseCode.PROTOCOL_ERROR, "protocol_error");
		}
	}

	private open(frame: OpenFrame): void {
		this.stats.opens++;
		if (this.conns.has(frame.conn)) return this.fail(frame.conn, FailReason.CONN_IN_USE);
		if (this.slots >= this.opts.maxConnections) return this.fail(frame.conn, FailReason.TOO_MANY_CONNECTIONS);
		if (checkAddress(frame.address, this.opts.allowPrivate) !== "ok") return this.fail(frame.conn, FailReason.FORBIDDEN_ADDRESS);
		if ((frame.transport ?? Transport.TCP) !== Transport.TCP) return this.fail(frame.conn, FailReason.UNSUPPORTED_TRANSPORT);

		const c: Conn = { id: frame.conn, state: "opening", writes: Promise.resolve(), pending: 0, lastActivity: this.opts.now() };
		this.conns.set(c.id, c);
		this.slots++;
		const started = Date.now();
		void this.connect(c, frame).then(
			(rest) => {
				if (c.state === "closed") return;
				c.state = "open";
				c.lastActivity = this.opts.now();
				this.stats.opened++;
				this.log("tunnel.opened", { ms: Date.now() - started });
				const frames: Frame[] = [{ type: "opened", conn: c.id, reserved: rest.reserved, peerId: rest.peerId }];
				if (rest.extra.length > 0) {
					frames.push({ type: "data", conn: c.id, payload: rest.extra });
					this.stats.bytesDown += rest.extra.length;
				}
				this.emit(frames);
				void this.pump(c);
			},
			(e: unknown) => {
				const reason = e instanceof OpenFailure ? e.reason : FailReason.INTERNAL_ERROR;
				if (c.state === "closed") return;
				c.state = "closed";
				this.conns.delete(c.id);
				const hold = reason === FailReason.TIMEOUT && !c.connected ? started + this.opts.failedConnectHoldMs - Date.now() : 0;
				this.release(c, hold);
				this.fail(c.id, reason, Date.now() - started);
			},
		);
	}

	private async connect(c: Conn, frame: OpenFrame): Promise<{ reserved: Uint8Array; peerId: Uint8Array; extra: Uint8Array }> {
		let socket: SocketLike;
		try {
			socket = this.opts.connect(frame.address);
		} catch {
			throw new OpenFailure(FailReason.REFUSED);
		}
		c.socket = socket;
		void socket.opened.then(
			() => (c.connected = true),
			() => {},
		);
		socket.closed.catch(() => {});
		await within(
			socket.opened.then(
				() => {},
				() => {
					throw new OpenFailure(FailReason.REFUSED);
				},
			),
			this.opts.connectTimeoutMs,
		);
		if (isClosed(c)) throw new OpenFailure(FailReason.INTERNAL_ERROR);
		c.writer = socket.writable.getWriter();
		c.reader = socket.readable.getReader();
		await c.writer.write(handshake(frame)).catch(() => {
			throw new OpenFailure(FailReason.REMOTE_CLOSED);
		});

		const deadline = Date.now() + this.opts.handshakeTimeoutMs;
		let buf: Uint8Array = new Uint8Array(0);
		while (buf.length < HANDSHAKE_LENGTH) {
			const { value, done } = await within(
				c.reader.read().catch(() => ({ value: undefined, done: true as const })),
				deadline - Date.now(),
			);
			if (done || !value) throw new OpenFailure(FailReason.REMOTE_CLOSED);
			buf = concat(buf, value);
			const prefix = Math.min(buf.length, PROTOCOL_PREFIX.length);
			for (let i = 0; i < prefix; i++) if (buf[i] !== PROTOCOL_PREFIX[i]) throw new OpenFailure(FailReason.NOT_BITTORRENT);
			if (isClosed(c)) throw new OpenFailure(FailReason.INTERNAL_ERROR);
		}
		for (let i = 0; i < 20; i++) if (buf[28 + i] !== frame.infoHash[i]) throw new OpenFailure(FailReason.INFOHASH_MISMATCH);
		return { reserved: buf.slice(20, 28), peerId: buf.slice(48, 68), extra: buf.slice(HANDSHAKE_LENGTH) };
	}

	private async pump(c: Conn): Promise<void> {
		const reader = c.reader!;
		try {
			for (;;) {
				const { value, done } = await reader.read();
				if (c.state !== "open") return;
				if (done) break;
				if (value.length === 0) continue;
				this.stats.bytesDown += value.length;
				c.lastActivity = this.opts.now();
				this.emit([{ type: "data", conn: c.id, payload: value }]);
			}
			this.end(c, CloseReason.REMOTE_CLOSED, true);
		} catch {
			this.end(c, CloseReason.REMOTE_ERROR, true);
		}
	}

	private write(c: Conn, payload: Uint8Array): void {
		if (c.pending + payload.length > this.opts.maxPendingWriteBytes) {
			this.stats.overflowClosed++;
			this.end(c, CloseReason.WRITE_OVERFLOW, true);
			return;
		}
		this.stats.bytesUp += payload.length;
		c.pending += payload.length;
		c.lastActivity = this.opts.now();
		const writer = c.writer!;
		c.writes = c.writes
			.then(() => writer.write(payload))
			.then(() => {
				c.pending -= payload.length;
			})
			.catch(() => {
				if (c.state === "open") this.end(c, CloseReason.REMOTE_ERROR, true);
			});
	}

	private end(c: Conn, reason: number, notify: boolean): void {
		if (c.state === "closed") return;
		const wasOpen = c.state === "open";
		c.state = "closed";
		if (this.conns.get(c.id) === c) this.conns.delete(c.id);
		if (notify) this.emit([{ type: "close", conn: c.id, reason }]);
		if (wasOpen) this.log("tunnel.closed", { reason: CLOSE_NAMES[reason] ?? String(reason) });
		this.release(c);
	}

	private release(c: Conn, holdMs = 0): void {
		const socket = c.socket;
		if (!socket) {
			this.slots--;
			return;
		}
		const hold = holdMs > 0 ? new Promise<void>((r) => setTimeout(r, holdMs)) : Promise.resolve();
		void c.reader?.cancel().catch(() => {});
		let closed: Promise<unknown>;
		try {
			closed = socket.close().catch(() => {});
		} catch {
			closed = Promise.resolve();
		}
		void within(Promise.all([closed, socket.closed.catch(() => {})]), CLOSE_WAIT_MS)
			.catch(() => {})
			.then(() => hold)
			.then(() => {
				this.slots--;
			});
	}

	private fail(conn: number, reason: number, ms?: number): void {
		this.stats.failed++;
		this.log("tunnel.open_failed", { reason: FAIL_NAMES[reason] ?? String(reason), ...(ms === undefined ? {} : { ms }) });
		this.emit([{ type: "failed", conn, reason }]);
	}

	private emit(frames: Frame[]): void {
		if (this.ended) return;
		this.stats.messagesOut++;
		this.stats.framesOut += frames.length;
		try {
			this.io.send(encodeFrames(frames));
		} catch {
			this.onClose();
		}
	}

	private abort(code: number, reason: string): void {
		this.endReason = reason;
		try {
			this.io.close(code, this.closeReason(reason));
		} catch {}
		this.onClose();
	}

	private log(event: string, fields: LogFields): void {
		this.opts.log?.(event, fields);
	}
}

export function handshake(frame: Pick<OpenFrame, "reserved" | "infoHash" | "peerId">): Uint8Array {
	const out = new Uint8Array(HANDSHAKE_LENGTH);
	out.set(PROTOCOL_PREFIX, 0);
	out.set(frame.reserved, 20);
	out.set(frame.infoHash, 28);
	out.set(frame.peerId, 48);
	return out;
}

class Timeout extends OpenFailure {
	constructor() {
		super(FailReason.TIMEOUT);
	}
}

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
	if (ms <= 0) return Promise.reject(new Timeout());
	let timer: ReturnType<typeof setTimeout>;
	return Promise.race([
		promise,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Timeout()), ms);
		}),
	]).finally(() => clearTimeout(timer));
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
	if (a.length === 0) return b;
	const out = new Uint8Array(a.length + b.length);
	out.set(a);
	out.set(b, a.length);
	return out;
}
