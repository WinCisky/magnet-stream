import { isId, MAX_READ, type ReceiverControl } from "./protocol.ts";

export const SEGMENT = 256 * 1024;
export const AHEAD = 2;
export const MAX_SEGMENTS = 16;

const abortError = () => new DOMException("The read was aborted", "AbortError");

export interface CastByteSource {
	size(signal?: AbortSignal): Promise<number>;
	read(offset: number, into: Uint8Array, signal?: AbortSignal): Promise<number>;
}

interface Waiter {
	resolve(segment: Segment): void;
	reject(e: unknown): void;
}

interface Segment {
	index: number;
	start: number;
	length: number;
	r: number;
	buf: Uint8Array | null;
	got: number;
	done: boolean;
	waiters: Set<Waiter>;
	prefetchOf: number | null;
	used: number;
}

export interface ByteClient {
	readonly source: CastByteSource;
	onReply(r: number, length: number): boolean;
	onFail(r: number): boolean;
	onFrame(r: number, payload: Uint8Array): boolean;
	close(): void;
	readonly inFlight: number;
	readonly segments: number;
}

export function createByteClient(loadId: number, size: number, send: (m: ReceiverControl) => void, nextReadId: () => number): ByteClient {
	const segments = new Map<number, Segment>();
	const byRead = new Map<number, Segment>();
	let closed = false;
	let tick = 0;

	const lengthOf = (index: number) => Math.min(SEGMENT, size - index * SEGMENT);

	function drop(segment: Segment, error: unknown, cancel: boolean): void {
		if (segments.get(segment.index) === segment) segments.delete(segment.index);
		byRead.delete(segment.r);
		if (cancel && !segment.done && !closed) send({ t: "cancel", r: segment.r });
		for (const w of segment.waiters) w.reject(error);
		segment.waiters.clear();
	}

	function makeRoom(): boolean {
		if (segments.size < MAX_SEGMENTS) return true;
		let victim: Segment | null = null;
		for (const s of segments.values()) if (s.done && s.waiters.size === 0 && (!victim || s.used < victim.used)) victim = s;
		if (!victim) for (const s of segments.values()) if (!s.done && s.waiters.size === 0 && s.prefetchOf !== null && (!victim || s.used < victim.used)) victim = s;
		if (!victim) return false;
		drop(victim, abortError(), true);
		return true;
	}

	function ask(index: number, prefetchOf: number | null): Segment | null {
		const existing = segments.get(index);
		if (existing) return existing;
		if (index * SEGMENT >= size || closed) return null;
		if (!makeRoom() && prefetchOf !== null) return null;
		const r = nextReadId();
		const segment: Segment = { index, start: index * SEGMENT, length: lengthOf(index), r, buf: null, got: 0, done: false, waiters: new Set(), prefetchOf, used: ++tick };
		segments.set(index, segment);
		byRead.set(r, segment);
		send({ t: "read", id: loadId, r, offset: segment.start, length: segment.length });
		return segment;
	}

	function wait(segment: Segment, signal?: AbortSignal): Promise<Segment> {
		if (segment.done) return Promise.resolve(segment);
		return new Promise<Segment>((resolve, reject) => {
			const waiter: Waiter = {
				resolve: (s) => {
					signal?.removeEventListener("abort", onAbort);
					resolve(s);
				},
				reject: (e) => {
					signal?.removeEventListener("abort", onAbort);
					reject(e);
				},
			};
			const onAbort = () => {
				segment.waiters.delete(waiter);
				reject(abortError());
				if (segment.waiters.size === 0 && !segment.done) {
					for (const s of [...segments.values()]) if (s.prefetchOf === segment.index && s.waiters.size === 0 && !s.done) drop(s, abortError(), true);
					drop(segment, abortError(), true);
				}
			};
			segment.waiters.add(waiter);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	const source: CastByteSource = {
		size: async () => size,
		async read(offset, into, signal) {
			if (signal?.aborted) throw abortError();
			if (closed) throw new Error("cast stream closed");
			if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("bad offset");
			if (offset >= size || into.length === 0) return 0;
			const index = Math.floor(offset / SEGMENT);
			const segment = ask(index, null);
			if (!segment) throw new Error("cast stream closed");
			segment.used = ++tick;
			segment.prefetchOf = null;
			for (let i = 1; i <= AHEAD; i++) {
				const next = segments.get(index + i);
				if (next) next.used = tick;
				else ask(index + i, index);
			}
			const ready = await wait(segment, signal);
			const from = offset - ready.start;
			const n = Math.min(into.length, ready.length - from, MAX_READ);
			into.set(ready.buf!.subarray(from, from + n));
			return n;
		},
	};

	return {
		source,
		get segments() {
			return segments.size;
		},
		get inFlight() {
			let n = 0;
			for (const s of segments.values()) if (!s.done) n++;
			return n;
		},
		onReply(r, length) {
			const segment = isId(r) ? byRead.get(r) : undefined;
			if (!segment) return false;
			if (segment.buf || length !== segment.length) {
				drop(segment, new Error("bad reply"), true);
				return true;
			}
			segment.buf = new Uint8Array(length);
			return true;
		},
		onFail(r) {
			const segment = byRead.get(r);
			if (!segment) return false;
			drop(segment, new Error("read failed"), false);
			return true;
		},
		onFrame(r, payload) {
			const segment = byRead.get(r);
			if (!segment) return false;
			if (!segment.buf || segment.got + payload.length > segment.length) {
				drop(segment, new Error("bad frame"), true);
				return true;
			}
			segment.buf.set(payload, segment.got);
			segment.got += payload.length;
			if (segment.got === segment.length) {
				segment.done = true;
				byRead.delete(r);
				for (const w of segment.waiters) w.resolve(segment);
				segment.waiters.clear();
			}
			return true;
		},
		close() {
			if (closed) return;
			for (const s of [...segments.values()]) drop(s, new Error("cast stream closed"), true);
			closed = true;
			segments.clear();
			byRead.clear();
		},
	};
}
