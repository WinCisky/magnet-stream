// The libmedia wrapper (`VideoPlayer`) against a fake AVPlayer that keeps
// libmedia 1.3.1's status rules: `play()` throws "player status is not
// loaded, please call load method first" unless the player is loaded (never
// played) or paused, so never while it seeks or while a play is under way;
// `pause()` and `seek()` take any status. Casting hands playback over with
// `pause()`, then back with `seek(at)` and `play()` at once (video-player.svelte
// `resumeLocal`): the wrapper must keep libmedia's calls in an order it takes.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => {
	const LOADED = 4;
	const PLAYING = 5;
	const PLAYED = 6;
	const ENDED = 7;
	const PAUSED = 8;
	const SEEKING = 9;
	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
	/** Every call the wrapper made, with the status libmedia was in. */
	const calls: string[] = [];
	const players: FakeAVPlayer[] = [];

	class CustomIOLoader {}

	class FakeAVPlayer {
		static audioContext: unknown = { state: "running", resume: async () => {} };
		static IOLoader = { CustomIOLoader };
		status = 0;
		lastStatus = 0;
		/** ms of video at the clock. */
		clock = 0;
		seekMs = 30;
		playMs = 20;
		private readonly listeners = new Map<string, ((...args: unknown[]) => void)[]>();

		constructor() {
			players.push(this);
		}
		get currentTime(): bigint {
			return BigInt(Math.round(this.clock));
		}
		on(event: string, fn: (...args: unknown[]) => void): void {
			this.listeners.set(event, [...(this.listeners.get(event) ?? []), fn]);
		}
		fire(event: string, ...args: unknown[]): void {
			for (const fn of this.listeners.get(event) ?? []) fn(...args);
		}
		async load(): Promise<void> {
			this.status = LOADED;
		}
		async play(): Promise<void> {
			calls.push(`play@${this.status}`);
			if (this.status === PLAYED) return;
			if (this.status === ENDED) {
				await wait(this.seekMs);
				this.clock = 0;
				this.status = PLAYED;
				return;
			}
			// libmedia 1.3.1 AVPlayer.play: a fatal log, which throws.
			if (this.status !== LOADED && this.status !== PAUSED) throw new Error("[AVPlayer.ts][line 2637] [fatal]: player status is not loaded, please call load method first");
			if (this.status === PAUSED) {
				await wait(1);
				this.status = PLAYED;
				return;
			}
			this.status = PLAYING;
			await wait(this.playMs);
			this.status = PLAYED;
		}
		async pause(): Promise<void> {
			calls.push(`pause@${this.status}`);
			await wait(1);
			if (this.status === SEEKING) this.lastStatus = PAUSED;
			else this.status = PAUSED;
		}
		async seek(at: bigint): Promise<void> {
			calls.push(`seek@${this.status}`);
			if (this.status === SEEKING) return; // "player is seeking now"
			this.lastStatus = this.status;
			this.status = SEEKING;
			await wait(this.seekMs);
			this.clock = Number(at);
			// From the end libmedia replays from the target.
			this.status = this.lastStatus === ENDED ? PLAYED : this.lastStatus;
		}
		/** The video ran out: libmedia's `ended`. */
		end(): void {
			this.status = ENDED;
			this.clock = 40_000;
			this.fire("ended");
		}
		isSuspended = () => false;
		async resume(): Promise<void> {}
		isMSE = () => false;
		resize(): void {}
		setVolume(): void {}
		setPlaybackRate(): void {}
		getPlaybackRate = () => 1;
		setSubtitleEnable(): void {}
		getSelectedSubtitleStreamId = () => -1;
		getSelectedVideoStreamId = () => 0;
		getSelectedAudioStreamId = () => 1;
		async selectAudio(): Promise<void> {}
		getDuration = () => BigInt(40_000);
		getStreams = () => [
			{ id: 0, codecpar: { codecType: 0, codecId: 173, height: 720 } },
			{ id: 1, codecpar: { codecType: 1, codecId: 86018, chLayout: { nbChannels: 2 } } },
		];
		getStats = () => ({ videoStutter: 0, audioStutter: 0 });
		async destroy(): Promise<void> {
			this.status = 0;
		}
	}
	return { FakeAVPlayer, calls, players, PLAYED, PAUSED };
});

vi.mock("@libmedia/avplayer", () => ({ default: fake.FakeAVPlayer }));

const { VideoPlayer } = await import("./player");
type Player = InstanceType<typeof VideoPlayer>;
type State = Player["current"];

const SIZE = 1 << 20;
/** A local file: every byte readable at once (no start hold). */
const source = {
	size: async () => SIZE,
	read: async (offset: number, into: Uint8Array) => Math.max(0, Math.min(into.length, SIZE - offset)),
};

const open: Player[] = [];
let errors: string[] = [];

function makePlayer(): { player: Player; states: State[] } {
	const states: State[] = [];
	const player = new VideoPlayer({
		container: { offsetWidth: 640, offsetHeight: 360 } as HTMLDivElement,
		source,
		name: "clip.mkv",
		onChange: (s) => {
			states.push(s);
			if (s.status === "error") errors.push(s.error ?? "");
		},
	});
	open.push(player);
	return { player, states };
}

