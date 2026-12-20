import { formatTime } from "../../player/time.ts";
import type { LocalCommand, ReceiverView } from "./session.ts";

export const SKIP_MS = 10_000;
export const REPEAT_MS = 250;
export const SEEK_SETTLE_MS = 700;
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

export function remoteAction(event: { key?: unknown; keyCode?: unknown }): RemoteAction | null {
	if (typeof event.key === "string" && Object.hasOwn(BY_KEY, event.key)) return BY_KEY[event.key];
	if (typeof event.keyCode === "number" && Object.hasOwn(BY_CODE, event.keyCode)) return BY_CODE[event.keyCode];
	return null;
}

export interface RemoteDeps {
	session: { local(command: LocalCommand): boolean; view(): ReceiverView | null };
	onActivity(): void;
	now?: () => number;
}

export interface Remote {
	onKey(event: { key?: unknown; keyCode?: unknown; repeat?: unknown }): boolean;
	onKeyUp(event: { key?: unknown; keyCode?: unknown }): boolean;
	readonly target: number | null;
	action(action: "play" | "pause" | "back" | "forward" | { seekTo: number }): void;
	dispose(): void;
}

export function createRemote(deps: RemoteDeps): Remote {
	const now = deps.now ?? (() => Date.now());
	let target: number | null = null;
	let settle: ReturnType<typeof setTimeout> | undefined;
	let lastStep = -Infinity;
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

export const OVERLAY_MS = 3_500;

export interface OverlayView {
	visible: boolean;
	playing: boolean;
	fraction: number;
	time: string;
}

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
