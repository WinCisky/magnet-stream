// The host of the Cast state machine (U4-05; docs/player.md › Casting ›
// The UI): it runs machine.ts for one opened file. It owns the clock (the
// machine's `startTimer` / `cancelTimer` become setTimeout, their firing a
// `timeout` event), maps the adapter commands onto the CastAdapter (adding
// the file's ByteSource and format to `load`), hands `pauseLocal` and
// `resumeLocal` to the page's player, and feeds the adapter's events and
// the viewer's actions back to `step()`.
//
// - The adapter is made once the file may be cast (`setFile` with a format:
//   every file is tried, format.ts): a file that may not (no format) never
//   brings in the sender SDK, not even the device watching; the SDK itself
//   loads only when a device may exist (docs/decisions/cast.md › When the
//   sender SDK may load). Its `setCastable` follows every `setFile`.
// - Events are processed one at a time, in order: an event sent while the
//   commands of another run (a fake adapter answering at once, a host
//   callback sending a control) waits for them to finish.
// - `send({ type: "cast" })` must run inside the click: the machine answers
//   with `connect`, and the adapter's device picker needs the user gesture,
//   so the commands run synchronously within the call.
// - Nothing here logs. The device's name stays inside the machine's opaque
//   label; the diagnostics callback gets counters' names and error codes only.

import type { ByteSource } from "../player/source.ts";
import type { AdapterEvent, CastAdapter } from "./adapter.ts";
import { initialState, step, type CastCommand, type CastConfig, type CastErrorCode, type CastEvent, type CastState, type TimerName } from "./machine.ts";
import type { CastFormat } from "./protocol.ts";

/** What the viewer does: Cast, Stop (or Cancel), and the player's controls while the receiver has playback (the audio track too). */
export type CastUiEvent = Extract<CastEvent, { type: "cast" | "stop" | "play" | "pause" | "seek" | "rate" | "audio" }>;
const UI_EVENTS: readonly string[] = ["cast", "stop", "play", "pause", "seek", "rate", "audio"];

/** The page's player, as the machine drives it. */
export interface CastHost {
	/** The receiver takes over: pause the page's player (the recovery goes on). */
	pauseLocal(): void;
	/**
	 * The page's player has playback again, at `at` ms, playing or paused.
	 * `file: "previous"`: the cast ended because another file was opened; `at`
	 * and `play` are that file's, not a place to seek this one to.
	 */
	resumeLocal(command: { at: number; play: boolean; file: "current" | "previous" }): void;
}

/**
 * Counters for the diagnostics (no names, no hashes):
 * - `started`: a cast was asked for (the device picker opened);
 * - `failed`: a cast failed, with the machine's error code (all but `session_ended`);
 * - `fallback`: …and the page's player took playback back;
 * - `endedElsewhere`: the session was ended from Chrome's Cast menu, the TV or another sender (not a failure);
 * - `stopped`: the viewer stopped it (or opened another file);
 * - `cancelled`: the viewer closed the device picker;
 * - `rejoin`: a lost receiver was asked back; `rejoined`: it came back.
 */
export type CastDiagEvent =
	| { type: "started" }
	| { type: "failed"; code: Exclude<CastErrorCode, "session_ended"> }
	| { type: "endedElsewhere" }
	| { type: "fallback" }
	| { type: "stopped" }
	| { type: "cancelled" }
	| { type: "rejoin" }
	| { type: "rejoined" };

export interface CastFile {
	/** Opaque per opened file (a counter: never the info-hash or the file name). */
	key: string;
	/** From `canCast(file)`: the container to load, or null when the file may not be cast (an empty one). */
	format: CastFormat | null;
	/** The page player's bytes: the receiver reads the file through them. */
	source: ByteSource;
}

export interface CastControllerOptions {
	host: CastHost;
	/** Makes the adapter; called once, when a file that can be cast is set. */
	createAdapter: () => CastAdapter;
	/** The machine's timeouts (tests); the defaults otherwise. */
	config?: Partial<CastConfig>;
	onDiagnostics?: (event: CastDiagEvent) => void;
}

export interface CastController {
	readonly state: CastState;
	/** Called with every new state; returns the unsubscribe function. */
	subscribe(listener: (state: CastState) => void): () => void;
	/** The file the page has open, and whether it can be cast. Call it again when the verdict changes. */
	setFile(file: CastFile): void;
	/** The viewer's actions. `cast` must be sent from the click handler. */
	send(event: CastUiEvent): void;
	/** The player is going away: timers cleared, the adapter disposed (any session ended). No `resumeLocal`. */
	dispose(): void;
}

/** The states where the receiver plays the media again after a rejoin. */
const BACK: ReadonlySet<string> = new Set(["loading", "playing", "paused", "buffering", "ended"]);

