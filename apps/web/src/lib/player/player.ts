import type AVPlayerType from "@libmedia/avplayer";
import { averageBitrate, byteAt, waitForBuffer, type BufferView, type HoldResult } from "./buffering";
import { codecName, extensionOf, imageSubtitleDecoderUrl, shippedWasmUrl, wasmBaseUrl, wasmFile, type WasmKind } from "./codecs";
import { ReadCursor } from "./cursor";
import { ImageSubtitles, isImageSubtitle } from "./image-subtitles";
import { normalizeRate } from "./speed";
import type { Undecodable } from "./errors";
import { normalizeSubtitle, shiftSubtitle, webGpuFlickers } from "./quirks";
import type { ByteSource, SubtitleSource } from "./source";
import {
	MEDIA_AUDIO,
	MEDIA_SUBTITLE,
	MEDIA_VIDEO,
	audioTracks,
	initialSubtitle,
	shownAspect,
	startOf,
	streamInfo,
	subtitleTracks,
	undecodable,
	type AudioTrack,
	type StreamInfo,
	type SubtitleTrack,
} from "./tracks";

export type PlayerStatus = "loading" | "ready" | "playing" | "paused" | "ended" | "error";

export interface PlayerState {
	status: PlayerStatus;
	currentMs: number;
	durationMs: number;
	waiting: boolean;
	needsGesture: boolean;
	volume: number;
	muted: boolean;
	mode: "native" | "decode" | null;
	videoCodec: string | null;
	audioCodec: string | null;
	height: number | null;
	audioTracks: AudioTrack[];
	audioId: number;
	subtitleTracks: SubtitleTrack[];
	subtitle: string | null;
	subtitleLoading: string | null;
	subtitleError: string | null;
	subtitlesBlocked: boolean;
	rate: number;
	/** The playing video or audio, when the site has no decoder for it. */
	undecodable: Undecodable[];
	error: string | null;
}

export type PlayerEvent =
	| {
			type: "loaded";
			ms: number;
			durationMs: number;
			mode: "native" | "decode" | null;
			videoCodec: string | null;
			audioCodec: string | null;
			height: number | null;
	  }
	| ({ type: "buffered" } & HoldResult)
	| { type: "started"; ms: number; mode: "native" | "decode" }
	| { type: "waited"; ms: number }
	| { type: "seeked"; ms: number }
	| { type: "error"; stage: "load" | "play"; message: string }
	| { type: "tracks"; audio: number; subtitles: number; imageSubtitles: number; external: number }
	| { type: "trackChanged"; kind: "audio" | "subtitle"; external: boolean }
	| { type: "subtitleLoad"; ms: number; ok: boolean; message?: string }
	| { type: "stats"; playedMs: number; videoStutters: number; audioStutters: number };

export interface MediaPlayer {
	readonly current: PlayerState;
	resumeAt(ms: number): void;
	play(): Promise<void>;
	pause(): Promise<void>;
	resumeSound(): Promise<void>;
	seek(ms: number): Promise<void>;
	setVolume(volume: number): void;
	setMuted(muted: boolean): void;
	setRate(rate: number): void;
	selectAudio(id: number): Promise<void>;
	selectSubtitle(key: string | null): void;
	toggleSubtitles(): void;
	destroy(): Promise<void>;
}

export interface PlayerOptions {
	container: HTMLDivElement;
	source: ByteSource;
	name: string;
	subtitles?: SubtitleSource[];
	onChange: (state: PlayerState) => void;
	onEvent?: (event: PlayerEvent) => void;
}

const IO_END = -1048576;
const IO_ABORT = -1048572;
const TICK_MS = 250;
const END_STALL_MS = 2_000;
const STALL_MS = 750;
const RESUME_SLACK_MS = 5_000;

/** Containers whose clock is the recording's: libmedia gives their duration from the start, but not their time. */
const MPEG_STREAMS = new Set(["ts", "mts", "m2ts", "mpg", "mpeg", "vob"]);

/** Extensions libmedia doesn't know, and the ones it opens the same files by. */
const SAME_FORMAT: Record<string, string> = { vob: "mpg", divx: "avi" };

