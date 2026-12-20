// Keeps the screen awake while the video plays on this page (Screen Wake Lock API).
// libmedia draws on a canvas, so the browser doesn't know a video is playing and lets the screen sleep;
// a native <video> may be covered by the browser already, the lock is harmless then.
// The browser releases the lock when the page is hidden: it is asked for again when the page shows.

export interface WakeLockSentinelLike {
	readonly released: boolean;
	release(): Promise<void>;
	addEventListener(type: "release", listener: () => void): void;
}

export interface WakeLockEnv {
	request: ((type: "screen") => Promise<WakeLockSentinelLike>) | null;
	visible: () => boolean;
	onVisibility: (listener: () => void) => () => void;
}

export function browserWakeLockEnv(): WakeLockEnv {
	const nav = globalThis.navigator as (Navigator & { wakeLock?: { request(type: "screen"): Promise<WakeLockSentinelLike> } }) | undefined;
	const doc = globalThis.document as Document | undefined;
	return {
		request: nav?.wakeLock ? (type) => nav.wakeLock!.request(type) : null,
		visible: () => doc?.visibilityState === "visible",
		onVisibility: (listener) => {
			doc?.addEventListener("visibilitychange", listener);
			return () => doc?.removeEventListener("visibilitychange", listener);
		},
	};
}

export class ScreenWakeLock {
	private wanted = false;
	private sentinel: WakeLockSentinelLike | null = null;
	private pending: Promise<void> | null = null;
	// After a refusal, no new request until the next play or the page showing again (no retry loop).
	private refused = false;
	private readonly env: WakeLockEnv;
	private readonly unwatch: () => void;

	constructor(env: WakeLockEnv = browserWakeLockEnv()) {
		this.env = env;
		this.unwatch = env.onVisibility(() => {
			this.refused = false;
			this.sync();
		});
	}

	get held(): boolean {
		return this.sentinel !== null && !this.sentinel.released;
	}

	/** true while the video plays locally (not paused, ended, failed or cast). */
	set(wanted: boolean): void {
		if (wanted && !this.wanted) this.refused = false;
		this.wanted = wanted;
		this.sync();
	}

	dispose(): void {
		this.wanted = false;
		this.unwatch();
		this.sync();
	}

	private sync(): void {
		if (this.wanted && this.env.visible()) {
			if (this.held || this.pending || this.refused || !this.env.request) return;
			this.pending = this.env
				.request("screen")
				.then(
					(sentinel) => {
						this.sentinel = sentinel;
						sentinel.addEventListener("release", () => {
							if (this.sentinel === sentinel) this.sentinel = null;
						});
					},
					() => {
						this.refused = true;
						// Refused (no user activation yet, battery saver, policy): the screen may sleep, nothing else changes.
					},
				)
				.finally(() => {
					this.pending = null;
					this.sync();
				});
			return;
		}
		if ((!this.wanted || !this.env.visible()) && this.sentinel) {
			const sentinel = this.sentinel;
			this.sentinel = null;
			void sentinel.release().catch(() => {});
		}
	}
}
