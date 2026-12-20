import { describe, expect, it } from "vitest";
import { ScreenWakeLock, type WakeLockEnv, type WakeLockSentinelLike } from "./wake-lock";

function fakeEnv(opts: { refuse?: boolean; supported?: boolean } = {}) {
	let visible = true;
	let onVisible: (() => void) | null = null;
	const sentinels: (WakeLockSentinelLike & { fire(): void })[] = [];
	let requests = 0;
	const env: WakeLockEnv = {
		request:
			opts.supported === false
				? null
				: async () => {
						requests++;
						if (opts.refuse) throw new DOMException("no", "NotAllowedError");
						const listeners: (() => void)[] = [];
						const s = {
							released: false,
							async release() {
								if (s.released) return;
								s.released = true;
								for (const l of listeners) l();
							},
							addEventListener(_type: "release", l: () => void) {
								listeners.push(l);
							},
							fire() {
								s.released = true;
								for (const l of listeners) l();
							},
						};
						sentinels.push(s);
						return s;
					},
		visible: () => visible,
		onVisibility: (l) => {
			onVisible = l;
			return () => (onVisible = null);
		},
	};
	return {
		env,
		sentinels,
		requests: () => requests,
		setVisible(v: boolean) {
			visible = v;
			onVisible?.();
		},
		watching: () => onVisible !== null,
	};
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("ScreenWakeLock", () => {
	it("holds the lock while playing and releases it on pause", async () => {
		const f = fakeEnv();
		const lock = new ScreenWakeLock(f.env);
		lock.set(true);
		await settle();
		expect(lock.held).toBe(true);
		lock.set(true);
		await settle();
		expect(f.requests()).toBe(1);
		lock.set(false);
		await settle();
		expect(lock.held).toBe(false);
		expect(f.sentinels[0].released).toBe(true);
	});

	it("asks again when the page shows after the browser released it", async () => {
		const f = fakeEnv();
		const lock = new ScreenWakeLock(f.env);
		lock.set(true);
		await settle();
		f.sentinels[0].fire();
		f.setVisible(false);
		await settle();
		expect(lock.held).toBe(false);
		expect(f.requests()).toBe(1);
		f.setVisible(true);
		await settle();
		expect(lock.held).toBe(true);
		expect(f.requests()).toBe(2);
	});

	it("releases a lock granted after the pause", async () => {
		const f = fakeEnv();
		const lock = new ScreenWakeLock(f.env);
		lock.set(true);
		lock.set(false);
		await settle();
		expect(f.sentinels[0].released).toBe(true);
		expect(lock.held).toBe(false);
	});

	it("doesn't retry in a loop after a refusal, only on the next play", async () => {
		const f = fakeEnv({ refuse: true });
		const lock = new ScreenWakeLock(f.env);
		lock.set(true);
		await settle();
		await settle();
		expect(f.requests()).toBe(1);
		lock.set(true);
		await settle();
		expect(f.requests()).toBe(1);
		lock.set(false);
		lock.set(true);
		await settle();
		expect(f.requests()).toBe(2);
	});

	it("does nothing without the API, and stops watching on dispose", async () => {
		const f = fakeEnv({ supported: false });
		const lock = new ScreenWakeLock(f.env);
		lock.set(true);
		await settle();
		expect(lock.held).toBe(false);
		expect(f.watching()).toBe(true);
		lock.dispose();
		expect(f.watching()).toBe(false);
	});
});