let unlockedAudio: AudioContext | null = null;
function unlockAudio(lib: typeof AVPlayerType | null): void {
	try {
		const context = lib?.audioContext ?? (unlockedAudio ??= new AudioContext());
		if (lib && !lib.audioContext) lib.audioContext = context;
		if (context.state !== "running") void context.resume();
	} catch {
	}
}

export class VideoPlayer implements MediaPlayer {
	private player: AVPlayerType | null = null;
	private lib: typeof AVPlayerType | null = null;
	private readonly cursor: ReadCursor;
	private state: PlayerState = {
		status: "loading",
		currentMs: 0,
		durationMs: 0,
		waiting: false,
		needsGesture: false,
		volume: 1,
		muted: false,
		mode: null,
		videoCodec: null,
		audioCodec: null,
		height: null,
		audioTracks: [],
		audioId: -1,
		subtitleTracks: [],
		subtitle: null,
		subtitleLoading: null,
		subtitleError: null,
		subtitlesBlocked: globalThis.crossOriginIsolated !== true,
		rate: 1,
		undecodable: [],
		error: null,
	};
	private readonly loaded: Promise<boolean>;
	private destroyed = false;
	private timer: ReturnType<typeof setInterval> | undefined;
	private playPressedAt: number | null = null;
	private started = false;
	private playingSince: number | null = null;
	private playedMs = 0;
	private movedAt = Number.NEGATIVE_INFINITY;
	private lastSample: number | null = null;
	private wantPlay = false;
	private playCalls = 0;
	private launched = false;
	private launching: Promise<void> | null = null;
	private readWaiting = false;
	private holdingStart = false;
	private stallSince: number | null = null;
	private hinted: { byte: number; abort: AbortController } | null = null;
	private readonly resizer: ResizeObserver;
	private streams: StreamInfo[] = [];
	private video: StreamInfo | null = null;
	private chosenAudio: number | undefined;
	private chosenSubtitle: string | null | undefined;
	private defaultSubtitle: string | null = null;
	private lastSubtitle: string | null = null;
	private readonly externalLoads = new Map<string, Promise<number>>();
	private readonly externalAbort = new AbortController();
	private subtitleQueue: Promise<void> = Promise.resolve();
	private subtitlesShown = true;
	private resumeMs = 0;
	private size = 0;
	/** What the file's clock reads at its first frame: MPEG recordings rarely start at 0. */
	private startMs = 0;
	private startHeld = false;
	private starting: Promise<boolean> | null = null;
	private readonly holds = new AbortController();
	private seekTarget: number | null = null;
	private seeking: Promise<void> | null = null;
	private changing: Promise<void> | null = null;
	private pausing: Promise<void> | null = null;
	private releaseHold: (() => void) | null = null;
	private rate = 1;
	private readonly onHidden = () => {
		if (document.visibilityState === "hidden") this.reportStats();
	};

	constructor(private readonly opts: PlayerOptions) {
		this.cursor = new ReadCursor(
			opts.source,
			(waiting) => {
				this.readWaiting = waiting;
				this.refreshWaiting();
			},
			undefined,
			undefined,
			(offset, signal) => this.holdResume(offset, signal),
		);
		this.resizer = new ResizeObserver(() => {
			const { offsetWidth: w, offsetHeight: h } = opts.container;
			if (w > 0 && h > 0) this.player?.resize(w, h);
		});
		this.resizer.observe(opts.container);
		document.addEventListener("visibilitychange", this.onHidden);
		opts.onChange(this.state);
		this.loaded = this.load();
	}

	get current(): PlayerState {
		return this.state;
	}

	resumeAt(ms: number): void {
		if (this.playPressedAt !== null || !Number.isFinite(ms) || ms <= 0) return;
		this.resumeMs = ms;
		this.set({ currentMs: ms });
	}

