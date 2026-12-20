import { publicHost } from "./hosts.ts";

export const MAX_TRACKER_MESSAGE = 64 * 1024;
export const MAX_SDP = 16 * 1024;
const MAX_SDP_LINES = 200;
const MAX_CANDIDATES = 32;
export const MAX_WS_TRACKERS = 4;
export const MAX_OFFERS_PER_ANNOUNCE = 10;
export const MIN_ANNOUNCE_INTERVAL_S = 60;
export const MAX_ANNOUNCE_INTERVAL_S = 600;
const DEFAULT_ANNOUNCE_INTERVAL_S = 120;
const RATE_LIMIT = 60;
const RATE_WINDOW_MS = 10_000;
const RECONNECT_BASE_MS = 5_000;
const RECONNECT_MAX_MS = 300_000;
export const MAX_TRACKER_FAILURES = 5;
const OPEN_TIMEOUT_MS = 10_000;

export function toBinaryString(bytes: Uint8Array): string {
	let out = "";
	for (const b of bytes) out += String.fromCharCode(b);
	return out;
}

export function fromBinaryString(value: unknown, length = 20): Uint8Array | undefined {
	if (typeof value !== "string" || value.length !== length) return undefined;
	const out = new Uint8Array(length);
	for (let i = 0; i < length; i++) {
		const c = value.charCodeAt(i);
		if (c > 0xff) return undefined;
		out[i] = c;
	}
	return out;
}

export function validSdp(sdp: unknown): sdp is string {
	if (typeof sdp !== "string" || sdp.length < 10 || sdp.length > MAX_SDP) return false;
	if (!/^[\x20-\x7e\r\n]+$/.test(sdp)) return false;
	if (!sdp.startsWith("v=0")) return false;
	const lines = sdp.split(/\r?\n/).filter((l) => l.length > 0);
	if (lines.length > MAX_SDP_LINES) return false;
	let media = 0;
	let candidates = 0;
	for (const line of lines) {
		if (!/^[a-z]=/.test(line)) return false;
		if (line.startsWith("m=")) {
			media++;
			if (!/^m=application \d{1,5} [A-Z/]+ webrtc-datachannel$/.test(line)) return false;
		}
		if (line.startsWith("a=candidate:")) candidates++;
	}
	return media === 1 && candidates <= MAX_CANDIDATES;
}

export interface OutgoingOffer {
	offerId: Uint8Array;
	sdp: string;
}

export interface AnnounceParams {
	infoHash: Uint8Array;
	peerId: Uint8Array;
	left?: number;
	uploaded: number;
	downloaded: number;
	event?: "started" | "stopped" | "completed";
	offers: readonly OutgoingOffer[];
	trackerId?: string;
}

const count = (n: number) => (Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0);

export function encodeAnnounce(p: AnnounceParams): string {
	const offers = p.offers.slice(0, MAX_OFFERS_PER_ANNOUNCE);
	const msg: Record<string, unknown> = {
		action: "announce",
		info_hash: toBinaryString(p.infoHash),
		peer_id: toBinaryString(p.peerId),
		uploaded: count(p.uploaded),
		downloaded: count(p.downloaded),
	};
	if (p.left !== undefined) msg.left = count(p.left);
	if (p.event) msg.event = p.event;
	if (p.event !== "stopped" && p.event !== "completed") {
		msg.numwant = offers.length;
		msg.offers = offers.map((o) => ({ offer: { type: "offer", sdp: o.sdp }, offer_id: toBinaryString(o.offerId) }));
	}
	if (p.trackerId) msg.trackerid = p.trackerId;
	return JSON.stringify(msg);
}

