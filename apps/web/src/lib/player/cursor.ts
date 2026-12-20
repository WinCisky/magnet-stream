import type { ByteSource } from "./source";

const WAITING_AFTER_MS = 400;

export class ReadCursor {
	pos = 0;
	waitingSince: number | null = null;
	private readonly controller = new AbortController();
	private pending = 0;
	private seeks = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;

	constructor(
		private readonly source: ByteSource,
		private readonly onWaiting: (waiting: boolean, ms: number) => void = () => {},
		private readonly now: () => number = () => performance.now(),
		private readonly waitingAfterMs = WAITING_AFTER_MS,
		private readonly hold?: (offset: number, signal: AbortSignal) => Promise<void>,
	) {}

	size(): Promise<number> {
		return this.source.size(this.controller.signal);
	}

	seek(pos: number): void {
		this.seeks++;
		this.pos = Math.max(0, pos);
	}

	async read(into: Uint8Array): Promise<number> {
		const startedAt = this.now();
		if (this.pending++ === 0) this.timer = setTimeout(() => this.startWaiting(startedAt), this.waitingAfterMs);
		try {
			const at = this.pos;
			const seeks = this.seeks;
			const n = await this.source.read(at, into, this.controller.signal);
			if (n > 0 && this.waitingSince !== null && this.hold) await this.hold(at, this.controller.signal);
			if (this.seeks === seeks) this.pos = at + n;
			return n;
		} finally {
			if (--this.pending === 0) {
				clearTimeout(this.timer);
				this.stopWaiting();
			}
		}
	}

	stop(): void {
		this.controller.abort();
		clearTimeout(this.timer);
		this.stopWaiting();
	}

	get stopped(): boolean {
		return this.controller.signal.aborted;
	}

	private startWaiting(since: number): void {
		if (this.waitingSince !== null || this.stopped) return;
		this.waitingSince = since;
		this.onWaiting(true, 0);
	}

	private stopWaiting(): void {
		if (this.waitingSince === null) return;
		const ms = this.now() - this.waitingSince;
		this.waitingSince = null;
		this.onWaiting(false, ms);
	}
}