	async play(): Promise<void> {
		this.playPressedAt ??= performance.now();
		this.wantPlay = true;
		const call = ++this.playCalls;
		unlockAudio(this.lib);
		if (!(await this.loaded) || this.destroyed) return;
		if (!this.startHeld && !(await this.holdStart())) return;
		if (this.destroyed || !this.wantPlay || call !== this.playCalls) return;
		while (this.launched && (this.launching || this.seeking || this.changing || this.pausing)) {
			await (this.launching ?? this.seeking ?? this.changing ?? this.pausing);
			if (this.destroyed || !this.wantPlay || call !== this.playCalls) return;
		}
		const player = this.player!;
		let resume = 0;
		let launched: (() => void) | null = null;
		try {
			if (!this.launched) {
				this.launched = true;
				this.launching = new Promise((resolve) => (launched = resolve));
				const target = this.resumeMs;
				this.resumeMs = 0;
				if (target > 0) {
					this.seekTarget = target;
					try {
						resume = await this.runSeeks(player);
					} finally {
						this.seekTarget = null;
					}
				}
			}
			if (player.isSuspended()) await player.resume();
			this.lastSample = null;
			await player.play();
			if (this.destroyed) return;
			this.keepSubtitlesOff();
			this.set({ status: "playing", needsGesture: player.isSuspended() });
			if (!player.isMSE()) this.markStarted();
			if (!this.wantPlay) {
				await this.pause();
				return;
			}
		} catch (e) {
			this.fail("play", e);
			return;
		} finally {
			if (launched) {
				this.launching = null;
				(launched as () => void)();
			}
		}
		if (resume > 0 && this.seekTarget === null && this.clock(player) < resume - RESUME_SLACK_MS) await this.seek(resume);
	}

	async pause(): Promise<void> {
		this.wantPlay = false;
		if (this.state.status !== "playing" || !this.player) return;
		// Said at once: another press before libmedia has paused is a play.
		this.set({ status: "paused" });
		await this.changing;
		if (this.wantPlay || this.destroyed) return;
		let settled: () => void = () => {};
		this.pausing = new Promise((resolve) => (settled = resolve));
		try {
			await this.player.pause();
		} finally {
			this.pausing = null;
			settled();
		}
		this.reportStats();
	}

	async toggle(): Promise<void> {
		if (this.state.status === "playing") await this.pause();
		else await this.play();
	}

	async resumeSound(): Promise<void> {
		unlockAudio(this.lib);
		await this.player?.resume();
		this.set({ needsGesture: this.player?.isSuspended() ?? false });
	}

	async seek(ms: number, asked = true): Promise<void> {
		const player = this.player;
		if (!player || this.state.status === "loading" || this.state.status === "error") return;
		const target = Math.max(0, Math.min(ms, this.state.durationMs || ms));
		if (!this.launched) {
			this.resumeMs = target;
			this.set({ currentMs: target });
			return;
		}
		this.resumeMs = 0;
		this.set({ currentMs: target });
		this.movedAt = Number.NEGATIVE_INFINITY;
		this.lastSample = null;
		this.releaseHold?.();
		if (this.seekTarget !== null) {
			this.seekTarget = target;
			return;
		}
		this.seekTarget = target;
		const startedAt = performance.now();
		let settled: () => void = () => {};
		this.seeking = new Promise((resolve) => (settled = resolve));
		try {
			if (this.launching) await this.launching;
			const ended = this.state.status === "ended";
			await this.runSeeks(player);
			if (ended && !this.destroyed) {
				this.wantPlay = true;
				this.set({ status: "playing" });
			}
			this.keepSubtitlesOff();
			if (asked) this.emit({ type: "seeked", ms: performance.now() - startedAt });
		} catch (e) {
			this.fail("play", e);
		} finally {
			this.seekTarget = null;
			this.seeking = null;
			settled();
		}
	}

	private async runSeeks(player: AVPlayerType): Promise<number> {
		let done = 0;
		let last: number | null = null;
		while (this.seekTarget !== null && this.seekTarget !== last && !this.destroyed) {
			await this.changing;
			last = done = this.seekTarget;
			await player.seek(BigInt(Math.round(done + this.startMs)));
		}
		return done;
	}

	private clock(player: AVPlayerType): number {
		return Math.max(0, Number(player.currentTime) - this.startMs);
	}

	setVolume(volume: number): void {
		const v = Math.max(0, Math.min(1, volume));
		this.player?.setVolume(this.state.muted ? 0 : v);
		this.set({ volume: v });
	}

	setMuted(muted: boolean): void {
		this.player?.setVolume(muted ? 0 : this.state.volume);
		this.set({ muted });
	}

