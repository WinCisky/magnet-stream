// The logic of ConfirmDelete (confirm-delete.svelte, docs/design.md §4.2),
// apart from the DOM so it can be tested: idle → armed (the confirm button,
// for CONFIRM_MS) → working (until the deletion settles) → idle.
//
// - One armed confirmation per page (a group): arming one disarms the others,
//   so two deletes can't be confirmed side by side.
// - A confirm click counts only when it is deliberate: not while disabled, not
//   the second click of a double click or a held key's repeat, and not within
//   CONFIRM_GUARD_MS of arming.
// - Disabled while armed: back to idle.

/** How long the confirm step waits for the second click (the same everywhere). */
export const CONFIRM_MS = 4_000;
/** A confirm click this soon after arming is taken for the same gesture, and ignored. */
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

/** The confirmations that exclude each other (the page's, by default). */
export class ConfirmGroup {
	armed: ConfirmState | null = null;
}

/** The page's group: every ConfirmDelete in it. */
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

	/** The trash button: arm (disarming any other of the group). False if it can't. */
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

	/**
	 * Whether a click on the confirm button counts. `repeat`: the second
	 * click of a double click (`detail > 1`) or a held key's repeat.
	 */
	accepts(disabled: boolean, repeat: boolean): boolean {
		return this.phase === "confirm" && !disabled && !repeat && this.clock.now() - this.armedAt >= CONFIRM_GUARD_MS;
	}

	/** Run the deletion (once `accepts` said yes); errors are the caller's to show. Resolves when it settled. */
	async confirm(run: () => Promise<void>): Promise<void> {
		if (this.phase !== "confirm") return;
		this.release();
		this.set("working");
		try {
			await run();
		} catch {
			// Shown by the caller.
		} finally {
			this.set("idle");
		}
	}

	/** Back to idle if armed (timeout, disabled, another one armed). */
	disarm(): void {
		if (this.phase !== "confirm") return;
		this.release();
		this.set("idle");
	}

	/** The component goes away. */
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
