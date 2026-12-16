// The TV's remote: keys → the receiver session's local commands (a fake
// session over a fake <video>), holds, and what the controls show.

import { afterEach, describe, expect, it, vi } from "vitest";
import { createRemote, ECHO_MS, OVERLAY_MS, overlayView, REPEAT_MS, remoteAction, SEEK_SETTLE_MS, SKIP_MS } from "./remote";
import type { LocalCommand, ReceiverView } from "./session";

afterEach(() => vi.useRealTimers());

/** A session over a fake <video>: the commands, applied as the real session does. */
function fakeSession(view: Partial<ReceiverView> | null = {}) {
	const video = { paused: false, at: 30_000, duration: 120_000 as number | null };
	const commands: LocalCommand[] = [];
	const session = {
		local(c: LocalCommand) {
			if (!view) return false;
			commands.push(c);
			if (c.t === "toggle") video.paused = !video.paused;
			else if (c.t === "play") video.paused = false;
			else if (c.t === "pause") video.paused = true;
			else video.at = Math.min(video.duration ?? Infinity, Math.max(0, c.at));
			return true;
		},
		view(): ReceiverView | null {
			if (!view) return null;
			return { state: video.paused ? "paused" : "playing", at: video.at, duration: video.duration, audio: null, ...view };
		},
	};
	return { session, video, commands };
}

function setup(view: Partial<ReceiverView> | null = {}) {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	const fake = fakeSession(view);
	let shown = 0;
	const remote = createRemote({ session: fake.session, onActivity: () => shown++ });
	const key = (key: string, extra: { keyCode?: number; repeat?: boolean } = {}) => remote.onKey({ key, ...extra });
	return { ...fake, remote, key, shown: () => shown, run: (ms: number) => vi.advanceTimersByTimeAsync(ms) };
}