	setRate(rate: number): void {
		this.rate = normalizeRate(rate);
		const player = this.player;
		if (!player) return this.set({ rate: this.rate });
		player.setPlaybackRate(this.rate);
		this.set({ rate: player.getPlaybackRate() });
	}

	async selectAudio(id: number): Promise<void> {
		if (id === this.state.audioId) return;
		this.chosenAudio = id;
		this.set(this.audioState(id));
		this.emit({ type: "trackChanged", kind: "audio", external: false });
		await this.applyAudio();
	}

	selectSubtitle(key: string | null): void {
		this.chosenSubtitle = key;
		this.set({ subtitle: key, subtitleError: null });
		if (key !== null) {
			this.emit({ type: "trackChanged", kind: "subtitle", external: key.startsWith("x") });
			if (key.startsWith("x")) void this.externalStream(key).catch(() => {});
		}
		this.syncSubtitles();
	}

	toggleSubtitles(): void {
		if (this.state.subtitle !== null) return this.selectSubtitle(null);
		const tracks = this.state.subtitleTracks.filter((t) => t.supported);
		const key = this.lastSubtitle ?? this.defaultSubtitle ?? tracks.find((t) => !t.external)?.key ?? tracks[0]?.key;
		if (key) this.selectSubtitle(key);
	}

	async destroy(): Promise<void> {
		if (this.destroyed) return;
		this.reportStats();
		this.destroyed = true;
		this.holds.abort();
		this.hinted?.abort.abort();
		this.externalAbort.abort();
		clearInterval(this.timer);
		this.resizer.disconnect();
		document.removeEventListener("visibilitychange", this.onHidden);
		this.cursor.stop();
		const player = this.player;
		this.player = null;
		await player?.destroy().catch(() => {});
	}

	private reportStats(): void {
		const player = this.player;
		if (!player || this.destroyed || this.playPressedAt === null) return;
		const playing = this.playingSince !== null ? performance.now() - this.playingSince : 0;
		let video = 0;
		let audio = 0;
		try {
			const stats = player.getStats();
			video = Number(stats.videoStutter ?? 0);
			audio = Number(stats.audioStutter ?? 0);
		} catch {
		}
		this.emit({ type: "stats", playedMs: this.playedMs + playing, videoStutters: video, audioStutters: audio });
	}

	private async load(): Promise<boolean> {
		const startedAt = performance.now();
		try {
			const { default: AVPlayer } = await import("@libmedia/avplayer");
			if (this.destroyed) return false;
			this.lib = AVPlayer;
			if (unlockedAudio && !AVPlayer.audioContext) AVPlayer.audioContext = unlockedAudio;
			const player = new AVPlayer({
				container: this.opts.container,
				wasmBaseUrl: wasmBaseUrl(),
				getWasm: ((kind: WasmKind, codecId?: number) => shippedWasmUrl(kind, codecId)) as unknown as ConstructorParameters<typeof AVPlayerType>[0]["getWasm"],
				enableHardware: true,
				enableWebCodecs: true,
				enableWebGPU: !webGpuFlickers(navigator.userAgent),
				enableWorker: true,
			});
			this.player = player;
			this.showImageSubtitles(player);
			if (this.state.muted || this.state.volume !== 1) player.setVolume(this.state.muted ? 0 : this.state.volume);
			unclampRate(player, () => this.rate);
			allowShippedDecoders(player);
			this.startWithSubtitle(player);
			if (this.rate !== 1) this.setRate(this.rate);
			this.listen(player);
			const named = extensionOf(this.opts.name);
			const ext = Object.hasOwn(SAME_FORMAT, named) ? SAME_FORMAT[named] : named;
			await player.load(sourceLoader(AVPlayer.IOLoader.CustomIOLoader, this.cursor, ext), { ext });
			if (this.destroyed) return false;
			this.size = await this.cursor.size();
			this.describe(player);
			this.set({ status: this.state.status === "loading" ? "ready" : this.state.status });
			this.emit({
				type: "loaded",
				ms: performance.now() - startedAt,
				durationMs: this.state.durationMs,
				mode: this.state.mode,
				videoCodec: this.state.videoCodec,
				audioCodec: this.state.audioCodec,
				height: this.state.height,
			});
			this.timer = setInterval(() => this.tick(), TICK_MS);
			return true;
		} catch (e) {
			if (!this.destroyed) this.fail("load", e);
			return false;
		}
	}

