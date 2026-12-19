<script lang="ts">
	import { onMount, tick } from "svelte";
	import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
	import HouseIcon from "@lucide/svelte/icons/house";
	import ListVideoIcon from "@lucide/svelte/icons/list-video";
	import XIcon from "@lucide/svelte/icons/x";
	import { Button } from "$lib/components/ui/button/index.js";
	import {
		UNKNOWN,
		formatBytes,
		formatBytesFixed,
		formatEtaFixed,
		formatPercentFixed,
	} from "$lib/magnet/files";
	import type { TorrentFile } from "$lib/magnet/api";
	import type { Metainfo } from "@magnet-stream/engine/metainfo";
	import { RecoveryEngine, type EngineSnapshot } from "$lib/torrent/engine";
	import type { PageSession } from "$lib/torrent/page-session";
	import { recoverFile } from "$lib/torrent/fetch-file";
	import { recoveredRanges } from "$lib/torrent/ranges";
	import { subtitleFilesFor } from "$lib/magnet/subtitles";
	import type { SubtitleSource } from "$lib/player/source";
	import VideoPlayer from "$lib/player/video-player.svelte";
	import { nativeCandidate } from "$lib/player/native";
	import { averageBitrate } from "$lib/player/buffering";
	import { effectiveBitrate, formatRate } from "$lib/player/speed";
	import { streamHealth, type StreamHealth } from "$lib/player/health";
	import { MAX_BITRATE } from "$lib/torrent/session-protocol";
	import type { PlayerEvent } from "$lib/player/player";
	import { serveFile, streamUrl, streamWorkerReady } from "$lib/stream/bridge";
	import { diagnostics } from "$lib/diagnostics/recorder";
	import { holdTorrent, savedProgress, type SavedProgress } from "$lib/torrent/library";
	import { sessionMemory } from "$lib/torrent/memory-db";
	import { readPreference } from "$lib/settings/preferences";
	import { resumePoint } from "$lib/player/resume";
	import { mode } from "mode-watcher";
	import { LEGEND, palette } from "$lib/torrent/palette";
	import FileName from "./file-name.svelte";
	import FileTree from "./file-tree.svelte";
	import type { PlayerDownload } from "./download-button.svelte";
	import PieceMap from "./piece-map.svelte";
	import PageShell from "./page-shell.svelte";
	import PieceStrip from "./piece-strip.svelte";
	import SpeedTag from "./speed-tag.svelte";

	let {
		file,
		fileIndex,
		files,
		allFiles,
		torrentName,
		magnet,
		infoHash,
		session = null,
		knownMeta = null,
		seeders,
		onSelect,
		onHome,
	}: {
		file: TorrentFile;
		fileIndex: number;
		/** Every video of the torrent, to switch to another. */
		files: { file: TorrentFile; index: number }[];
		/** Everything in the torrent (subtitle files included). */
		allFiles: TorrentFile[];
		torrentName: string;
		magnet: string;
		infoHash: string;
		session?: PageSession | null;
		knownMeta?: Metainfo | null;
		seeders: number;
		onSelect: (index: number) => void;
		onHome: () => void;
	} = $props();

	const folders = $derived(file.path.split("/").slice(0, -1).join(" / "));
	const baseName = $derived(file.path.split("/").at(-1) ?? file.path);

	const colors = $derived(palette(mode.current !== "light"));
	/** The sticky timeline that moves the recovery front: hidden for now. */
	const SHOW_PIECE_STRIP = false;

	let picker: HTMLDialogElement | undefined = $state();
	let pickerOpen = $state(false);
	let saved = $state.raw(new Map<number, SavedProgress>());

	async function openPicker() {
		if (!picker) return;
		diagnostics.count("other_videos_opened");
		pickerOpen = true;
		picker.showModal();
		saved = await savedProgress(infoHash).catch(() => saved);
		await tick();
		picker.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "center" });
	}

	function pick(index: number) {
		picker?.close();
		if (index !== fileIndex) onSelect(index);
	}

	let snapshot: EngineSnapshot | null = $state.raw(null);
	/**
	 * What the progress text shows (design §5.4, no layout shift): the
	 * snapshot refreshed at most once a second, at once when the phase, the
	 * piece count or an error changes. The piece map stays on the live one.
	 */
	let textSnapshot: EngineSnapshot | null = $state.raw(null);
	/**
	 * The speed tag's health (U3-03, `health.ts`): computed on every
	 * snapshot (its average follows the clock), shown with the text, at the
	 * same pace.
	 */
	let textHealth: StreamHealth | null = $state.raw(null);
	let liveHealth: StreamHealth | null = null;
	const TEXT_REFRESH_MS = 1000;
	let textShownAt = 0;
	let textTimer: ReturnType<typeof setTimeout> | undefined;
	let textPending: { snapshot: EngineSnapshot; health: StreamHealth } | null = null;
	/** Set when the page leaves or this component is destroyed: the engine may still emit once more. */
	let unmounted = false;

	function refreshText(s: EngineSnapshot, h: StreamHealth) {
		if (unmounted) return;
		const shown = textSnapshot;
		const now = Date.now();
		const urgent =
			!shown ||
			shown.phase !== s.phase ||
			shown.states.length !== s.states.length ||
			shown.storageError !== s.storageError ||
			shown.swarmError !== s.swarmError ||
			shown.health?.escalation !== s.health?.escalation ||
			textHealth?.state !== h.state;
		if (urgent || now - textShownAt >= TEXT_REFRESH_MS) {
			clearTimeout(textTimer);
			textTimer = undefined;
			textPending = null;
			textSnapshot = s;
			textHealth = h;
			textShownAt = now;
			return;
		}
		// Between two refreshes: the latest snapshot is shown when the second is up.
		textPending = { snapshot: s, health: h };
		textTimer ??= setTimeout(() => {
			textTimer = undefined;
			if (unmounted) return;
			if (textPending) {
				textSnapshot = textPending.snapshot;
				textHealth = textPending.health;
			}
			textPending = null;
			textShownAt = Date.now();
		}, TEXT_REFRESH_MS - (now - textShownAt));
	}

	/** The speed tag's health for a new snapshot: the rate needed is the video's bitrate times the speed (UX-03). */
	function healthOf(s: EngineSnapshot): StreamHealth {
		liveHealth = streamHealth({
			rate: s.phase === "recovering" ? s.rate : null,
			bitrate: videoBitrate,
			playbackRate,
			phase: s.phase,
			previous: liveHealth,
		});
		return liveHealth;
	}
	/** File byte the player last read (-1: none yet). */
	let playhead = $state(-1);
	let available: [number, number][] = $state.raw([]);

	const busy = $derived(
		!snapshot || snapshot.phase === "metadata" || snapshot.phase === "peers",
	);
	const percent = $derived(
		snapshot && snapshot.fileSize > 0 ? (100 * snapshot.verifiedBytes) / snapshot.fileSize : 0,
	);
	const contiguousPercent = $derived(
		snapshot && snapshot.fileSize > 0 ? (100 * snapshot.contiguousBytes) / snapshot.fileSize : 0,
	);

	/**
	 * The progress text, from the throttled snapshot. Every field is always
	 * there, `—` while its value isn't known: the block never changes height
	 * or width (design §5.4). Sizes, percentages, times and counts are
	 * fixed-width strings (files.ts).
	 */
	const view = $derived.by(() => {
		const s = textSnapshot;
		/** The snapshot once the piece count is known. */
		const k = s && s.states.length > 0 ? s : null;
		const complete = s?.phase === "complete";
		const size = s && s.fileSize > 0 ? s.fileSize : file.size;
		const pieces = k?.states.length ?? 0;
		const percent = k && size > 0 ? (100 * k.verifiedBytes) / size : 0;
		const contiguous = k && size > 0 ? (100 * k.contiguousBytes) / size : 0;
		const peers = s?.peers;
		const errors = [s?.storageError, s?.swarmError, s?.phase === "error" ? s.message : null].filter((e): e is string => !!e);
		return {
			percent: k ? formatPercentFixed(percent, complete) : UNKNOWN,
			pieces: k ? `${k.verifiedPieces} / ${pieces}` : `${UNKNOWN} / ${UNKNOWN}`,
			sizes: `${k ? formatBytesFixed(k.verifiedBytes) : UNKNOWN} of ${formatBytesFixed(size)}`,
			eta: complete ? "complete" : `ETA ${k && k.phase === "recovering" && k.etaSeconds !== null ? formatEtaFixed(k.etaSeconds) : UNKNOWN}`,
			playable: k ? formatBytesFixed(k.contiguousBytes) : UNKNOWN,
			playablePercent: k ? formatPercentFixed(contiguous, complete) : UNKNOWN,
			peerFields: [
				`Peers: ${peers ? peers.active : UNKNOWN} fetching (${peers ? peers.connections : UNKNOWN} connections)`,
				`${peers ? peers.reachable : UNKNOWN} reachable`,
				`${peers ? peers.seeds : UNKNOWN} seeds`,
				`${peers ? peers.known || seeders : UNKNOWN} known`,
				`${peers ? peers.backedOff : UNKNOWN} resting`,
				`${peers ? peers.banned : UNKNOWN} banned`,
			],
			windowBytes: s && s.windowBytes > 0 ? formatBytesFixed(s.windowBytes) : UNKNOWN,
			// The video's own bitrate; the engine's (`data-bitrate`) is the effective one, times the speed.
			videoRate: videoBitrate !== null ? mbits(videoBitrate) : UNKNOWN,
			neededRate: videoBitrate !== null && playbackRate !== 1 ? `needed ${mbits(effectiveBitrate(videoBitrate, playbackRate))} Mbit/s at ${formatRate(playbackRate)}×` : null,
			requestFields: [
				`${s ? s.activeRequests : UNKNOWN} requests in flight`,
				`${s ? s.requests : UNKNOWN} worker requests`,
				`${s ? s.hashFailures : UNKNOWN} failed checks`,
				// "Not saved" is hidden while a storage error says why.
				...(s?.storage === "memory" ? (s.storageError ? [] : ["not saved"]) : [s?.storage === "opfs" ? "on disk" : UNKNOWN]),
			],
			errors,
			storageError: s?.storageError ?? null,
			status: busy ? `${textSnapshot?.message ?? "Starting"}…` : null,
		};
	});

	/** Bytes/s as Mbit/s, one decimal. */
	function mbits(bytesPerSecond: number): string {
		return ((bytesPerSecond * 8) / 1e6).toFixed(1);
	}

	/** `localStorage.setItem("mw-debug", "1")` logs every worker request. */
	function debugLogger(): ((line: string) => void) | undefined {
		try {
			return localStorage.getItem("mw-debug") === "1" ? (line) => console.debug(`[recovery] ${line}`) : undefined;
		} catch {
			return undefined;
		}
	}

	// `file`, `magnet` and `infoHash` are fixed for this component's
	// lifetime: the parent re-mounts it when they change. The engine exists
	// before the player mounts: the player reads the file from it.
	const { engine, recorder } = createEngine();
	const subtitles = subtitleSources();

	/** The torrent's subtitle files for this video, each recovered when picked. */
	function subtitleSources(): SubtitleSource[] {
		return subtitleFilesFor(file, allFiles, files.length).map((s) => ({
			name: s.file.path.split("/").at(-1) ?? s.file.path,
			label: s.label,
			language: s.language,
			load: (signal) => {
				if (!session || !knownMeta) return Promise.reject(new Error("No torrent session"));
				return recoverFile({ infoHash, magnet, file: s.file, session, meta: knownMeta, signal });
			},
		}));
	}

	function createEngine() {
		const recorder = diagnostics.recovery({ infoHash, path: file.path, fileSize: file.size, videos: files.length });
		const engine: RecoveryEngine = new RecoveryEngine({
			infoHash,
			magnet,
			file: { index: fileIndex, path: file.path, offset: file.offset, size: file.size },
			session: session ?? undefined,
			knownMeta: knownMeta ?? undefined,
			onSnapshot: (s) => {
				snapshot = s;
				refreshText(s, healthOf(s));
				playhead = engine.stream.lastRead;
				available = recoveredRanges(s);
				recorder.sample(s);
			},
			debug: debugLogger(),
			observer: recorder,
		});
		return { engine, recorder };
	}

	/** Playback position: kept in the session memory at most this often (M3-04). */
	const POSITION_SAVE_MS = 5_000;
	/** Where the first play starts: the position kept from last time. */
	let resumeMs = $state(0);
	let position = { ms: -1, durationMs: 0 };
	let positionSavedAt = 0;
	let positionSaved = -1;

	function onTime(ms: number, durationMs: number) {
		position = { ms, durationMs };
		if (Date.now() - positionSavedAt >= POSITION_SAVE_MS) savePosition();
	}

	function savePosition() {
		const { ms, durationMs } = position;
		if (ms < 0 || durationMs <= 0 || Math.abs(ms - positionSaved) < 1000) return;
		positionSavedAt = Date.now();
		positionSaved = ms;
		void sessionMemory()
			.then((memory) => memory?.rememberPosition(infoHash, fileIndex, ms, durationMs))
			.catch(() => {});
	}

	/**
	 * Where the streaming service worker serves this file (M3-05): the
	 * native player's source and the download link. Null: not served (no
	 * worker in control, as after a hard reload): libmedia plays, and the
	 * download reads the pieces itself.
	 */
	let served: string | null = $state(null);
	/** The player waits for that answer (a moment on the first visit). */
	let playerReady = $state(false);
	/** MP4 and WebM the browser plays itself go to the native <video>. */
	const nativeUrl = $derived(served && nativeCandidate(baseName) ? served : null);

	/** The video's average bitrate (B/s), once the player read the container; null: not known yet. */
	let videoBitrate: number | null = $state(null);
	/**
	 * The playback speed the player is at (1 to 3, kept for the browser
	 * session). The speed tag (U3-03, UX-03) reads it: the rate needed is
	 * the video's bitrate times this.
	 */
	let playbackRate = $state(1);

	/**
	 * What the player reports goes to the diagnostics; once it has read
	 * the container, the bitrate playback consumes (the video's average
	 * bitrate times the playback speed) goes to the recovery (the picker's
	 * window in bytes, the threshold for another socket).
	 */
	function onPlayerEvent(event: PlayerEvent) {
		if (event.type === "loaded") {
			videoBitrate = averageBitrate(file.size, event.durationMs);
			sendBitrate();
		}
		recorder.playback(event);
	}

	/** A new playback speed: the effective bitrate changes with it. */
	function onRate(rate: number) {
		playbackRate = rate;
		sendBitrate();
	}

	function sendBitrate() {
		// The engine ignores a bitrate past its bounds: at 3× a huge one still counts, at the most it takes.
		if (videoBitrate !== null) engine.setBitrate(Math.min(MAX_BITRATE, effectiveBitrate(videoBitrate, playbackRate)));
	}

	function downloadBytes(): ReadableStream<Uint8Array> {
		const bytes = engine.fileBytes();
		if (!bytes) throw new Error("The video isn't fully recovered yet");
		return bytes;
	}

	/** The player's download control: enabled once the whole file is recovered (verified). */
	const download: PlayerDownload = $derived({
		state: snapshot?.phase === "complete" ? "ready" : "pending",
		// Never "100 %" before the last piece is verified.
		percent: Math.min(99, Math.floor(percent)),
		href: served,
		size: file.size,
		open: downloadBytes,
	});

	onMount(() => {
		// OQ-13 (revised): "Save partial video chunks" as the video opens decides
		// for it until it closes. Off, its torrent's pieces are scratch space,
		// deleted once no video of it is open in this page (nor another tab).
		// The recovery starts once the torrent's lock is held.
		const hold = holdTorrent(infoHash, { ephemeral: !readPreference("savePieces") });
		let unserve: (() => void) | undefined;
		let gone = false;
		void hold.ready.then(({ ephemeral }) => {
			if (!gone) void engine.start({ ephemeral });
		});
		void streamWorkerReady().then((ok) => {
			if (gone) return;
			if (ok) {
				// Served only while this page has the file open.
				unserve = serveFile(infoHash, fileIndex, engine.stream, baseName);
				served = streamUrl(infoHash, fileIndex);
			}
			playerReady = true;
		});
		void sessionMemory()
			.then((memory) => memory?.position(infoHash, fileIndex))
			.then((kept) => (resumeMs = resumePoint(kept)))
			.catch(() => {});
		// The tab may never come back: keep where playback is. Leaving for good
		// (not into the back/forward cache) closes the video: the recovery stops
		// so the engine worker lets go of the files, and the torrent goes if it
		// is ephemeral (what this page can't finish, the next start sweeps).
		const onHide = (event: PageTransitionEvent) => {
			savePosition();
			if (event.persisted) return;
			gone = true;
			unmounted = true;
			engine.stop();
			hold.release({ unloading: true });
		};
		window.addEventListener("pagehide", onHide);
		return () => {
			gone = true;
			unmounted = true;
			unserve?.();
			window.removeEventListener("pagehide", onHide);
			savePosition();
			engine.stop();
			clearTimeout(textTimer);
			hold.release();
			recorder.end();
		};
	});
