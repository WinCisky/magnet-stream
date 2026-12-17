// A video player over any ByteSource, built on libmedia's AVPlayer: GPU
// decoding through WebCodecs, or the browser's own player (MSE) when the
// codecs allow, else FFmpeg wasm decoders loaded per codec (AVI's DivX and
// Xvid, AC3/EAC3/DTS audio, HEVC without hardware support). libmedia is
// imported lazily: the home page never loads it.
//
// The rest of the app sees one `PlayerState` (for the controls) and a few
// `PlayerEvent`s (for diagnostics); nothing here knows about torrents.
//
// Playback starts once the container index is read and about 10 s of
// video are verified, and after running dry resumes with 5 s
// (buffering.ts): the first play waits for the source to have them, and a
// read that left playback waiting (its clock stopped, not just libmedia
// reading ahead) is held back until it has them. A remembered position or
// a seek before the first play is handed to libmedia before it plays, so
// nothing is decoded (or recovered) at the start of the file first.

import type AVPlayerType from "@libmedia/avplayer";
import { averageBitrate, byteAt, waitForBuffer, type BufferView, type HoldResult } from "./buffering";
import { codecName, extensionOf, shippedWasmUrl, wasmBaseUrl, type WasmKind } from "./codecs";
import { ReadCursor } from "./cursor";
import { normalizeRate } from "./speed";
import { AVI_HEADER_BYTES, fixAviFourcc, normalizeSubtitle, webGpuFlickers } from "./quirks";
import type { ByteSource, SubtitleSource } from "./source";
import {
	MEDIA_SUBTITLE,
	MEDIA_VIDEO,
	audioTracks,
	initialSubtitle,
	streamInfo,
	subtitleTracks,
	type AudioTrack,
	type SubtitleTrack,
} from "./tracks";

export type PlayerStatus = "loading" | "ready" | "playing" | "paused" | "ended" | "error";

export interface PlayerState {
	status: PlayerStatus;
	currentMs: number;
	durationMs: number;
	/** Playback is held up by data that isn't in yet. */
	waiting: boolean;
	/** The browser blocked sound until the next click. */
	needsGesture: boolean;
	volume: number;
	muted: boolean;
	/** "native": the browser's own player (MSE); "decode": WebCodecs or wasm. */
	mode: "native" | "decode" | null;
	videoCodec: string | null;
	audioCodec: string | null;
	height: number | null;
	audioTracks: AudioTrack[];
	audioId: number;
	/** The video's own subtitles, then the subtitle files handed in. */
	subtitleTracks: SubtitleTrack[];
	/** The subtitles shown (a track's key), null: off. */
	subtitle: string | null;
	/** A subtitle file being fetched. */
	subtitleLoading: string | null;
	subtitleError: string | null;
	/**
	 * Subtitles can't show: libmedia needs a cross-origin isolated page for
	 * them (its workers can't hand them over otherwise).
	 */
	subtitlesBlocked: boolean;
	/** The playback rate in force (1 to 3, speed.ts), as the player reports it. */
	rate: number;
	error: string | null;
}

export type PlayerEvent =
	/** The container was read and its streams are known (`durationMs`: 0 if unknown). */
	| {
			type: "loaded";
			ms: number;
			durationMs: number;
			mode: "native" | "decode" | null;
			videoCodec: string | null;
			audioCodec: string | null;
			height: number | null;
	  }
	/**
	 * A held start or resume was let go: this much video was verified ahead
	 * (`toEnd`: up to the end of the file), after holding this long.
	 */
	| ({ type: "buffered" } & HoldResult)
	/** First picture (or sound) after pressing play, and how it's decoded. */
	| { type: "started"; ms: number; mode: "native" | "decode" }
	/** Playback waited for data this long. */
	| { type: "waited"; ms: number }
	/** A seek took this long to resume. */
	| { type: "seeked"; ms: number }
	| { type: "error"; stage: "load" | "play"; message: string }
	/** What the video offers: audio tracks, subtitles it can and can't show, subtitle files. */
	| { type: "tracks"; audio: number; subtitles: number; imageSubtitles: number; external: number }
	/** The viewer picked another audio track or subtitles (not "off"). */
	| { type: "trackChanged"; kind: "audio" | "subtitle"; external: boolean }
	/** A subtitle file fetched and read, or not. */
	| { type: "subtitleLoad"; ms: number; ok: boolean; message?: string }
	/**
	 * Running totals: time spent playing, and frames the decoders couldn't
	 * keep up with. Sent on pause, at the end, when the page is hidden (it
	 * may never come back) and when the player closes.
	 */
	| { type: "stats"; playedMs: number; videoStutters: number; audioStutters: number };