async function until(test: () => boolean, ms = 2_000): Promise<void> {
	const end = Date.now() + ms;
	while (!test()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 5));
	}
}

const lib = () => fake.players.at(-1)!;

/** Loaded, played and playing (libmedia played). */
async function playing(): Promise<Player> {
	const { player } = makePlayer();
	await until(() => player.current.status === "ready");
	await player.play();
	expect(player.current.status).toBe("playing");
	expect(lib().status).toBe(fake.PLAYED);
	return player;
}

/** What `resumeLocal { at, play }` does once the player has played: a seek, and at once a play. */
async function handBack(player: Player, at: number, play: boolean): Promise<void> {
	const seek = player.seek(at);
	const played = play ? player.play() : Promise.resolve();
	await Promise.all([seek, played]);
}

beforeEach(() => {
	errors = [];
	fake.calls.length = 0;
	vi.stubGlobal("location", { href: "http://localhost/" });
	vi.stubGlobal("document", { addEventListener() {}, removeEventListener() {}, visibilityState: "visible" });
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
});

afterEach(async () => {
	await Promise.all(open.splice(0).map((p) => p.destroy()));
	vi.unstubAllGlobals();
});

describe("VideoPlayer: libmedia's calls in an order it takes", () => {
	it("a play right after a seek (paused): waits for the seek, then plays from the target", async () => {
		const player = await playing();
		await player.pause();
		expect(lib().status).toBe(fake.PAUSED);
		fake.calls.length = 0;
		await handBack(player, 20_000, true);
		expect(errors).toEqual([]);
		expect(fake.calls).toEqual(["seek@8", "play@8"]);
		expect(player.current.status).toBe("playing");
		expect(lib().clock).toBe(20_000);
	});

	it("a play right after a seek while playing: no play while libmedia seeks", async () => {
		const player = await playing();
		fake.calls.length = 0;
		await handBack(player, 12_000, true);
		expect(errors).toEqual([]);
		expect(fake.calls).toEqual(["seek@6", "play@6"]);
		expect(player.current.status).toBe("playing");
	});

	it("quick seeks then a play: the play waits for the last of them", async () => {
		const player = await playing();
		await player.pause();
		fake.calls.length = 0;
		const seeks = [player.seek(5_000), player.seek(9_000), player.seek(15_000)];
		await Promise.all([...seeks, player.play()]);
		expect(errors).toEqual([]);
		expect(fake.calls.filter((c) => c.startsWith("play"))).toEqual(["play@8"]);
		expect(lib().clock).toBe(15_000);
		expect(player.current.status).toBe("playing");
	});

	it("a seek and a play from the end: libmedia replays from the target, once", async () => {
		const player = await playing();
		lib().end();
		expect(player.current.status).toBe("ended");
		fake.calls.length = 0;
		await handBack(player, 7_000, true);
		expect(errors).toEqual([]);
		expect(fake.calls).toEqual(["seek@7", "play@6"]);
		expect(player.current.status).toBe("playing");
		expect(lib().clock).toBe(7_000);
	});

	it("a seek from the end then a pause (handed back paused): paused at the target", async () => {
		const player = await playing();
		lib().end();
		await player.seek(7_000);
		await player.pause();
		expect(errors).toEqual([]);
		expect(player.current.status).toBe("paused");
		expect(lib().status).toBe(fake.PAUSED);
		expect(lib().clock).toBe(7_000);
	});

	it("a second play while the first one's pre-play seek runs: libmedia plays after the seek (the second call finds it played)", async () => {
		const { player } = makePlayer();
		await until(() => player.current.status === "ready");
		player.resumeAt(10_000);
		const first = player.play();
		await until(() => fake.calls.includes("seek@4"));
		await Promise.all([first, player.play()]);
		expect(errors).toEqual([]);
		expect(fake.calls).toEqual(["seek@4", "play@4", "play@6"]);
		expect(player.current.status).toBe("playing");
	});

	it("a pause, then a seek and a play while the first play is still getting its frames out", async () => {
		const { player } = makePlayer();
		await until(() => player.current.status === "ready");
		lib().playMs = 80;
		const first = player.play();
		await until(() => fake.calls.includes("play@4"));
		// The cast starts (pauseLocal) and fails at once (resumeLocal, playing).
		await player.pause();
		await Promise.all([first, handBack(player, 3_000, true)]);
		expect(errors).toEqual([]);
		expect(fake.calls.filter((c) => c.startsWith("play"))).not.toContain("play@5");
		expect(fake.calls.filter((c) => c.startsWith("play"))).not.toContain("play@9");
		expect(player.current.status).toBe("playing");
		expect(lib().clock).toBe(3_000);
	});

	it("handed back paused after a pause: stays paused at the target", async () => {
		const player = await playing();
		await player.pause();
		await handBack(player, 4_000, false);
		expect(errors).toEqual([]);
		expect(player.current.status).toBe("paused");
		expect(lib().clock).toBe(4_000);
	});
});