export function createCastController(options: CastControllerOptions): CastController {
	const { host, createAdapter, onDiagnostics } = options;
	let state: CastState = initialState({ config: options.config });
	let file: CastFile | null = null;
	let adapter: CastAdapter | null = null;
	let unsubscribe: (() => void) | null = null;
	let disposed = false;
	const listeners = new Set<(state: CastState) => void>();
	const timers = new Map<TimerName, ReturnType<typeof setTimeout>>();
	const queue: CastEvent[] = [];
	let running = false;

	/** A host callback that throws must not stop the commands after it (a timer left unarmed would wait forever). */
	const guard = (call: () => void) => {
		try {
			call();
		} catch {
			// The page's player failed on its own; the machine goes on.
		}
	};
	const diag = (event: CastDiagEvent) => guard(() => onDiagnostics?.(event));

	function dispatch(event: CastEvent): void {
		if (disposed) return;
		queue.push(event);
		if (running) return;
		running = true;
		try {
			while (queue.length > 0 && !disposed) {
				const next = queue.shift() as CastEvent;
				const before = state;
				const result = step(state, next);
				state = result.state;
				run(result.commands, next, before);
				if (state !== before) for (const l of [...listeners]) guard(() => l(state));
			}
		} finally {
			running = false;
			queue.length = 0;
		}
	}

	/** An outcome the adapter can't report (none made, no format): answered in a microtask, as the adapter would. */
	function later(event: CastEvent): void {
		queueMicrotask(() => dispatch(event));
	}

	function run(commands: readonly CastCommand[], cause: CastEvent, before: CastState): void {
		const failed = commands.some((c) => c.type === "showError" && c.code !== "session_ended");
		for (const c of commands) {
			if (disposed) return;
			guard(() => exec(c, failed, cause));
		}
		if (before.name === "reconnecting" && BACK.has(state.name)) diag({ type: "rejoined" });
	}

	/** One command. An adapter or host call that throws is skipped: the next commands (the timer) still run. */
	function exec(c: CastCommand, failed: boolean, cause: CastEvent): void {
		switch (c.type) {
			case "connect":
				diag({ type: "started" });
				if (adapter) adapter.connect({ cast: c.cast });
				else later({ type: "sessionFailed", cast: c.cast, reason: "error" });
				break;
			case "rejoin":
				diag({ type: "rejoin" });
				if (adapter) adapter.rejoin({ cast: c.cast });
				else later({ type: "sessionFailed", cast: c.cast, reason: "error" });
				break;
			case "load":
				if (adapter && file?.format) adapter.load({ at: c.at, play: c.play, rate: c.rate, audio: c.audio, seq: c.seq, source: file.source, format: file.format });
				else later({ type: "loadFailed", cast: state.ctx.castId, reason: "unsupported" });
				break;
			case "play":
				adapter?.play({ seq: c.seq });
				break;
			case "pause":
				adapter?.pause({ seq: c.seq });
				break;
			case "seek":
				adapter?.seek({ at: c.at, seq: c.seq });
				break;
			case "setRate":
				adapter?.setRate({ rate: c.rate, seq: c.seq });
				break;
			case "setAudio":
				adapter?.setAudio({ audio: c.audio, seq: c.seq });
				break;
			case "disconnect":
				if (adapter) adapter.disconnect({ cast: state.ctx.castId });
				else later({ type: "sessionEnded", cast: state.ctx.castId });
				break;
			case "pauseLocal":
				host.pauseLocal();
				break;
			case "resumeLocal":
				if (failed) diag({ type: "fallback" });
				else if (cause.type !== "sessionEnded") diag({ type: cause.type === "sessionFailed" ? "cancelled" : "stopped" });
				host.resumeLocal({ at: c.at, play: c.play, file: c.file });
				break;
			case "showError":
				diag(c.code === "session_ended" ? { type: "endedElsewhere" } : { type: "failed", code: c.code });
				break;
			case "startTimer": {
				clearTimeout(timers.get(c.timer));
				const { timer, id } = c;
				timers.set(
					timer,
					setTimeout(() => {
						timers.delete(timer);
						dispatch({ type: "timeout", timer, id });
					}, c.ms),
				);
				break;
			}
			case "cancelTimer":
				clearTimeout(timers.get(c.timer));
				timers.delete(c.timer);
				break;
			default: {
				// Every command of the machine is handled: a new one fails the typecheck here.
				const unhandled: never = c;
				return unhandled;
			}
		}
	}

	function ensureAdapter(): void {
		if (adapter || disposed) return;
		adapter = createAdapter();
		unsubscribe = adapter.subscribe((event: AdapterEvent) => dispatch(event));
	}

	return {
		get state() {
			return state;
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		setFile(next) {
			if (disposed) return;
			file = next;
			const castable = next.format !== null;
			if (castable) ensureAdapter();
			adapter?.setCastable(castable);
			dispatch({ type: "format", key: next.key, canCast: castable });
		},
		send(event) {
			// A host that passes something else (a timeout, an adapter event) is ignored.
			if (!UI_EVENTS.includes((event as { type?: unknown })?.type as string)) return;
			dispatch(event);
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			for (const t of timers.values()) clearTimeout(t);
			timers.clear();
			unsubscribe?.();
			unsubscribe = null;
			adapter?.dispose();
			adapter = null;
			listeners.clear();
			queue.length = 0;
		},
	};
}
