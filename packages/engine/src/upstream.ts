import { DEFAULT_MAX_FRAMES, PING_INTERVAL_MS, SESSION_CONN, type Frame } from "@magnet-stream/tunnel-protocol";

export const DEFAULT_BATCH_MS = 400;
export const DEFAULT_LAZY_MS = 2_000;
export const MAX_MERGED_DATA = 256 * 1024;
export { PING_INTERVAL_MS };

export interface UpstreamBatcherOptions {
	intervalMs?: number;
	lazyMs?: number;
	maxFrames?: number;
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
	send(frames: Frame[]): void;
}

export type FlushMode = "urgent" | "normal" | "lazy";

export class UpstreamBatcher {
	private readonly intervalMs: number;
	private readonly lazyMs: number;
	private readonly maxFrames: number;
	private readonly now: () => number;
	private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
	private readonly sendMessage: (frames: Frame[]) => void;
	private queue: Frame[] = [];
	private eager = false;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private dueAt = Infinity;
	private lastSentAt: number;
	private urgentPending = false;
	messages = 0;
	lazyMessages = 0;

	constructor(options: UpstreamBatcherOptions) {
		this.intervalMs = options.intervalMs ?? DEFAULT_BATCH_MS;
		this.lazyMs = Math.max(this.intervalMs, options.lazyMs ?? DEFAULT_LAZY_MS);
		this.maxFrames = Math.max(1, options.maxFrames ?? DEFAULT_MAX_FRAMES);
		this.now = options.now ?? Date.now;
		this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
		this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
		this.sendMessage = options.send;
		this.lastSentAt = this.now();
	}

	get pending(): number {
		return this.queue.length;
	}

	enqueue(frames: readonly Frame[], mode: FlushMode | boolean = "normal"): void {
		if (frames.length === 0) return;
		const how: FlushMode = mode === true ? "urgent" : mode === false ? "normal" : mode;
		this.queue.push(...frames);
		if (how === "urgent") {
			this.eager = true;
			if (!this.urgentPending) {
				this.urgentPending = true;
				queueMicrotask(() => {
					this.urgentPending = false;
					this.flush();
				});
			}
			return;
		}
		const now = this.now();
		if (how === "normal") {
			this.eager = true;
			this.arm(now + this.intervalMs);
		} else this.arm(Math.max(now + this.intervalMs, this.lastSentAt + this.lazyMs));
	}

	private arm(at: number): void {
		if (this.timer !== undefined && this.dueAt <= at) return;
		if (this.timer !== undefined) this.clearTimer(this.timer);
		this.dueAt = at;
		this.timer = this.setTimer(() => this.flush(), Math.max(0, at - this.now()));
	}

	flush(): void {
		if (this.timer !== undefined) {
			this.clearTimer(this.timer);
			this.timer = undefined;
		}
		this.dueAt = Infinity;
		if (this.queue.length === 0) return;
		const frames = mergeData(this.queue);
		const lazyOnly = !this.eager;
		this.queue = [];
		this.eager = false;
		this.lastSentAt = this.now();
		for (let at = 0; at < frames.length; at += this.maxFrames) {
			this.messages++;
			if (lazyOnly) this.lazyMessages++;
			this.sendMessage(frames.slice(at, at + this.maxFrames));
		}
	}

	pingIfIdle(now = this.now(), interval = PING_INTERVAL_MS): boolean {
		if (this.queue.length > 0 || now - this.lastSentAt < interval) return false;
		this.enqueue([{ type: "ping", conn: SESSION_CONN, payload: new Uint8Array(0) }], "urgent");
		return true;
	}

	cancel(): void {
		if (this.timer !== undefined) this.clearTimer(this.timer);
		this.timer = undefined;
		this.dueAt = Infinity;
		this.queue = [];
		this.eager = false;
	}
}

export function mergeData(frames: readonly Frame[]): Frame[] {
	const out: Frame[] = [];
	const open = new Map<number, { index: number; parts: Uint8Array[]; size: number }>();
	const seal = (conn: number) => {
		const cur = open.get(conn);
		if (!cur) return;
		open.delete(conn);
		if (cur.parts.length < 2) return;
		const payload = new Uint8Array(cur.size);
		let at = 0;
		for (const p of cur.parts) {
			payload.set(p, at);
			at += p.length;
		}
		out[cur.index] = { type: "data", conn, payload };
	};
	for (const f of frames) {
		if (f.type !== "data") {
			if (f.conn !== SESSION_CONN) seal(f.conn);
			out.push(f);
			continue;
		}
		const cur = open.get(f.conn);
		if (cur && cur.size + f.payload.length <= MAX_MERGED_DATA) {
			cur.parts.push(f.payload);
			cur.size += f.payload.length;
			continue;
		}
		seal(f.conn);
		open.set(f.conn, { index: out.length, parts: [f.payload], size: f.payload.length });
		out.push(f);
	}
	for (const conn of [...open.keys()]) seal(conn);
	return out;
}