	private bufferView(): BufferView {
		const source = this.opts.source;
		const size = this.size;
		return {
			size,
			bitrate: averageBitrate(size, this.state.durationMs),
			available: (offset, limit) => (source.available ? source.available(offset, limit) : Math.max(0, size - offset)),
		};
	}

	private holdStart(): Promise<boolean> {
		this.starting ??= (async () => {
			const at = () => {
				const byte = byteAt(this.resumeMs || this.state.currentMs, this.state.durationMs, this.size);
				this.hint(byte);
				return byte;
			};
			this.holdingStart = true;
			this.refreshWaiting();
			try {
				const held = await waitForBuffer("start", () => this.bufferView(), at, this.holds.signal);
				this.startHeld = true;
				this.emit({ type: "buffered", ...held });
				return true;
			} catch {
				return false;
			} finally {
				this.starting = null;
				this.holdingStart = false;
				this.hinted?.abort.abort();
				this.hinted = null;
				this.refreshWaiting();
			}
		})();
		return this.starting;
	}

	private hint(byte: number): void {
		const source = this.opts.source;
		if (!source.available || this.hinted?.byte === byte || this.destroyed) return;
		this.hinted?.abort.abort();
		const abort = new AbortController();
		this.hinted = { byte, abort };
		void source.read(byte, new Uint8Array(1), AbortSignal.any([abort.signal, this.holds.signal])).catch(() => {});
	}

	private stalled(): boolean {
		return this.state.status !== "playing" || this.seekTarget !== null || performance.now() - this.movedAt >= STALL_MS;
	}

	private refreshWaiting(): void {
		if (this.destroyed) return;
		const stalled = this.readWaiting && this.launched && this.stalled();
		if (stalled && this.stallSince === null) this.stallSince = performance.now();
		else if (!stalled && this.stallSince !== null) {
			const ms = performance.now() - this.stallSince;
			this.stallSince = null;
			if (this.state.status === "playing" && this.started) this.emit({ type: "waited", ms });
		}
		const waiting = this.holdingStart || (this.readWaiting && (!this.launched || stalled));
		if (waiting !== this.state.waiting) this.set({ waiting });
	}

	private async holdResume(offset: number, signal: AbortSignal): Promise<void> {
		if (!this.started || this.destroyed || signal.aborted || !this.stalled()) return;
		const release = new AbortController();
		const stop = () => release.abort();
		signal.addEventListener("abort", stop, { once: true });
		this.releaseHold = stop;
		try {
			const held = await waitForBuffer("resume", () => this.bufferView(), () => offset, release.signal);
			this.emit({ type: "buffered", ...held });
		} catch {
		} finally {
			signal.removeEventListener("abort", stop);
			if (this.releaseHold === stop) this.releaseHold = null;
		}
	}

	private markStarted(): void {
		const player = this.player;
		if (this.started || this.playPressedAt === null || !player) return;
		this.started = true;
		const mode = player.isMSE() ? "native" : "decode";
		this.set({ mode });
		this.emit({ type: "started", ms: performance.now() - this.playPressedAt, mode });
		void this.applyAudio();
		this.syncSubtitles();
	}

	private async applyAudio(): Promise<void> {
		const player = this.player;
		if (!player || !this.started || this.destroyed) return;
		try {
			if (this.chosenAudio !== undefined && player.getSelectedAudioStreamId() !== this.chosenAudio) {
				await this.change(() => player.selectAudio(this.chosenAudio!), false);
			}
		} catch {
		}
		// libmedia lets go of a track it can't decode: it stays the one the notice is about.
		const audioId = player.getSelectedAudioStreamId();
		if (audioId >= 0) this.set(this.audioState(audioId));
	}

	private audioState(id: number): Pick<PlayerState, "audioId" | "audioCodec" | "undecodable"> {
		const audio = this.streams.find((s) => s.id === id && s.type === MEDIA_AUDIO) ?? null;
		return {
			audioId: id,
			audioCodec: this.state.audioTracks.find((t) => t.id === id)?.codec ?? this.state.audioCodec,
			undecodable: undecodable(this.video, audio),
		};
	}

