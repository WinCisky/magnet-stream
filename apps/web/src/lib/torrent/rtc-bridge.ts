import type { DataChannelLike, RtcAnswer, RtcOffer, RtcProvider } from "@magnet-stream/engine";
import type { PageMessage, WorkerMessage } from "./session-protocol.ts";

export const MAX_BRIDGED = 16;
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
	promise.catch(() => {});
	return { promise, resolve, reject };
}

interface Slot {
	local: Deferred<string>;
	channel: Deferred<DataChannelLike>;
	got: DataChannelLike | undefined;
	timer: ReturnType<typeof setTimeout> | undefined;
}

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

	handle(msg: RtcReply): void {
		const slot = this.slots.get(msg.rtc);
		if (msg.type === "rtc-channel") {
			const channel = msg.channel as unknown as DataChannelLike;
			if (!slot || slot.got) {
				try {
					channel.close();
				} catch {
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
		}
		this.post({ type: "rtc-close", rtc: id });
	}
}
