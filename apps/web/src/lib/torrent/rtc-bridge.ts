// The session worker's RtcProvider (M5-03): the engine's WebRTC offers and
// answers are made by the page (rtc-host.ts: a dedicated worker has no
// RTCPeerConnection in Chromium), which transfers each data channel here.
// One id per connection; the engine closes what it does not use.

import type { DataChannelLike, RtcAnswer, RtcOffer, RtcProvider } from "@magnet-stream/engine";
import type { PageMessage, WorkerMessage } from "./session-protocol.ts";

/** Connections asked of the page and not closed yet, at most (the page caps them too). */
export const MAX_BRIDGED = 16;
/**
 * The page's SDP (rtc-local) for a connection asked of it, at most this
 * long after the request (IMP-02): above the page's own 5 s ICE gathering
 * cap. A page that never replies (busy, a browser bug, a reply lost in a
 * reload) would otherwise hold the slot forever: the engine's own timeout
 * only closes what the provider has handed back. The channel itself is the
 * engine's to wait for (webrtc.ts, connectTimeoutMs).
 */
export const SDP_TIMEOUT_MS = 20_000;

type RtcRequest = Extract<WorkerMessage, { type: "rtc-create" | "rtc-remote" | "rtc-close" }>;
type RtcReply = Extract<PageMessage, { type: "rtc-channel" | "rtc-local" | "rtc-failed" }>;

interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
	reject(error: Error): void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((ok, ko) => {
		resolve = ok;
		reject = ko;
	});
	// Nobody may be waiting yet (an offer nobody answered never asks for its channel).
	promise.catch(() => {});
	return { promise, resolve, reject };
}

interface Slot {
	local: Deferred<string>;
	channel: Deferred<DataChannelLike>;
	/** The channel, once here (closed with the slot). */
	got: DataChannelLike | undefined;
	/** Until the page's SDP arrives (SDP_TIMEOUT_MS). */
	timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Connection ids, unique for the worker's lifetime (not per provider): a
 * reply the page sent for a connection of an earlier session (rtc-local,
 * rtc-channel, crossing our rtc-close) must never match a new slot.
 */
let nextId = 1;

export class BridgedRtcProvider implements RtcProvider {
	private readonly post: (message: RtcRequest) => void;
	private readonly slots = new Map<number, Slot>();
	private readonly sdpTimeoutMs: number;

	constructor(post: (message: RtcRequest) => void, opts: { sdpTimeoutMs?: number } = {}) {
		this.post = post;
		this.sdpTimeoutMs = Math.max(1, opts.sdpTimeoutMs ?? SDP_TIMEOUT_MS);
	}

	offer(): Promise<RtcOffer> {
		const made = this.open(undefined);
		if (!made) return Promise.reject(new Error("too many connections"));
		const { id, slot } = made;
		return slot.local.promise.then((sdp) => ({
			sdp,
			accept: (answer: string) => {
				if (this.slots.get(id) === slot) this.post({ type: "rtc-remote", rtc: id, sdp: answer });
			},
			channel: slot.channel.promise,
			close: () => this.close(id),
		}));
	}

	answer(offerSdp: string): Promise<RtcAnswer> {
		const made = this.open(offerSdp);
		if (!made) return Promise.reject(new Error("too many connections"));
		const { id, slot } = made;
		return slot.local.promise.then((sdp) => ({ sdp, channel: slot.channel.promise, close: () => this.close(id) }));
	}

	/** A reply from the page (already validated by parsePageMessage). */
	handle(msg: RtcReply): void {
		const slot = this.slots.get(msg.rtc);
		if (msg.type === "rtc-channel") {
			const channel = msg.channel as unknown as DataChannelLike;
			if (!slot || slot.got) {
				// Not ours (any more), or a second one: closed.
				try {
					channel.close();
				} catch {
					// Already closed.
				}
				return;
			}
			slot.got = channel;
			slot.channel.resolve(channel);
			return;
		}
		if (!slot) return;
		if (msg.type === "rtc-local") {
			clearTimeout(slot.timer);
			slot.timer = undefined;
			slot.local.resolve(msg.sdp);
		} else this.close(msg.rtc, new Error("connection failed"));
	}

	/** Close every connection (the session ends). */
	closeAll(): void {
		for (const id of [...this.slots.keys()]) this.close(id);
	}

	private open(offer: string | undefined): { id: number; slot: Slot } | undefined {
		if (this.slots.size >= MAX_BRIDGED) return undefined;
		const id = nextId++;
		const slot: Slot = { local: deferred(), channel: deferred(), got: undefined, timer: undefined };
		this.slots.set(id, slot);
		slot.timer = setTimeout(() => {
			slot.timer = undefined;
			if (this.slots.get(id) === slot) this.close(id, new Error("timeout"));
		}, this.sdpTimeoutMs);
		this.post(offer === undefined ? { type: "rtc-create", rtc: id } : { type: "rtc-create", rtc: id, offer });
		return { id, slot };
	}

	private close(id: number, error = new Error("closed")): void {
		const slot = this.slots.get(id);
		if (!slot) return;
		this.slots.delete(id);
		clearTimeout(slot.timer);
		slot.timer = undefined;
		slot.local.reject(error);
		slot.channel.reject(error);
		try {
			slot.got?.close();
		} catch {
			// Already closed.
		}
		this.post({ type: "rtc-close", rtc: id });
	}
}