	private keepSubtitlesOff(): void {
		if (!this.started || this.state.subtitle !== null || !this.player) return;
		this.player.setSubtitleEnable(false);
		this.subtitlesShown = false;
	}

	private syncSubtitles(): void {
		this.subtitleQueue = this.subtitleQueue.then(() => this.applySubtitle()).catch(() => {});
	}

	private async applySubtitle(): Promise<void> {
		const player = this.player;
		if (!player || !this.started || this.destroyed) return;
		const key = this.chosenSubtitle !== undefined ? this.chosenSubtitle : this.defaultSubtitle;
		if (key === null) {
			player.setSubtitleEnable(false);
			this.subtitlesShown = false;
			this.set({ subtitle: null });
			return;
		}
		let id: number;
		try {
			id = key.startsWith("x") ? await this.externalStream(key) : Number(key.slice(1));
		} catch (e) {
			if (this.destroyed || this.chosenSubtitle !== key) return;
			this.chosenSubtitle = this.lastSubtitle;
			this.set({ subtitleError: `Couldn't load these subtitles: ${describe(e)}`, subtitle: this.lastSubtitle });
			return this.applySubtitle();
		}
		if (this.destroyed) return;
		const wanted = this.chosenSubtitle !== undefined ? this.chosenSubtitle : this.defaultSubtitle;
		if (wanted !== key) return this.applySubtitle();
		if (player.getSelectedSubtitleStreamId() !== id) {
			await this.change(() => player.selectSubtitle(id), !key.startsWith("x"));
			this.subtitlesShown = true;
		}
		if (!this.subtitlesShown) {
			player.setSubtitleEnable(true);
			this.subtitlesShown = true;
		}
		this.lastSubtitle = key;
		this.set({ subtitle: key });
	}

	/**
	 * libmedia does one thing at a time: a change of track waits for the play, seek or change under way, and they for it.
	 * It goes on with what it had read of the track it leaves: `reread` starts again from here, with the new one's.
	 */
	private async change(select: () => Promise<void>, reread: boolean): Promise<void> {
		for (let busy; (busy = this.launching ?? this.seeking ?? this.changing ?? this.pausing); ) await busy;
		const player = this.player;
		if (!player || this.destroyed) return;
		let settled: () => void = () => {};
		this.changing = new Promise((resolve) => (settled = resolve));
		try {
			await select();
			const { status } = this.state;
			// A seek asked for meanwhile reads again by itself, from where it goes.
			if (reread && this.seekTarget === null && !this.destroyed && (status === "playing" || status === "paused")) void this.seek(this.clock(player), false);
		} finally {
			this.changing = null;
			settled();
		}
		await this.seeking;
	}

	private externalStream(key: string): Promise<number> {
		let stream = this.externalLoads.get(key);
		if (!stream) {
			stream = this.loadExternal(key);
			this.externalLoads.set(key, stream);
			stream.catch(() => this.externalLoads.delete(key));
		}
		return stream;
	}

	private async loadExternal(key: string): Promise<number> {
		const source = this.opts.subtitles?.[Number(key.slice(1))];
		if (!source) throw new Error("Unknown subtitles");
		const startedAt = performance.now();
		this.set({ subtitleLoading: key });
		try {
			const bytes = await source.load(this.externalAbort.signal);
			if (!(await this.loaded) || !this.player || this.destroyed) throw new Error("Player closed");
			const player = this.player;
			const before = new Set(player.getStreams().map((s) => Number(s.id)));
			const firstRenderer = this.started && player.getSelectedSubtitleStreamId() < 0;
			const text = shiftSubtitle(normalizeSubtitle(bytes), this.startMs) as Uint8Array<ArrayBuffer>;
			const file = new File([text], `subtitles.${extensionOf(source.name)}`);
			await player.loadExternalSubtitle({ source: file, lang: source.language ?? undefined, title: source.label });
			const added = player.getStreams().map(streamInfo).find((s) => s.type === MEDIA_SUBTITLE && !before.has(s.id));
			if (!added) throw new Error("the file couldn't be read");
			if (firstRenderer) this.subtitlesShown = true;
			this.emit({ type: "subtitleLoad", ms: performance.now() - startedAt, ok: true });
			return added.id;
		} catch (e) {
			if (!this.destroyed) this.emit({ type: "subtitleLoad", ms: performance.now() - startedAt, ok: false, message: describe(e) });
			throw e;
		} finally {
			if (this.state.subtitleLoading === key) this.set({ subtitleLoading: null });
		}
	}

