import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => {
	const LOADED = 4;
	const PLAYING = 5;
	const PLAYED = 6;
	const ENDED = 7;
	const PAUSED = 8;
	const SEEKING = 9;
	const CHANGING = 10;
	const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const calls: string[] = [];
	const subtitleCalls: string[] = [];
	const players: FakeAVPlayer[] = [];
	const timeBase = { num: 1, den: 90_000 };
	/** When the next file's first frame plays on its own clock, in 90 kHz ticks. */
	const file = { startTime: BigInt(0), audio: [86018], subtitles: [] as { codecId: number; disposition?: number }[] };

	class CustomIOLoader {}

	class FakeAVPlayer {
		static audioContext: unknown = { state: "running", resume: async () => {} };
		static IOLoader = { CustomIOLoader };
		status = 0;
		lastStatus = 0;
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
			if (this.status !== LOADED && this.status !== PAUSED) throw new Error("[AVPlayer.ts][line 2637] [fatal]: player status is not loaded, please call load method first");
			if (this.status === PAUSED) {
				await wait(1);
				this.status = PLAYED;
				return;
			}
			this.status = PLAYING;
			this.subtitle = this.findBestStream(this.getStreams(), 3)?.id ?? -1;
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
			if (this.status === SEEKING) return;
			this.lastStatus = this.status;
			this.status = SEEKING;
			await wait(this.seekMs);
			this.clock = Number(at);
			this.status = this.lastStatus === ENDED ? PLAYED : this.lastStatus;
		}
		end(): void {
			this.status = ENDED;
			this.clock = 40_000;
			this.fire("ended");
		}
		isCodecIdSupported(id: number): boolean {
			return id === 173 || id === 86018;
		}
		isSuspended = () => false;
		async resume(): Promise<void> {}
		isMSE = () => false;
		resize(): void {}
		setVolume(): void {}
		setPlaybackRate(): void {}
		getPlaybackRate = () => 1;
		setSubtitleEnable(on: boolean): void {
			subtitleCalls.push(on ? "on" : "off");
		}
		subtitle = -1;
		getSelectedSubtitleStreamId = () => this.subtitle;
		async selectSubtitle(id: number): Promise<void> {
			await this.change(() => {
				subtitleCalls.push(`${id}@${this.lastStatus}`);
				this.subtitle = id;
			});
		}
		findBestStream(streams: { id: number; codecpar: { codecType: number } }[], type: number): { id: number } | undefined {
			return streams.find((s) => s.codecpar.codecType === type);
		}
		getSelectedVideoStreamId = () => 0;
		getSelectedAudioStreamId = () => (this.status === PLAYED && !this.isCodecIdSupported(file.audio[0]) ? -1 : this.audio);
		async selectAudio(id: number): Promise<void> {
			await this.change(() => void (this.audio = id));
		}
		audio = 1;
		/** While one change runs, libmedia ignores another, and refuses to play. */
		private async change(run: () => void): Promise<void> {
			if (this.status === CHANGING) return;
			this.lastStatus = this.status;
			this.status = CHANGING;
			await wait(20);
			run();
			this.status = this.lastStatus;
		}
		getDuration = () => BigInt(40_000);
		getStreams = () => [
			{ id: 0, startTime: file.startTime, timeBase, codecpar: { codecType: 0, codecId: 173, height: 720 } },
			...file.audio.map((codecId, i) => ({
				id: 1 + i,
				startTime: file.startTime + BigInt(900),
				timeBase,
				codecpar: { codecType: 1, codecId, chLayout: { nbChannels: 2 } },
			})),
			...file.subtitles.map(({ codecId, disposition = 0 }, i) => ({ id: 10 + i, disposition, codecpar: { codecType: 3, codecId } })),
		];
		getStats = () => ({ videoStutter: 0, audioStutter: 0 });
		async destroy(): Promise<void> {
			this.status = 0;
		}
	}
	return { FakeAVPlayer, calls, subtitleCalls, players, file, PLAYED, PAUSED, CHANGING };
});

vi.mock("@libmedia/avplayer", () => ({ default: fake.FakeAVPlayer }));

const { VideoPlayer } = await import("./player");
type Player = InstanceType<typeof VideoPlayer>;
type State = Player["current"];

