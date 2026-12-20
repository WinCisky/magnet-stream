export const CONFIRM_MS = 4_000;
export const CONFIRM_GUARD_MS = 400;

export type ConfirmPhase = "idle" | "confirm" | "working";

export interface ConfirmClock {
	now(): number;
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(id: unknown): void;
}

const realClock: ConfirmClock = {
	now: () => performance.now(),
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};

export class ConfirmGroup {
	armed: ConfirmState | null = null;
}

export const pageGroup = new ConfirmGroup();

export class ConfirmState {
	phase: ConfirmPhase = "idle";
	private readonly onChange: (phase: ConfirmPhase, previous: ConfirmPhase) => void;
	private readonly group: ConfirmGroup;
	private readonly clock: ConfirmClock;
	private armedAt = 0;
	private timer: unknown = undefined;

	constructor(
		onChange: (phase: ConfirmPhase, previous: ConfirmPhase) => void,
		opts: { group?: ConfirmGroup; clock?: ConfirmClock } = {},
	) {
		this.onChange = onChange;
		this.group = opts.group ?? pageGroup;
		this.clock = opts.clock ?? realClock;
	}

	ask(disabled: boolean): boolean {
		if (disabled || this.phase !== "idle") return false;
		const other = this.group.armed;
		if (other && other !== this) other.disarm();
		this.group.armed = this;
		this.armedAt = this.clock.now();
		this.set("confirm");
		this.timer = this.clock.setTimeout(() => this.disarm(), CONFIRM_MS);
		return true;
	}

	accepts(disabled: boolean, repeat: boolean): boolean {
		return this.phase === "confirm" && !disabled && !repeat && this.clock.now() - this.armedAt >= CONFIRM_GUARD_MS;
	}

	async confirm(run: () => Promise<void>): Promise<void> {
		if (this.phase !== "confirm") return;
		this.release();
		this.set("working");
		try {
			await run();
		} catch {
		} finally {
			this.set("idle");
		}
	}

	disarm(): void {
		if (this.phase !== "confirm") return;
		this.release();
		this.set("idle");
	}

	destroy(): void {
		this.release();
	}

	private release(): void {
		this.clock.clearTimeout(this.timer);
		this.timer = undefined;
		if (this.group.armed === this) this.group.armed = null;
	}

	private set(phase: ConfirmPhase): void {
		const previous = this.phase;
		this.phase = phase;
		if (phase !== previous) this.onChange(phase, previous);
	}
}
