// The viewer's remote on the TV (the Android TV remote, a keyboard, the
// media keys): apart from the DOM so it can be tested. Keys become the
// receiver session's local commands (session.ts `local`), which apply them
// to the <video> and report them to the sender at once.
//
// - Enter, Space, MediaPlayPause: play / pause; MediaPlay, MediaPause.
// - ArrowLeft / ArrowRight, MediaRewind / MediaFastForward: −10 s / +10 s.
//   Held, the key repeats at most every `REPEAT_MS` (4 steps a second); the
//   steps add up on a target shown at once and sought when the key is let
//   go, or `SEEK_SETTLE_MS` after the last step (longer than a keyboard's
//   first repeat delay, about 500 ms): one seek for a hold, not one per
//   step; within 0 … duration.
// - ArrowUp / ArrowDown, Back / Escape / Backspace: nothing, and their
//   default is prevented: Back never closes the receiver (the sender ends
//   it).
// - keyCode fallbacks for remotes that send no `key`: 13 Enter, 32 Space,
//   37 / 39 arrows, 179 MediaPlayPause, 415 MediaPlay, 19 MediaPause,
//   228 MediaFastForward, 412 MediaRewind.
//
// Every key we take shows the controls (`onActivity`). Some remotes send a
// button both as a key and as a Media Session action: an action within
// `ECHO_MS` of a key that did the same is dropped (no double toggle or
// double step).

import { formatTime } from "../../player/time.ts";
import type { LocalCommand, ReceiverView } from "./session.ts";

/** One step of ←/→. */
export const SKIP_MS = 10_000;
/** A held key steps at most this often. */
export const REPEAT_MS = 250;
/** The seek is made this long after the last step (or when the key is let go). */
export const SEEK_SETTLE_MS = 700;
/** A Media Session action this soon after a key that did the same is that key's echo. */
export const ECHO_MS = 250;

export type RemoteAction = "toggle" | "play" | "pause" | "back" | "forward" | "none";

const BY_KEY: Record<string, RemoteAction> = {
	Enter: "toggle",
	" ": "toggle",
	Spacebar: "toggle",
	MediaPlayPause: "toggle",
	MediaPlay: "play",
	MediaPause: "pause",
	ArrowLeft: "back",
	ArrowRight: "forward",
	MediaRewind: "back",
	MediaFastForward: "forward",
	ArrowUp: "none",
	ArrowDown: "none",
	Escape: "none",
	GoBack: "none",
	BrowserBack: "none",
	Backspace: "none",
};

const BY_CODE: Record<number, RemoteAction> = {
	13: "toggle",
	32: "toggle",
	179: "toggle",
	415: "play",
	19: "pause",
	37: "back",
	39: "forward",
	412: "back",
	228: "forward",
	38: "none",
	40: "none",
	27: "none",
	8: "none",
};

/** What a key does; null: not ours (its default stays). */
export function remoteAction(event: { key?: unknown; keyCode?: unknown }): RemoteAction | null {
	if (typeof event.key === "string" && Object.hasOwn(BY_KEY, event.key)) return BY_KEY[event.key];
	if (typeof event.keyCode === "number" && Object.hasOwn(BY_CODE, event.keyCode)) return BY_CODE[event.keyCode];
	return null;
}

export interface RemoteDeps {
	session: { local(command: LocalCommand): boolean; view(): ReceiverView | null };
	/** A key was taken: show the controls. */
	onActivity(): void;
	now?: () => number;
}

export interface Remote {
	/** A keydown; true: taken (the caller prevents its default). */
	onKey(event: { key?: unknown; keyCode?: unknown; repeat?: unknown }): boolean;
	/** A keyup: a held ←/→ is let go, its seek is made now. True: taken. */
	onKeyUp(event: { key?: unknown; keyCode?: unknown }): boolean;
	/** The position a seek in progress goes to (ms), shown instead of the element's; null: none. */
	readonly target: number | null;
	/** A media-session action (`seekto` in ms). */
	action(action: "play" | "pause" | "back" | "forward" | { seekTo: number }): void;
	dispose(): void;
}