const SIZE = 1 << 20;
const source = {
	size: async () => SIZE,
	read: async (offset: number, into: Uint8Array) => Math.max(0, Math.min(into.length, SIZE - offset)),
};

const open: Player[] = [];
let errors: string[] = [];

function makePlayer(name = "clip.mkv"): { player: Player; states: State[] } {
	const states: State[] = [];
	const player = new VideoPlayer({
		container: { offsetWidth: 640, offsetHeight: 360 } as HTMLDivElement,
		source,
		name,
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

async function playing(): Promise<Player> {
	const { player } = makePlayer();
	await until(() => player.current.status === "ready");
	await player.play();
	expect(player.current.status).toBe("playing");
	expect(lib().status).toBe(fake.PLAYED);
	return player;
}

async function handBack(player: Player, at: number, play: boolean): Promise<void> {
	const seek = player.seek(at);
	const played = play ? player.play() : Promise.resolve();
	await Promise.all([seek, played]);
}

beforeEach(() => {
	errors = [];
	fake.calls.length = 0;
	fake.subtitleCalls.length = 0;
	fake.file.startTime = BigInt(0);
	fake.file.audio = [86018];
	fake.file.subtitles = [];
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
		await player.pause();
		await Promise.all([first, handBack(player, 3_000, true)]);
		expect(errors).toEqual([]);
		expect(fake.calls.filter((c) => c.startsWith("play"))).not.toContain("play@5");
		expect(fake.calls.filter((c) => c.startsWith("play"))).not.toContain("play@9");
		expect(player.current.status).toBe("playing");
		expect(lib().clock).toBe(3_000);
	});

	it("a second press during the pause of the first plays again", async () => {
		const player = await playing();
		const press = () => (player.current.status === "playing" ? player.pause() : player.play());
		await Promise.all([press(), press()]);
		expect([lib().status, player.current.status, errors]).toEqual([fake.PLAYED, "playing", []]);
		await press();
		expect([lib().status, player.current.status, errors]).toEqual([fake.PAUSED, "paused", []]);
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

describe("VideoPlayer: a file whose clock doesn't start at 0", () => {
	const HOURS_2 = 7_200_000;

	it("shows, seeks and resumes from the first frame of an MPEG recording", async () => {
		fake.file.startTime = BigInt(HOURS_2 * 90);
		const { player } = makePlayer("recording.TS");
		await until(() => player.current.status === "ready");
		player.resumeAt(8_000);
		await player.play();
		expect(lib().clock).toBe(HOURS_2 + 8_000);
		await until(() => player.current.currentMs === 8_000);
		await player.seek(20_000);
		expect(lib().clock).toBe(HOURS_2 + 20_000);
		lib().clock = HOURS_2 + 21_500;
		await until(() => player.current.currentMs === 21_500);
		expect(player.current.status).toBe("playing");
		expect(errors).toEqual([]);
	});

	it("leaves other containers' clocks as they are", async () => {
		fake.file.startTime = BigInt(3_000 * 90);
		const player = await playing();
		await player.seek(20_000);
		expect(lib().clock).toBe(20_000);
	});
});

describe("VideoPlayer: codecs libmedia's own list leaves out", () => {
	it("plays those it ships a decoder for, and still asks libmedia about the rest", async () => {
		const { player } = makePlayer();
		await until(() => player.current.status === "ready");
		expect([24, 70, 173, 86060, 86035].map((id) => lib().isCodecIdSupported(id))).toEqual([true, true, true, true, false]);
	});

	it("starts with a sound track it can decode, and says which one it can't when none is", async () => {
		const [QDM2, TRUEHD] = [86035, 86060];
		const first = async (...audio: number[]) => {
			fake.file.audio = audio;
			const { player } = makePlayer();
			await until(() => player.current.status === "ready" || player.current.status === "error");
			return player.current;
		};
		expect(await first(QDM2, TRUEHD)).toMatchObject({ status: "ready", audioId: 2, undecodable: [] });
		expect(await first(TRUEHD, QDM2)).toMatchObject({ status: "ready", audioId: 1, undecodable: [] });
		expect(await first(QDM2)).toMatchObject({ status: "ready", audioId: 1, undecodable: [{ kind: "audio" }] });
	});

	it("keeps saying so once playing, when libmedia has let go of the track", async () => {
		fake.file.audio = [86035];
		const player = await playing();
		await until(() => lib().getSelectedAudioStreamId() === -1);
		lib().fire("firstVideoRendered");
		await new Promise((r) => setTimeout(r, 20));
		expect(player.current).toMatchObject({ audioId: 1, undecodable: [{ kind: "audio", codec: "QDM2" }] });
	});
});

describe("VideoPlayer: subtitle tracks", () => {
	const [SRT, PGS] = [94225, 94214];
	const DEFAULT = 1;
	const started = async (...subtitles: { codecId: number; disposition?: number }[]) => {
		fake.file.subtitles = subtitles;
		const player = await playing();
		lib().fire("firstVideoRendered");
		await new Promise((r) => setTimeout(r, 20));
		return player;
	};
	const seeks = () => fake.calls.filter((c) => c.startsWith("seek")).length;

	it("starts libmedia with the track that shows, so there is nothing to change", async () => {
		const player = await started({ codecId: SRT }, { codecId: PGS, disposition: DEFAULT });
		expect(player.current.subtitle).toBe("s11");
		expect(lib().subtitle).toBe(11);
		expect([fake.subtitleCalls, seeks()]).toEqual([[], 0]);
	});

	it("turns off what libmedia starts by itself when none is to show", async () => {
		const player = await started({ codecId: SRT });
		expect(player.current.subtitle).toBeNull();
		expect(fake.subtitleCalls.at(-1)).toBe("off");
	});

	it("reads on from the same moment after a change of track, once any seek is over", async () => {
		const player = await started({ codecId: SRT, disposition: DEFAULT }, { codecId: PGS });
		lib().clock = 9_000;
		player.selectSubtitle("s11");
		await until(() => seeks() === 1 && lib().status === fake.PLAYED);
		expect(fake.subtitleCalls).toEqual(["11@6"]);
		expect(lib().clock).toBe(9_000);

		fake.calls.length = 0;
		const seek = player.seek(20_000);
		player.selectSubtitle("s10");
		await seek;
		await until(() => seeks() === 2 && lib().status === fake.PLAYED);
		expect(lib().clock).toBe(20_000);
		expect(errors).toEqual([]);
	});

	it("plays at once after a change of track while paused", async () => {
		const player = await started({ codecId: SRT, disposition: DEFAULT }, { codecId: PGS });
		await player.pause();
		player.selectSubtitle("s11");
		await until(() => lib().status === fake.CHANGING);
		await player.play();
		expect(errors).toEqual([]);
		expect(player.current.status).toBe("playing");
		await until(() => seeks() === 1 && lib().status === fake.PLAYED);
		expect(lib().subtitle).toBe(11);
	});

	it("pauses and seeks during a change of track", async () => {
		const player = await started({ codecId: SRT, disposition: DEFAULT }, { codecId: PGS });
		player.selectSubtitle("s11");
		await until(() => lib().status === fake.CHANGING);
		await Promise.all([player.pause(), player.seek(15_000)]);
		await new Promise((r) => setTimeout(r, 100));
		expect([lib().status, player.current.status, lib().clock]).toEqual([fake.PAUSED, "paused", 15_000]);
		await player.play();
		expect([lib().status, errors]).toEqual([fake.PLAYED, []]);
	});

	it("changes the sound and the subtitles together", async () => {
		fake.file.audio = [86018, 86060];
		const player = await started({ codecId: SRT, disposition: DEFAULT }, { codecId: PGS });
		player.selectSubtitle("s11");
		await player.selectAudio(2);
		await until(() => seeks() === 1 && lib().status === fake.PLAYED);
		expect([lib().subtitle, lib().getSelectedAudioStreamId()]).toEqual([11, 2]);
	});

	it("doesn't play an ended film again for a change of track", async () => {
		const player = await started({ codecId: SRT, disposition: DEFAULT }, { codecId: PGS });
		lib().end();
		player.selectSubtitle("s11");
		await until(() => fake.subtitleCalls.length > 0);
		await new Promise((r) => setTimeout(r, 50));
		expect([fake.subtitleCalls, seeks()]).toEqual([["11@7"], 0]);
		expect(player.current.status).toBe("ended");
	});
});