	private listen(player: AVPlayerType): void {
		player.on("firstVideoRendered", () => this.markStarted());
		player.on("firstAudioRendered", () => {
			if (player.getSelectedVideoStreamId() < 0) this.markStarted();
		});
		player.on("time", () => {
			if (this.state.status === "playing" && player.isMSE()) this.markStarted();
		});
		player.on("ended", () => {
			this.set({ status: "ended", currentMs: this.state.durationMs });
			this.reportStats();
		});
		player.on("resume", () => this.set({ needsGesture: true }));
		player.on("audioContextRunning", () => this.set({ needsGesture: false }));
		player.on("error", (e: unknown) => this.fail("play", e));
	}

	/** libmedia starts with a subtitle track of its choice: ours, or the first lines are of the wrong one. */
	private startWithSubtitle(player: AVPlayerType): void {
		type Stream = { id: number };
		const choice = player as unknown as { findBestStream?: (streams: Stream[], type: number, ...rest: unknown[]) => Stream | undefined };
		const best = choice.findBestStream?.bind(player);
		if (!best) return;
		choice.findBestStream = (streams, type, ...rest) => {
			const key = this.state.subtitle;
			const chosen = type === MEDIA_SUBTITLE && key?.startsWith("s") ? streams.find((s) => Number(s.id) === Number(key.slice(1))) : undefined;
			return chosen ?? best(streams, type, ...rest);
		};
	}

	/** libmedia's subtitle renderer finds this on the container (scripts/vite-libmedia.mjs): null for the text it draws itself. */
	private showImageSubtitles(player: AVPlayerType): void {
		const container = this.opts.container;
		const imageSubtitles = (codecId: number, extradata: Uint8Array): ImageSubtitles | null =>
			isImageSubtitle(codecId)
				? new ImageSubtitles({
						container,
						codecId,
						extradata,
						videoAspect: () => shownAspect(player.getStreams(), player.getSelectedVideoStreamId()),
						wanted: () => this.state.subtitle !== null,
						load: () => WebAssembly.compileStreaming(fetch(imageSubtitleDecoderUrl())),
						onError: (e) => {
							if (this.destroyed) return;
							this.selectSubtitle(null);
							this.set({ subtitleError: `Couldn't load these subtitles: ${describe(e)}` });
						},
					})
				: null;
		Object.assign(container, { imageSubtitles });
	}

	private describe(player: AVPlayerType): void {
		const all = player.getStreams();
		if (MPEG_STREAMS.has(extensionOf(this.opts.name))) this.startMs = startOf(all);
		const streams = (this.streams = all.map(streamInfo));
		const video = streams.find((s) => s.id === player.getSelectedVideoStreamId()) ?? streams.find((s) => s.type === MEDIA_VIDEO);
		this.video = video ?? null;
		const audio = audioTracks(streams);
		const own = subtitleTracks(streams);
		const files: SubtitleTrack[] = (this.opts.subtitles ?? []).map((source, i) => ({
			key: `x${i}`,
			label: source.label,
			detail: extensionOf(source.name).toUpperCase(),
			language: source.language,
			default: false,
			forced: false,
			supported: true,
			external: true,
		}));
		this.defaultSubtitle = initialSubtitle(own);
		const audioId = player.getSelectedAudioStreamId();
		let firstAudio = audio.find((t) => t.id === audioId) ?? audio[0];
		if (firstAudio && !firstAudio.supported) {
			const playable = audio.find((t) => t.supported);
			if (playable) {
				firstAudio = playable;
				this.chosenAudio ??= playable.id;
			}
		}
		this.set({
			durationMs: Number(player.getDuration()),
			videoCodec: video ? codecName(video.codecId) : null,
			height: video?.height || null,
			audioTracks: audio,
			...this.audioState(firstAudio?.id ?? -1),
			audioCodec: firstAudio?.codec ?? null,
			subtitleTracks: [...own, ...files],
			subtitle: this.chosenSubtitle !== undefined ? this.chosenSubtitle : this.defaultSubtitle,
		});
		const images = streams.filter((s) => isImageSubtitle(s.codecId)).length;
		this.emit({
			type: "tracks",
			audio: audio.length,
			subtitles: own.filter((t) => t.supported).length - images,
			imageSubtitles: images,
			external: files.length,
		});
		if (!video && audio.length === 0) throw new Error("No audio or video in this file");
		const missing = this.state.undecodable;
		if (missing.length === (video ? 1 : 0) + (firstAudio ? 1 : 0) && !audio.some((t) => t.supported)) {
			throw new Error(`No decoder for ${missing.map((m) => m.codec ?? `this ${m.kind}`).join(" and ")}`);
		}
	}