</script>

{#snippet fields(items: string[])}
	<!-- Fields joined by "·": a line only breaks between fields, never inside one. -->
	{#each items as item, i (i)}
		{#if i > 0}&nbsp;·{" "}{/if}<span class="whitespace-nowrap">{item}</span>
	{/each}
{/snippet}

<PageShell>
	{#snippet actions()}
		<Button variant="outline" size="icon-sm" onclick={onHome} aria-label="Home" title="Home">
			<HouseIcon />
		</Button>
		{#if files.length > 1}
			<Button variant="outline" size="sm" onclick={openPicker} aria-label={`Other videos (${files.length})`}>
				<ListVideoIcon />
				<span class="max-sm:sr-only">Other videos</span>
				<span class="text-muted-foreground tabular-nums">{files.length}</span>
			</Button>
		{/if}
	{/snippet}

	<!-- On wider screens the title gets some room from the top bar. -->
	<div class="text-center md:mt-6">
		<!-- Always three lines: the folders line keeps its height when there are none. -->
		<p class="text-sm text-muted-foreground">{#if folders}<FileName name={folders} />{:else}&nbsp;{/if}</p>
		<p class="text-lg font-medium"><FileName name={baseName} /></p>
		<p class="text-sm text-muted-foreground tabular-nums">
			{formatBytes(file.size)} ·
			{#if snapshot && snapshot.states.length > 0}
				{snapshot.states.length} pieces of {formatBytes(snapshot.pieceLength)}
			{:else}
				{UNKNOWN} pieces of {UNKNOWN}
			{/if}
		</p>
	</div>

	{#if playerReady}
		<VideoPlayer
			source={engine.stream}
			url={nativeUrl}
			name={baseName}
			{available}
			{subtitles}
			startMs={resumeMs}
			{download}
			{onTime}
			{onRate}
			onEvent={onPlayerEvent}
			onCast={(event) => diagnostics.cast(event)}
		/>
	{:else}
		<div class="aspect-video w-full rounded-lg bg-black"></div>
	{/if}

	<div class="mx-auto flex w-full max-w-3xl flex-col gap-5">
		<!--
			The progress block (design §5.4): fixed height from start to complete,
			every line always rendered, `—` for what isn't known yet. The text
			comes from `view` (refreshed about once a second); the piece map is live.
		-->
		<div class="flex flex-col gap-5" data-testid="progress-block">
			<div class="flex flex-col gap-1 text-center">
				<!-- On the same line, to the right (on mobile always under the percent, centred): the speed tag (U3-03). -->
				<div class="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 max-sm:flex-col" data-testid="progress-headline">
					<p class="text-2xl font-semibold tabular-nums">
						{view.percent}&nbsp;%
						<span class="text-sm font-normal text-muted-foreground">recovered</span>
					</p>
					<SpeedTag health={textHealth} swarm={textSnapshot?.phase === "recovering" ? textSnapshot.health : null} {playbackRate} />
				</div>
				<!-- On mobile the line drops the word "pieces" (design §5.4) and fits on one line. -->
				<p class="text-sm text-muted-foreground tabular-nums">
					<span class="whitespace-nowrap">{view.pieces}<span class="max-sm:hidden">&nbsp;pieces</span></span>&nbsp;·{" "}
					<span class="whitespace-nowrap">{view.sizes}</span>&nbsp;·{" "}
					<span class="whitespace-nowrap">{view.eta}</span>
				</p>
				<p class="text-sm text-muted-foreground tabular-nums">
					Playable from the start: {view.playable} ({view.playablePercent}&nbsp;%)
				</p>
			</div>

			<!-- Its natural height once the piece count is known (a min-height until then). -->
			{#if snapshot && snapshot.states.length > 0}
				<PieceMap {snapshot} />
			{:else}
				<div class="h-24"></div>
			{/if}

			<ul class="flex flex-wrap justify-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
				{#each LEGEND as item (item.state)}
					<li class="flex items-center gap-1.5">
						<span class="inline-block size-2.5 rounded-[2px]" style:background-color={colors.pieces[item.state]}></span>
						{item.label}
					</li>
				{/each}
				<!-- These two are drawn only on the timeline. -->
				{#if SHOW_PIECE_STRIP}
					<li class="flex items-center gap-1.5">
						<span class="inline-block h-2.5 w-0.5" style:background-color={colors.cursor}></span>
						Recovery front
					</li>
				{/if}
				{#if SHOW_PIECE_STRIP && playhead >= 0}
					<li class="flex items-center gap-1.5">
						<span class="inline-block h-2.5 w-1 border border-black bg-white outline outline-foreground/20"></span>
						Playback reads here
					</li>
				{/if}
			</ul>

			<div class="flex flex-col gap-1 text-center text-xs text-muted-foreground tabular-nums">
				<p class="max-md:min-h-[2lh]">
					{@render fields(view.peerFields)}
				</p>
				<!--
					`data-bitrate`: what the engine was given (the video's bitrate times the speed).
					The "needed" field only from `sm` up (on mobile the speed tag's detail has it): the line never wraps.
				-->
				<p data-testid="playback-window" data-window-bytes={textSnapshot?.windowBytes ?? 0} data-bitrate={textSnapshot?.bitrate ?? 0}>
					{@render fields([`Playback window ${view.windowBytes}`, `video ${view.videoRate} Mbit/s`])}{#if view.neededRate}<span class="max-sm:hidden">&nbsp;·{" "}<span class="whitespace-nowrap">{view.neededRate}</span></span>{/if}
				</p>
				<p class="max-md:min-h-[2lh]">
					{@render fields(view.requestFields)}
				</p>
				<!-- The last line is reserved: the status while busy, or the errors (they replace no other line). -->
				<p
					class="flex min-h-4 min-w-0 items-center justify-center gap-1.5"
					class:text-destructive={view.errors.length > 0}
					title={view.errors.length > 0 ? view.errors.join(" · ") : undefined}
				>
					{#if view.errors.length > 0}
						<!-- One line, whatever the message: the full text is in the title. -->
						{#if view.storageError}<span class="truncate" data-testid="storage-error">{view.storageError}</span>{/if}
						{#each view.errors.filter((e) => e !== view.storageError) as error (error)}
							<span class="truncate">{error}</span>
						{/each}
					{:else if view.status}
						<LoaderCircleIcon class="size-4 shrink-0 animate-spin" />
						<span class="truncate">{view.status}</span>
					{:else}
						&nbsp;
					{/if}
				</p>
			</div>
		</div>
	</div>

	{#snippet footer()}
		{#if SHOW_PIECE_STRIP && snapshot && snapshot.states.length > 0}
			<div class="sticky bottom-0 w-full bg-background/80 border-t px-4 pt-2 pb-4 backdrop-blur">
				<div class="mx-auto flex max-w-3xl flex-col gap-1">
					<PieceStrip {snapshot} {playhead} onSeek={(byte) => engine.seek(byte)} />
					<div class="flex justify-between text-[11px] text-muted-foreground tabular-nums">
						<span>0</span>
						<span>Click to move the recovery front</span>
						<span>{formatBytes(snapshot.fileSize)}</span>
					</div>
				</div>
			</div>
		{/if}
	{/snippet}
</PageShell>

<dialog
	bind:this={picker}
	onclose={() => (pickerOpen = false)}
	onclick={(e) => e.target === picker && picker.close()}
	aria-label="Choose another video"
	class="bg-background text-foreground m-auto w-[min(42rem,calc(100vw-2rem))] max-w-none rounded-lg border p-0 backdrop:bg-black/50"
>
	<div class="flex max-h-[85dvh] flex-col">
		<div class="flex items-start gap-2 border-b p-4">
			<div class="min-w-0 flex-1">
				<h2 class="text-lg font-medium">Choose another video</h2>
				<p class="text-muted-foreground text-sm"><FileName name={torrentName} /></p>
			</div>
			<Button variant="ghost" size="icon-sm" aria-label="Close" onclick={() => picker?.close()}>
				<XIcon />
			</Button>
		</div>
		<div class="overflow-y-auto px-4 pb-4">
			{#if pickerOpen}
				<div class="pt-4">
					<FileTree {files} current={fileIndex} {saved} sticky onSelect={pick} />
				</div>
			{/if}
		</div>
	</div>
</dialog>