describe("remote keys", () => {
	it("maps keys and keyCodes; not ours: null", () => {
		expect(["Enter", " ", "MediaPlayPause"].map((key) => remoteAction({ key }))).toEqual(["toggle", "toggle", "toggle"]);
		expect(remoteAction({ key: "MediaPlay" })).toBe("play");
		expect(remoteAction({ key: "MediaPause" })).toBe("pause");
		expect(["ArrowLeft", "MediaRewind"].map((key) => remoteAction({ key }))).toEqual(["back", "back"]);
		expect(["ArrowRight", "MediaFastForward"].map((key) => remoteAction({ key }))).toEqual(["forward", "forward"]);
		expect(["ArrowUp", "ArrowDown", "Escape", "GoBack", "BrowserBack", "Backspace"].map((key) => remoteAction({ key }))).toEqual(Array(6).fill("none"));
		// Remotes that send only a keyCode ("Unidentified" key).
		const codes: [number, string][] = [
			[179, "toggle"],
			[415, "play"],
			[19, "pause"],
			[228, "forward"],
			[412, "back"],
			[13, "toggle"],
			[32, "toggle"],
			[37, "back"],
			[39, "forward"],
		];
		for (const [keyCode, action] of codes) expect(remoteAction({ key: "Unidentified", keyCode }), String(keyCode)).toBe(action);
		expect(remoteAction({ key: "a", keyCode: 65 })).toBeNull();
		expect(remoteAction({})).toBeNull();
		expect(remoteAction({ key: "__proto__" })).toBeNull();
		expect(remoteAction({ key: "toString" })).toBeNull();
	});

	it("Enter / Space / MediaPlayPause toggle; MediaPlay / MediaPause; each shows the controls", async () => {
		const r = setup();
		expect(r.key("Enter")).toBe(true);
		expect(r.video.paused).toBe(true);
		expect(r.key(" ")).toBe(true);
		expect(r.video.paused).toBe(false);
		r.key("MediaPause");
		r.key("MediaPause");
		expect(r.video.paused).toBe(true);
		r.key("MediaPlay");
		expect(r.video.paused).toBe(false);
		// A held Enter doesn't flicker play/pause.
		r.key("Enter", { repeat: true });
		expect(r.video.paused).toBe(false);
		expect(r.shown()).toBe(6);
	});

	it("← / → step 10 s, sought once the steps settle; within 0 … duration", async () => {
		const r = setup();
		r.key("ArrowRight");
		expect(r.remote.target).toBe(30_000 + SKIP_MS);
		expect(r.commands).toEqual([]);
		await r.run(SEEK_SETTLE_MS);
		expect(r.commands).toEqual([{ t: "seek", at: 40_000 }]);
		expect(r.remote.target).toBeNull();
		// Clamped at both ends.
		r.video.at = 5_000;
		r.key("MediaRewind");
		expect(r.remote.target).toBe(0);
		await r.run(SEEK_SETTLE_MS);
		r.video.at = 115_000;
		r.key("MediaFastForward");
		expect(r.remote.target).toBe(120_000);
		// Play/pause with a seek waiting: the seek first.
		r.key("Enter");
		expect(r.commands.slice(-2)).toEqual([{ t: "seek", at: 120_000 }, { t: "toggle" }]);
	});

	it("a hold as a keyboard sends it (first repeat after 500 ms, then every 33 ms) makes ONE seek, at keyup", async () => {
		const r = setup();
		r.key("ArrowRight");
		await r.run(500);
		expect(r.commands).toEqual([]);
		for (let t = 500; t < 1_000; t += 33) {
			r.key("ArrowRight", { repeat: true });
			await r.run(33);
		}
		expect(r.commands).toEqual([]);
		const target = r.remote.target;
		expect(target).toBe(30_000 + 3 * SKIP_MS);
		expect(r.remote.onKeyUp({ key: "ArrowRight" })).toBe(true);
		expect(r.commands).toEqual([{ t: "seek", at: target }]);
		expect(r.commands).toHaveLength(1);
		await r.run(SEEK_SETTLE_MS * 2);
		expect(r.commands).toHaveLength(1);
		// A keyup with nothing waiting: nothing.
		r.remote.onKeyUp({ key: "ArrowLeft" });
		expect(r.commands).toHaveLength(1);
		expect(r.remote.onKeyUp({ key: "a" })).toBe(false);
	});

	it("held mid-file, a key steps at most every REPEAT_MS", async () => {
		const r = setup();
		r.video.at = 600_000;
		r.video.duration = 3_600_000;
		// 1 s of repeats every 33 ms: 4 steps (0, ~264, ~528, ~792 ms), not 31.
		for (let i = 0; i < 31; i++) {
			r.key("ArrowRight", { repeat: i > 0 });
			await r.run(33);
		}
		expect(r.remote.target).toBe(600_000 + 4 * SKIP_MS);
		r.remote.onKeyUp({ key: "ArrowRight" });
		expect(r.commands).toEqual([{ t: "seek", at: 640_000 }]);
		expect(REPEAT_MS).toBe(250);
	});

	it("Up / Down / Back: taken (Back never closes the receiver), nothing done", () => {
		const r = setup();
		for (const key of ["ArrowUp", "ArrowDown", "Escape", "GoBack", "Backspace"]) expect(r.key(key)).toBe(true);
		expect(r.remote.onKey({ key: "Unidentified", keyCode: 27 })).toBe(true);
		expect(r.commands).toEqual([]);
		expect(r.key("a")).toBe(false);
	});

	it("no media (nothing loaded, or still loading): keys are taken but do nothing", async () => {
		const none = setup(null);
		expect(none.key("Enter")).toBe(true);
		expect(none.key("ArrowRight")).toBe(true);
		await none.run(SEEK_SETTLE_MS * 2);
		expect(none.commands).toEqual([]);
		const loading = setup({ state: "loading" });
		loading.key("ArrowRight");
		await loading.run(SEEK_SETTLE_MS * 2);
		expect(loading.commands).toEqual([]);
	});

	it("a Media Session action right after a key that did the same is dropped (no double toggle or step)", async () => {
		const r = setup();
		r.key("MediaPlayPause");
		r.remote.action("pause");
		expect(r.commands).toEqual([{ t: "toggle" }]);
		r.key("ArrowRight");
		r.remote.action("forward");
		expect(r.remote.target).toBe(40_000);
		// Another action, or the same one later: taken.
		r.remote.action("back");
		expect(r.remote.target).toBe(30_000);
		await r.run(ECHO_MS);
		r.remote.action("play");
		expect(r.commands.at(-1)).toEqual({ t: "play" });
	});

	it("media-session actions (remotes that send them instead of keys)", () => {
		const r = setup();
		r.remote.action("pause");
		r.remote.action({ seekTo: 61_000 });
		r.remote.action({ seekTo: Number.NaN });
		r.remote.action("play");
		expect(r.commands).toEqual([{ t: "pause" }, { t: "seek", at: 61_000 }, { t: "play" }]);
	});
});

describe("the controls on the screen", () => {
	const view = (over: Partial<ReceiverView> = {}): ReceiverView => ({ state: "playing", at: 42_000, duration: 5_405_000, audio: null, ...over });

	it("show for OVERLAY_MS after a key, and while paused or ended; never while loading or without media", () => {
		expect(overlayView(view(), null, 10_000, 10_000 - 1)).toMatchObject({ visible: true, playing: true, time: "0:42 / 1:30:05" });
		expect(overlayView(view(), null, 10_000, 10_000).visible).toBe(false);
		expect(overlayView(view({ state: "paused" }), null, 0, 10_000)).toMatchObject({ visible: true, playing: false });
		expect(overlayView(view({ state: "ended" }), null, 0, 10_000).visible).toBe(true);
		expect(overlayView(view({ state: "buffering" }), null, 0, 10_000)).toMatchObject({ visible: false, playing: true });
		expect(overlayView(view({ state: "loading" }), null, Infinity, 0).visible).toBe(false);
		expect(overlayView(null, null, Infinity, 0).visible).toBe(false);
		expect(OVERLAY_MS).toBeGreaterThanOrEqual(3_000);
		expect(OVERLAY_MS).toBeLessThanOrEqual(4_000);
	});

	it("a seek in progress shows its target; no duration: the time alone", () => {
		expect(overlayView(view({ duration: 100_000 }), 50_000, 1, 0)).toMatchObject({ fraction: 0.5, time: "0:50 / 1:40" });
		expect(overlayView(view({ duration: null }), null, 1, 0)).toMatchObject({ fraction: 0, time: "0:42" });
	});
});