/** What the controls drive: the libmedia player below, or the browser's own (native.ts). */
export interface MediaPlayer {
	readonly current: PlayerState;
	/**
	 * Start the first play at `ms` (where the viewer stopped last time).
	 * Ignored once play was pressed or the viewer sought.
	 */
	resumeAt(ms: number): void;
	/** Must run in a click handler: that's what lets the sound start. */
	play(): Promise<void>;
	pause(): Promise<void>;
	/** Also a click handler (sound blocked until one). */
	resumeSound(): Promise<void>;
	seek(ms: number): Promise<void>;
	setVolume(volume: number): void;
	setMuted(muted: boolean): void;
	/**
	 * Playback speed, clamped to [1, 3] and rounded to 0.05 (speed.ts), pitch
	 * kept. It holds across seeks and reloads; set it before the first play
	 * or at any time after.
	 */
	setRate(rate: number): void;
	selectAudio(id: number): Promise<void>;
	/** A subtitle track's key, or null for none. */
	selectSubtitle(key: string | null): void;
	toggleSubtitles(): void;
	destroy(): Promise<void>;
}

export interface PlayerOptions {
	container: HTMLDivElement;
	source: ByteSource;
	/** File name: its extension picks the demuxer. */
	name: string;
	/** Subtitle files besides the video's own, fetched when picked. */
	subtitles?: SubtitleSource[];
	onChange: (state: PlayerState) => void;
	onEvent?: (event: PlayerEvent) => void;
}

/** libmedia `IOError.END` / `IOError.ABORT`. */
const IO_END = -1048576;
const IO_ABORT = -1048572;
const TICK_MS = 250;
/** At the end and not moving for this long: ended, even if libmedia never says so. */
const END_STALL_MS = 2_000;
/**
 * The clock stood still this long: playback ran dry. libmedia reads ahead
 * of what it shows, so a read waiting for data doesn't mean the picture is.
 */
const STALL_MS = 750;
/** The first play landed this far before where it was asked to start: seek there. */
const RESUME_SLACK_MS = 5_000;

/**
 * Sound may only start in a click's handler. libmedia makes its (shared)
 * AudioContext much later, once decoders are up, so make it here, in the
 * click, and hand it over.
 */