	private tick(): void {
		const player = this.player;
		if (!player || this.state.status !== "playing") return;
		const now = performance.now();
		if (this.seekTarget !== null) {
			this.lastSample = null;
			this.refreshWaiting();
			return;
		}
		const currentMs = this.clock(player);
		if (this.lastSample !== null && currentMs > this.lastSample) this.movedAt = now;
		this.lastSample = currentMs;
		if (currentMs !== this.state.currentMs) {
			this.set({ currentMs });
		} else if (this.state.durationMs > 0 && currentMs >= this.state.durationMs - 500 && now - this.movedAt > END_STALL_MS) {
			this.set({ status: "ended", currentMs: this.state.durationMs });
			this.reportStats();
		}
		this.refreshWaiting();
	}

	private fail(stage: "load" | "play", e: unknown): void {
		if (this.destroyed) return;
		const message = describe(e);
		this.set({ status: "error", error: message, waiting: false });
		this.emit({ type: "error", stage, message });
	}

	private set(patch: Partial<PlayerState>): void {
		if (this.destroyed) return;
		if (patch.status && patch.status !== this.state.status) {
			const now = performance.now();
			if (this.playingSince !== null) this.playedMs += now - this.playingSince;
			this.playingSince = patch.status === "playing" ? now : null;
		}
		this.state = { ...this.state, ...patch };
		this.opts.onChange(this.state);
	}

	private emit(event: PlayerEvent): void {
		try {
			this.opts.onEvent?.(event);
		} catch {
		}
	}
}

function unclampRate(player: AVPlayerType, rate: () => number): void {
	const field = Object.getOwnPropertyDescriptor(player, "playRate");
	if (!field?.configurable || !("value" in field)) return;
	Object.defineProperty(player, "playRate", { configurable: true, enumerable: true, get: rate, set: () => {} });
}

/** libmedia's own list of codecs leaves out some (DV, VC-1) that its decoders play. */
function allowShippedDecoders(player: AVPlayerType): void {
	const lists = player as unknown as { isCodecIdSupported?: (id: number, ...rest: unknown[]) => boolean };
	const listed = lists.isCodecIdSupported?.bind(player);
	if (listed) lists.isCodecIdSupported = (id, ...rest) => listed(id, ...rest) || wasmFile("decoder", id) !== null || isImageSubtitle(id);
}

function sourceLoader(Base: typeof AVPlayerType.IOLoader.CustomIOLoader, cursor: ReadCursor, ext: string) {
	class SourceLoader extends Base {
		get ext(): string {
			return ext;
		}
		get name(): string {
			return "source";
		}
		async open(): Promise<number> {
			return 0;
		}
		async read(buffer: Uint8Array): Promise<number> {
			if (cursor.stopped) return IO_ABORT;
			try {
				const n = await cursor.read(buffer);
				return n > 0 ? n : IO_END;
			} catch {
				return IO_ABORT;
			}
		}
		async seek(pos: bigint): Promise<number> {
			cursor.seek(Number(pos));
			return 0;
		}
		async size(): Promise<bigint> {
			return BigInt(await cursor.size());
		}
		async stop(): Promise<void> {
			cursor.stop();
		}
	}
	return new SourceLoader();
}

function describe(e: unknown): string {
	const text = e instanceof Error ? e.message || e.name : typeof e === "string" ? e : "";
	const clean = text
		.replace(/^(\s*\[[^\]]*\])+\s*:?\s*/, "")
		.replace(/,?\s*taskId:\s*[\w-]+/g, "")
		.trim();
	return clean || "Playback failed";
}