export function createRemote(deps: RemoteDeps): Remote {
	const now = deps.now ?? (() => Date.now());
	let target: number | null = null;
	let settle: ReturnType<typeof setTimeout> | undefined;
	let lastStep = -Infinity;
	/** The last key taken: what it did, and when (for the Media Session echo). */
	let lastKey: { family: string; at: number } | null = null;
	const family = (action: RemoteAction) => (action === "toggle" || action === "play" || action === "pause" ? "playback" : action);

	function step(delta: number, repeat: boolean): void {
		const t = now();
		if (repeat && t - lastStep < REPEAT_MS) return;
		const view = deps.session.view();
		if (!view || view.state === "loading") return;
		lastStep = t;
		const from = target ?? view.at;
		const end = view.duration ?? Infinity;
		target = Math.min(end, Math.max(0, from + delta));
		clearTimeout(settle);
		settle = setTimeout(flush, SEEK_SETTLE_MS);
	}

	function flush(): void {
		clearTimeout(settle);
		settle = undefined;
		const at = target;
		target = null;
		if (at !== null) deps.session.local({ t: "seek", at });
	}

	function run(action: RemoteAction, repeat: boolean): void {
		switch (action) {
			case "toggle":
			case "play":
			case "pause":
				if (repeat) return;
				// A seek waiting to be made goes first.
				flush();
				deps.session.local({ t: action });
				return;
			case "back":
				step(-SKIP_MS, repeat);
				return;
			case "forward":
				step(SKIP_MS, repeat);
				return;
			case "none":
				return;
		}
	}

	return {
		onKey(event) {
			const action = remoteAction(event);
			if (action === null) return false;
			lastKey = { family: family(action), at: now() };
			run(action, event.repeat === true);
			deps.onActivity();
			return true;
		},
		onKeyUp(event) {
			const action = remoteAction(event);
			if (action === null) return false;
			if ((action === "back" || action === "forward") && target !== null) flush();
			return true;
		},
		get target() {
			return target;
		},
		action(action) {
			// The same button, already taken as a key.
			if (typeof action === "string" && lastKey && lastKey.family === family(action) && now() - lastKey.at < ECHO_MS) return;
			if (typeof action === "object") {
				if (!Number.isFinite(action.seekTo)) return;
				clearTimeout(settle);
				settle = undefined;
				target = null;
				deps.session.local({ t: "seek", at: Math.max(0, action.seekTo) });
			} else run(action, false);
			deps.onActivity();
		},
		dispose() {
			clearTimeout(settle);
			settle = undefined;
			target = null;
		},
	};
}

// ---------------------------------------------------------------- the controls on the screen

/** The controls stay this long after a key. */
export const OVERLAY_MS = 3_500;

export interface OverlayView {
	visible: boolean;
	/** The play state's icon: pause while playing (or waiting for data), play otherwise. */
	playing: boolean;
	/** Played fraction, 0 … 1 (0 without a duration). */
	fraction: number;
	/** "0:42 / 1:30:05" ("0:42" without a duration). */
	time: string;
}

/** What the controls show: for `OVERLAY_MS` after a key, and while paused or ended; never while loading. */
export function overlayView(view: ReceiverView | null, target: number | null, shownUntil: number, now: number): OverlayView {
	if (!view || view.state === "loading") return { visible: false, playing: false, fraction: 0, time: "" };
	const at = target ?? view.at;
	const duration = view.duration;
	const fraction = duration ? Math.min(1, Math.max(0, at / duration)) : 0;
	return {
		visible: now < shownUntil || view.state === "paused" || view.state === "ended",
		playing: view.state === "playing" || view.state === "buffering",
		fraction,
		time: duration ? `${formatTime(at)} / ${formatTime(duration)}` : formatTime(at),
	};
}
