import type { ByteSource } from "../player/source.ts";
import type { AdapterEvent, CastAdapter } from "./adapter.ts";
import { initialState, step, type CastCommand, type CastConfig, type CastErrorCode, type CastEvent, type CastState, type TimerName } from "./machine.ts";
import type { CastFormat } from "./protocol.ts";

export type CastUiEvent = Extract<CastEvent, { type: "cast" | "stop" | "play" | "pause" | "seek" | "rate" | "audio" }>;
const UI_EVENTS: readonly string[] = ["cast", "stop", "play", "pause", "seek", "rate", "audio"];

export interface CastHost {
	pauseLocal(): void;
	resumeLocal(command: { at: number; play: boolean; file: "current" | "previous" }): void;
}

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
	key: string;
	format: CastFormat | null;
	source: ByteSource;
}

export interface CastControllerOptions {
	host: CastHost;
	createAdapter: () => CastAdapter;
	config?: Partial<CastConfig>;
	onDiagnostics?: (event: CastDiagEvent) => void;
}

export interface CastController {
	readonly state: CastState;
	subscribe(listener: (state: CastState) => void): () => void;
	setFile(file: CastFile): void;
	send(event: CastUiEvent): void;
	dispose(): void;
}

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

	const guard = (call: () => void) => {
		try {
			call();
		} catch {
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