export function encodeAnswer(p: { infoHash: Uint8Array; peerId: Uint8Array; toPeerId: Uint8Array; offerId: Uint8Array; sdp: string; trackerId?: string }): string {
	const msg: Record<string, unknown> = {
		action: "announce",
		info_hash: toBinaryString(p.infoHash),
		peer_id: toBinaryString(p.peerId),
		to_peer_id: toBinaryString(p.toPeerId),
		answer: { type: "answer", sdp: p.sdp },
		offer_id: toBinaryString(p.offerId),
	};
	if (p.trackerId) msg.trackerid = p.trackerId;
	return JSON.stringify(msg);
}

export type TrackerMessage =
	| { type: "announced"; interval: number | undefined; complete: number | undefined; incomplete: number | undefined; trackerId: string | undefined }
	| { type: "offer"; peerId: Uint8Array; offerId: Uint8Array; sdp: string }
	| { type: "answer"; peerId: Uint8Array; offerId: Uint8Array; sdp: string }
	| { type: "failure" };

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

const smallCount = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 1e9 ? (v as number) : undefined);

export function parseTrackerMessage(text: unknown, infoHash: Uint8Array, ourPeerId: Uint8Array): TrackerMessage | null {
	if (typeof text !== "string" || text.length > MAX_TRACKER_MESSAGE) return null;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	const msg = record(value);
	if (!msg) return null;
	if (typeof msg["failure reason"] === "string") return { type: "failure" };
	if (msg.action !== "announce") return null;
	const ih = fromBinaryString(msg.info_hash);
	if (!ih || !equal(ih, infoHash)) return null;
	const peerId = msg.peer_id === undefined ? undefined : fromBinaryString(msg.peer_id);
	if (msg.peer_id !== undefined && !peerId) return null;
	if (peerId && equal(peerId, ourPeerId)) return null;
	for (const kind of ["offer", "answer"] as const) {
		if (msg[kind] === undefined) continue;
		const desc = record(msg[kind]);
		const offerId = fromBinaryString(msg.offer_id);
		if (!desc || desc.type !== kind || !validSdp(desc.sdp) || !offerId || !peerId) return null;
		if (kind === "offer" && msg.answer !== undefined) return null;
		return { type: kind, peerId, offerId, sdp: desc.sdp };
	}
	const rawInterval = msg.interval ?? msg["min interval"];
	const interval = typeof rawInterval === "number" && Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : undefined;
	const trackerId = typeof msg["tracker id"] === "string" && /^[\x20-\x7e]{1,64}$/.test(msg["tracker id"]) ? msg["tracker id"] : undefined;
	return { type: "announced", interval, complete: smallCount(msg.complete), incomplete: smallCount(msg.incomplete), trackerId };
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

const LOOPBACK = /^(localhost|[a-z0-9.-]*\.localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

export function webSocketTrackers(trackers: readonly string[], allowLocal = false): string[] {
	const out: string[] = [];
	for (const raw of trackers) {
		if (typeof raw !== "string" || raw.length > 1024) continue;
		let url: URL;
		try {
			url = new URL(raw.trim());
		} catch {
			continue;
		}
		if (url.username || url.password) continue;
		const host = url.hostname.replace(/\.+$/, "");
		const loopback = LOOPBACK.test(host);
		const ok = url.protocol === "wss:" && !loopback && publicHost(host);
		const local = allowLocal && loopback && (url.protocol === "ws:" || url.protocol === "wss:");
		if (!ok && !local) continue;
		url.hash = "";
		const href = url.toString();
		if (!out.includes(href)) out.push(href);
		if (out.length >= MAX_WS_TRACKERS) break;
	}
	return out;
}

export interface TextSocketLike {
	readonly readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: "open" | "close" | "error" | "message", listener: (event: { data?: unknown }) => void): void;
}

export type TextSocketFactory = (url: string) => TextSocketLike;

const OPEN = 1;

export interface WsTrackerHandlers {
	prepare(): Promise<Omit<AnnounceParams, "infoHash" | "peerId" | "event" | "trackerId">>;
	offer(tracker: WsTracker, message: Extract<TrackerMessage, { type: "offer" }>): void;
	answer(tracker: WsTracker, message: Extract<TrackerMessage, { type: "answer" }>): void;
	announced?(tracker: WsTracker): void;
	dropped?(tracker: WsTracker): void;
	ended?(tracker: WsTracker): void;
	counters?(): { left?: number; uploaded: number; downloaded: number };
}

export interface WsTrackerOptions {
	url: string;
	infoHash: Uint8Array;
	peerId: Uint8Array;
	factory?: TextSocketFactory;
	now?: () => number;
}

export class WsTracker {
	readonly url: string;
	dropped = false;
	answered = false;
	others: number | undefined;
	readonly stats = { announces: 0, failures: 0, rejected: 0 };
	private readonly opts: WsTrackerOptions;
	private handlers: WsTrackerHandlers | undefined;
	private socket: TextSocketLike | undefined;
	private failuresInRow = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private openTimer: ReturnType<typeof setTimeout> | undefined;
	private running = false;
	private preparing = false;
	private trackerId: string | undefined;
	private intervalS = DEFAULT_ANNOUNCE_INTERVAL_S;
	private started = false;
	private rate: number[] = [];
	private lastCounters: { left?: number; uploaded: number; downloaded: number } = { uploaded: 0, downloaded: 0 };

	constructor(opts: WsTrackerOptions) {
		this.url = opts.url;
		this.opts = opts;
	}

	get active(): boolean {
		return this.running && !this.dropped;
	}

	get connected(): boolean {
		return this.active && this.socket !== undefined && this.socket.readyState === OPEN;
	}

	get pending(): boolean {
		return this.active && !this.answered && this.socket !== undefined;
	}

	start(handlers: WsTrackerHandlers): void {
		if (this.running || this.dropped) return;
		this.handlers = handlers;
		this.running = true;
		this.answered = false;
		this.started = false;
		this.connect();
	}

	stop(): void {
		if (!this.running) return;
		this.running = false;
		this.clearTimers();
		const socket = this.socket;
		this.socket = undefined;
		this.handlers?.ended?.(this);
		if (!socket) return;
		if (socket.readyState === OPEN && this.started) {
			try {
				let counters = this.lastCounters;
				try {
					counters = this.handlers?.counters?.() ?? counters;
				} catch {
				}
				const { left, uploaded, downloaded } = counters;
				socket.send(
					encodeAnnounce({
						infoHash: this.opts.infoHash,
						peerId: this.opts.peerId,
						...(left !== undefined ? { left } : {}),
						uploaded,
						downloaded,
						event: "stopped",
						offers: [],
						trackerId: this.trackerId,
					}),
				);
			} catch {
			}
		}
		try {
			socket.close(1000);
		} catch {
		}
	}

	sendAnswer(toPeerId: Uint8Array, offerId: Uint8Array, sdp: string): boolean {
		const socket = this.socket;
		if (!this.active || !socket || socket.readyState !== OPEN || !validSdp(sdp)) return false;
		try {
			socket.send(encodeAnswer({ infoHash: this.opts.infoHash, peerId: this.opts.peerId, toPeerId, offerId, sdp, trackerId: this.trackerId }));
			return true;
		} catch {
			return false;
		}
	}

	private connect(): void {
		if (!this.running || this.dropped) return;
		let socket: TextSocketLike;
		try {
			socket = (this.opts.factory ?? ((u) => new WebSocket(u) as unknown as TextSocketLike))(this.url);
		} catch {
			this.failed();
			return;
		}
		this.socket = socket;
		let opened = false;
		this.openTimer = setTimeout(() => {
			if (this.socket !== socket || opened) return;
			this.socket = undefined;
			try {
				socket.close();
			} catch {
			}
			this.failed();
		}, OPEN_TIMEOUT_MS);
		socket.addEventListener("open", () => {
			if (this.socket !== socket) return;
			opened = true;
			if (this.openTimer !== undefined) clearTimeout(this.openTimer);
			this.openTimer = undefined;
			void this.announce();
		});
		socket.addEventListener("message", (event) => {
			if (this.socket === socket) this.onMessage(event.data);
		});
		const ended = () => {
			if (this.socket !== socket) return;
			this.socket = undefined;
			this.failed();
		};
		socket.addEventListener("close", ended);
		socket.addEventListener("error", ended);
	}

	private async announce(): Promise<void> {
		if (this.preparing || !this.handlers) return;
		this.preparing = true;
		if (this.timer !== undefined) clearTimeout(this.timer);
		this.timer = undefined;
		let params: Awaited<ReturnType<WsTrackerHandlers["prepare"]>>;
		try {
			params = await this.handlers.prepare();
		} catch {
			params = { uploaded: 0, downloaded: 0, offers: [] };
		} finally {
			this.preparing = false;
		}
		const socket = this.socket;
		if (!this.active || !socket || socket.readyState !== OPEN) return;
		const event = this.started ? undefined : "started";
		try {
			socket.send(encodeAnnounce({ ...params, infoHash: this.opts.infoHash, peerId: this.opts.peerId, event, trackerId: this.trackerId }));
			this.started = true;
			this.stats.announces++;
			this.lastCounters = { ...(params.left !== undefined ? { left: params.left } : {}), uploaded: params.uploaded, downloaded: params.downloaded };
		} catch {
			return;
		}
		this.schedule(this.intervalS * 1000);
	}

	private schedule(ms: number): void {
		if (this.timer !== undefined) clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (this.socket?.readyState === OPEN) void this.announce();
		}, ms);
	}

	private onMessage(data: unknown): void {
		const now = this.opts.now?.() ?? Date.now();
		this.rate = this.rate.filter((t) => t > now - RATE_WINDOW_MS);
		if (this.rate.length >= RATE_LIMIT) {
			this.stats.rejected++;
			return;
		}
		this.rate.push(now);
		const msg = parseTrackerMessage(data, this.opts.infoHash, this.opts.peerId);
		if (!msg) {
			this.stats.rejected++;
			return;
		}
		if (msg.type === "failure") {
			const socket = this.socket;
			this.socket = undefined;
			try {
				socket?.close(1000);
			} catch {
			}
			this.failed();
			return;
		}
		this.failuresInRow = 0;
		if (msg.type === "announced") {
			this.answered = true;
			if (msg.trackerId) this.trackerId = msg.trackerId;
			if (msg.interval !== undefined) this.intervalS = Math.min(MAX_ANNOUNCE_INTERVAL_S, Math.max(MIN_ANNOUNCE_INTERVAL_S, msg.interval));
			this.others = msg.complete !== undefined || msg.incomplete !== undefined ? Math.max(0, (msg.complete ?? 0) + (msg.incomplete ?? 0) - 1) : undefined;
			if (!this.preparing) this.schedule(this.intervalS * 1000);
			this.handlers?.announced?.(this);
			return;
		}
		if (msg.type === "offer") this.handlers?.offer(this, msg);
		else this.handlers?.answer(this, msg);
	}

	private failed(): void {
		this.clearTimers();
		this.handlers?.ended?.(this);
		this.stats.failures++;
		this.failuresInRow++;
		this.answered = false;
		this.started = false;
		if (!this.running) return;
		if (this.failuresInRow >= MAX_TRACKER_FAILURES) {
			this.dropped = true;
			this.running = false;
			this.handlers?.dropped?.(this);
			return;
		}
		const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** (this.failuresInRow - 1));
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.connect();
		}, delay);
	}

	private clearTimers(): void {
		if (this.timer !== undefined) clearTimeout(this.timer);
		if (this.openTimer !== undefined) clearTimeout(this.openTimer);
		this.timer = undefined;
		this.openTimer = undefined;
	}
}