let unlockedAudio: AudioContext | null = null;
function unlockAudio(lib: typeof AVPlayerType | null): void {
	try {
		const context = lib?.audioContext ?? (unlockedAudio ??= new AudioContext());
		if (lib && !lib.audioContext) lib.audioContext = context;
		if (context.state !== "running") void context.resume();
	} catch {
		// No Web Audio: libmedia will say so when it plays.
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
		error: null,
	};
	private readonly loaded: Promise<boolean>;
	private destroyed = false;
	private timer: ReturnType<typeof setInterval> | undefined;
	private playPressedAt: number | null = null;
	private started = false;
	private playingSince: number | null = null;
	private playedMs = 0;
	/** When the clock last moved forward. */
	private movedAt = Number.NEGATIVE_INFINITY;
	/** The clock at the last tick (null: none since a seek or a play). */
	private lastSample: number | null = null;
	/** Play was asked for and not taken back by a pause: a held start goes on only then. */
	private wantPlay = false;
	/** Counts play() calls: only the latest one goes on after a held start. */
	private playCalls = 0;
	/** libmedia's play was called: seeks go to libmedia from then on (before, they move where it starts). */
	private launched = false;
	/** The first play, until libmedia's play() resolved (seeks wait for it). */
	private launching: Promise<void> | null = null;
	/** A read is waiting for data. */
	private readWaiting = false;
	/** The start hold is running. */
	private holdingStart = false;
	/** When the stall shown began (null: none). */
	private stallSince: number | null = null;
	/** The read pointing the recovery where a held start waits. */
	private hinted: { byte: number; abort: AbortController } | null = null;
	private readonly resizer: ResizeObserver;
	/** The viewer's picks (undefined: none yet), applied once playback starts. */
	private chosenAudio: number | undefined;
	private chosenSubtitle: string | null | undefined;
	/** Subtitles shown before the viewer picks (see `initialSubtitle`). */
	private defaultSubtitle: string | null = null;
	/** The last subtitles shown, for the on/off toggle. */
	private lastSubtitle: string | null = null;
	/** Subtitle files: their stream in libmedia once read. */
	private readonly externalLoads = new Map<string, Promise<number>>();
	private readonly externalAbort = new AbortController();
	private subtitleQueue: Promise<void> = Promise.resolve();
	/**
	 * Whether libmedia is showing subtitles: it starts its renderer as
	 * playback starts, and when a file is added or a track picked.
	 * Re-enabling it needlessly re-seeks a file, doubling a line.
	 */
	private subtitlesShown = true;
	/** Where the first play starts (a remembered position, M3-04); 0: the start. */
	private resumeMs = 0;
	/** The file's size in bytes, once loaded. */
	private size = 0;
	/** The start threshold was met (the first play may go). */
	private startHeld = false;
	private starting: Promise<boolean> | null = null;
	/** Stops the start hold (destroy). */
	private readonly holds = new AbortController();
	/** Where a seek in progress goes (null: none): later seeks wait for it, and the clock shows it. */
	private seekTarget: number | null = null;
	/** A seek after the first play, until it (and the seeks queued behind it) ran: play() waits for it. */
	private seeking: Promise<void> | null = null;
	/** Lets a held read go at once (a seek: the position it waited at no longer matters). */
	private releaseHold: (() => void) | null = null;
	/** The playback rate asked for (libmedia reads it through `playRate`, see `unclampRate`). */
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

	/**
	 * Start the first play at `ms` (where the viewer stopped last time).
	 * Ignored once play was pressed or the viewer sought.
	 */
	resumeAt(ms: number): void {
		if (this.playPressedAt !== null || !Number.isFinite(ms) || ms <= 0) return;
		this.resumeMs = ms;
		this.set({ currentMs: ms });
	}

	/** Must run in a click handler: that's what lets the sound start. */
	async play(): Promise<void> {
		this.playPressedAt ??= performance.now();
		this.wantPlay = true;
		const call = ++this.playCalls;
		unlockAudio(this.lib);
		if (!(await this.loaded) || this.destroyed) return;
		if (!this.startHeld && !(await this.holdStart())) return;
		// Paused while the start was held, or a later play() took over.
		if (this.destroyed || !this.wantPlay || call !== this.playCalls) return;
		// libmedia's play() takes a player loaded or paused, and throws ("player
		// status is not loaded, please call load method first") while it seeks
		// or while its first play is under way: wait for both. A seek and a
		// play at once (casting hands playback back so) then run in that order.
		while (this.launched && (this.launching || this.seeking)) {
			await (this.launching ?? this.seeking);
			if (this.destroyed || !this.wantPlay || call !== this.playCalls) return;
		}
		const player = this.player!;
		let resume = 0;
		let launched: (() => void) | null = null;
		try {
			if (!this.launched) {
				this.launched = true;
				// Seeks from now on wait for the first play to be under way.
				this.launching = new Promise((resolve) => (launched = resolve));
				const target = this.resumeMs;
				this.resumeMs = 0;
				// Before its first play libmedia seeks without decoding: playback starts there.
				// Seeks meanwhile queue behind it (libmedia ignores one while another runs).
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
			// Decoding: play resolves once the first frames are out.
			if (!player.isMSE()) this.markStarted();
			// Paused while libmedia was getting its first frames out.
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
		// It started elsewhere (the seek before playing didn't take), and no seek since: go there now.
		if (resume > 0 && this.seekTarget === null && Number(player.currentTime) < resume - RESUME_SLACK_MS) await this.seek(resume);
	}

	async pause(): Promise<void> {
		// A start still held won't play.
		this.wantPlay = false;
		if (this.state.status !== "playing" || !this.player) return;
		await this.player.pause();
		this.set({ status: "paused" });
		this.reportStats();
	}

	async toggle(): Promise<void> {
		if (this.state.status === "playing") await this.pause();
		else await this.play();
	}

	/** Also a click handler (sound blocked until one). */
	async resumeSound(): Promise<void> {
		unlockAudio(this.lib);
		await this.player?.resume();
		this.set({ needsGesture: this.player?.isSuspended() ?? false });
	}

	async seek(ms: number): Promise<void> {
		const player = this.player;
		if (!player || this.state.status === "loading" || this.state.status === "error") return;
		const target = Math.max(0, Math.min(ms, this.state.durationMs || ms));
		if (!this.launched) {
			// Not played yet: the first play starts there (the start hold waits there).
			this.resumeMs = target;
			this.set({ currentMs: target });
			return;
		}
		this.resumeMs = 0;
		this.set({ currentMs: target });
		this.movedAt = Number.NEGATIVE_INFINITY;
		this.lastSample = null;
		// A read held at the old position is let go: the new one holds instead.
		this.releaseHold?.();
		// libmedia ignores a seek while one runs ("player is seeking now"):
		// the latest target waits for it, so quick skips add up.
		if (this.seekTarget !== null) {
			this.seekTarget = target;
			return;
		}
		this.seekTarget = target;
		const startedAt = performance.now();
		let settled: () => void = () => {};
		this.seeking = new Promise((resolve) => (settled = resolve));
		try {
			// The first play is getting its frames out: seek once it has.
			if (this.launching) await this.launching;
			// After the end libmedia's seek replays from the target (a play first would replay from 0).
			const ended = this.state.status === "ended";
			await this.runSeeks(player);
			if (ended && !this.destroyed) {
				this.wantPlay = true;
				this.set({ status: "playing" });
			}
			this.keepSubtitlesOff();
			this.emit({ type: "seeked", ms: performance.now() - startedAt });
		} catch (e) {
			this.fail("play", e);
		} finally {
			this.seekTarget = null;
			this.seeking = null;
			settled();
		}
	}

	/** Seek libmedia to `seekTarget` until it stops changing; the last target reached. */
	private async runSeeks(player: AVPlayerType): Promise<number> {
		let done = 0;
		let last: number | null = null;
		while (this.seekTarget !== null && this.seekTarget !== last && !this.destroyed) {
			last = done = this.seekTarget;
			await player.seek(BigInt(Math.round(done)));
		}
		return done;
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

	/**
	 * libmedia keeps the rate and applies it to every pipeline it starts
	 * (first play, seeks, track switches): set once, it holds. Its audio is
	 * time-stretched (pitch kept); in MSE mode its <video> keeps the pitch
	 * by default.
	 */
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
		this.set({ audioId: id, audioCodec: this.audioCodecOf(id) });
		this.emit({ type: "trackChanged", kind: "audio", external: false });
		await this.applyAudio();
	}

	/** A subtitle track's key, or null for none. Files are fetched at once. */
	selectSubtitle(key: string | null): void {
		this.chosenSubtitle = key;
		this.set({ subtitle: key, subtitleError: null });
		if (key !== null) {
			this.emit({ type: "trackChanged", kind: "subtitle", external: key.startsWith("x") });
			if (key.startsWith("x")) void this.externalStream(key).catch(() => {});
		}
		this.syncSubtitles();
	}

	/** Subtitles off, or back on (the last shown, else the default, else the first). */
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
			// No stats yet.
		}
		this.emit({ type: "stats", playedMs: this.playedMs + playing, videoStutters: video, audioStutters: audio });
	}

	private async load(): Promise<boolean> {
		const startedAt = performance.now();
		try {
			const { default: AVPlayer } = await import("@libmedia/avplayer");
			if (this.destroyed) return false;
			this.lib = AVPlayer;
			// A click before libmedia loaded made the context already.
			if (unlockedAudio && !AVPlayer.audioContext) AVPlayer.audioContext = unlockedAudio;
			const player = new AVPlayer({
				container: this.opts.container,
				wasmBaseUrl: wasmBaseUrl(),
				// Only files the site ships (null: libmedia has no wasm for it).
				getWasm: ((kind: WasmKind, codecId?: number) => shippedWasmUrl(kind, codecId)) as unknown as ConstructorParameters<typeof AVPlayerType>[0]["getWasm"],
				enableHardware: true,
				enableWebCodecs: true,
				enableWebGPU: !webGpuFlickers(navigator.userAgent),
				enableWorker: true,
			});
			this.player = player;
			unclampRate(player, () => this.rate);
			// A rate asked for before libmedia loaded.
			if (this.rate !== 1) this.setRate(this.rate);
			this.listen(player);
			const ext = extensionOf(this.opts.name);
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

	/** What the thresholds are measured against: verified bytes, at the video's average bitrate. */
	private bufferView(): BufferView {
		const source = this.opts.source;
		const size = this.size;
		return {
			size,
			bitrate: averageBitrate(size, this.state.durationMs),
			available: (offset, limit) => (source.available ? source.available(offset, limit) : Math.max(0, size - offset)),
		};
	}

	/**
	 * Before the first play: wait for ~10 s verified where it starts. A
	 * read there tells the recovery where that is (reads steer it).
	 */
	private holdStart(): Promise<boolean> {
		this.starting ??= (async () => {
			// Asked on every check: a seek meanwhile moves where it starts, and the recovery with it.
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

	/** A one-byte read at `byte`: reads steer the recovery, so its window moves there. */
	private hint(byte: number): void {
		const source = this.opts.source;
		if (!source.available || this.hinted?.byte === byte || this.destroyed) return;
		this.hinted?.abort.abort();
		const abort = new AbortController();
		this.hinted = { byte, abort };
		void source.read(byte, new Uint8Array(1), AbortSignal.any([abort.signal, this.holds.signal])).catch(() => {});
	}

	/** Playback isn't moving: not playing, mid-seek, or its clock stood still for a while. */
	private stalled(): boolean {
		return this.state.status !== "playing" || this.seekTarget !== null || performance.now() - this.movedAt >= STALL_MS;
	}

	/**
	 * The spinner shows while the start is held, or while a read waits and
	 * the picture stands still (libmedia may still be playing what it read
	 * ahead); a stall that ends while playing is reported.
	 */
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

	/**
	 * A read left playback waiting (its data wasn't in): once in, it goes
	 * on only with ~5 s verified from there, so playback doesn't stutter
	 * through every piece as it arrives. Only if playback did run dry: while
	 * its clock still moves on what libmedia read ahead, holding the data
	 * back would stop it. A seek lets it go at once.
	 */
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
			// Let go by a seek, or the player closed.
		} finally {
			signal.removeEventListener("abort", stop);
			if (this.releaseHold === stop) this.releaseHold = null;
		}
	}

	/** The first picture or sound after pressing play. */
	private markStarted(): void {
		const player = this.player;
		if (this.started || this.playPressedAt === null || !player) return;
		this.started = true;
		const mode = player.isMSE() ? "native" : "decode";
		this.set({ mode });
		this.emit({ type: "started", ms: performance.now() - this.playPressedAt, mode });
		// libmedia picks the tracks as playback starts: now set ours.
		void this.applyAudio();
		this.syncSubtitles();
	}

	/** Play the chosen audio track, or show the one libmedia picked. */
	private async applyAudio(): Promise<void> {
		const player = this.player;
		if (!player || !this.started || this.destroyed) return;
		try {
			if (this.chosenAudio !== undefined && player.getSelectedAudioStreamId() !== this.chosenAudio) {
				await player.selectAudio(this.chosenAudio);
			}
		} catch {
			// The track libmedia keeps playing is shown below.
		}
		const audioId = player.getSelectedAudioStreamId();
		this.set({ audioId, audioCodec: this.audioCodecOf(audioId) });
	}

	private audioCodecOf(id: number): string | null {
		return this.state.audioTracks.find((t) => t.id === id)?.codec ?? this.state.audioCodec;
	}

	/**
	 * libmedia restarts its subtitle renderer after a seek, a replay or a
	 * resume: off must stay off.
	 */
	private keepSubtitlesOff(): void {
		if (!this.started || this.state.subtitle !== null || !this.player) return;
		this.player.setSubtitleEnable(false);
		this.subtitlesShown = false;
	}

	/** Bring libmedia in line with the subtitles wanted, one change at a time. */
	private syncSubtitles(): void {
		this.subtitleQueue = this.subtitleQueue.then(() => this.applySubtitle()).catch(() => {});
	}

	/**
	 * libmedia can only switch subtitles once playback has picked some (it
	 * always does, if the video has any), so the choice is applied from the
	 * start of playback on.
	 */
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
			// Back to what was shown before.
			this.chosenSubtitle = this.lastSubtitle;
			this.set({ subtitleError: `Couldn't load these subtitles: ${describe(e)}`, subtitle: this.lastSubtitle });
			return this.applySubtitle();
		}
		if (this.destroyed) return;
		const wanted = this.chosenSubtitle !== undefined ? this.chosenSubtitle : this.defaultSubtitle;
		if (wanted !== key) return this.applySubtitle();
		if (player.getSelectedSubtitleStreamId() !== id) {
			await player.selectSubtitle(id);
			this.subtitlesShown = true;
		}
		if (!this.subtitlesShown) {
			player.setSubtitleEnable(true);
			this.subtitlesShown = true;
		}
		this.lastSubtitle = key;
		this.set({ subtitle: key });
	}

	/** A subtitle file's stream in libmedia: fetched and read once. */
	private externalStream(key: string): Promise<number> {
		let stream = this.externalLoads.get(key);
		if (!stream) {
			stream = this.loadExternal(key);
			this.externalLoads.set(key, stream);
			// A failed fetch may be retried.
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
			// Without subtitles so far, libmedia makes a renderer for this one, already running.
			const firstRenderer = this.started && player.getSelectedSubtitleStreamId() < 0;
			// The extension picks libmedia's parser; it expects lower case.
			const text = normalizeSubtitle(bytes) as Uint8Array<ArrayBuffer>;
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

	/** Streams, tracks and codecs, once the container is read. */
	private describe(player: AVPlayerType): void {
		const streams = player.getStreams().map(streamInfo);
		const video = streams.find((s) => s.id === player.getSelectedVideoStreamId()) ?? streams.find((s) => s.type === MEDIA_VIDEO);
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
		const firstAudio = audio.find((t) => t.id === audioId) ?? audio[0];
		this.set({
			durationMs: Number(player.getDuration()),
			videoCodec: video ? codecName(video.codecId) : null,
			height: video?.height || null,
			audioTracks: audio,
			audioId: firstAudio?.id ?? -1,
			audioCodec: firstAudio?.codec ?? null,
			subtitleTracks: [...own, ...files],
			subtitle: this.chosenSubtitle !== undefined ? this.chosenSubtitle : this.defaultSubtitle,
		});
		this.emit({
			type: "tracks",
			audio: audio.length,
			subtitles: own.filter((t) => t.supported).length,
			imageSubtitles: own.filter((t) => !t.supported).length,
			external: files.length,
		});
		if (!video && audio.length === 0) throw new Error("No audio or video in this file");
	}

	private tick(): void {
		const player = this.player;
		if (!player || this.state.status !== "playing") return;
		const now = performance.now();
		// Mid-seek the player's clock still shows the old time.
		if (this.seekTarget !== null) {
			this.lastSample = null;
			this.refreshWaiting();
			return;
		}
		const currentMs = Number(player.currentTime);
		// Moving: forward since the last sample (the first one after a seek or a play only sets where it stands).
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
			// Diagnostics must never get in the way of playback.
		}
	}
}

/**
 * libmedia 1.3.1's `setPlaybackRate` clamps the rate to [0.5, 2], though
 * what it drives takes more: the audio render's time stretch
 * (`setPlayTempo`: tempo without changing the pitch), the video render's
 * clock and the software decoder's frame skipping (up to 8×), and the MSE
 * <video>'s `playbackRate`. It stores the rate in `playRate`, then every
 * call it makes reads it back from there (in `setPlaybackRate`, and when a
 * play, seek or track switch starts a pipeline). Make that field read our
 * rate: up to 3× then reaches every pipeline through libmedia's own calls.
 * Checked against the installed libmedia (libmedia-rate.test.ts); if the
 * field is gone, the rate stays clamped at 2× (`getPlaybackRate` says so).
 */
function unclampRate(player: AVPlayerType, rate: () => number): void {
	const field = Object.getOwnPropertyDescriptor(player, "playRate");
	if (!field?.configurable || !("value" in field)) return;
	Object.defineProperty(player, "playRate", { configurable: true, enumerable: true, get: rate, set: () => {} });
}

/** libmedia's custom IO over our cursor (its reads run on this thread). */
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
				const at = cursor.pos;
				const n = await cursor.read(buffer);
				if (ext === "avi" && n > 0 && at < AVI_HEADER_BYTES) fixAviFourcc(buffer, at, n);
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

/** libmedia's messages without their "[file][line N] [fatal]:" prefix and task id. */
function describe(e: unknown): string {
	const text = e instanceof Error ? e.message || e.name : typeof e === "string" ? e : "";
	const clean = text
		.replace(/^(\s*\[[^\]]*\])+\s*:?\s*/, "")
		.replace(/,?\s*taskId:\s*[\w-]+/g, "")
		.trim();
	return clean || "Playback failed";
}
