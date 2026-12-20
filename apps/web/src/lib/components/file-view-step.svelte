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
		files: { file: TorrentFile; index: number }[];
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
	let textSnapshot: EngineSnapshot | null = $state.raw(null);
	let textHealth: StreamHealth | null = $state.raw(null);
	let liveHealth: StreamHealth | null = null;
	const TEXT_REFRESH_MS = 1000;
	let textShownAt = 0;
	let textTimer: ReturnType<typeof setTimeout> | undefined;
	let textPending: { snapshot: EngineSnapshot; health: StreamHealth } | null = null;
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

	const view = $derived.by(() => {
		const s = textSnapshot;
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
			videoRate: videoBitrate !== null ? mbits(videoBitrate) : UNKNOWN,
			neededRate: videoBitrate !== null && playbackRate !== 1 ? `needed ${mbits(effectiveBitrate(videoBitrate, playbackRate))} Mbit/s at ${formatRate(playbackRate)}×` : null,
			requestFields: [
				`${s ? s.activeRequests : UNKNOWN} requests in flight`,
				`${s ? s.requests : UNKNOWN} worker requests`,
				`${s ? s.hashFailures : UNKNOWN} failed checks`,
				...(s?.storage === "memory" ? (s.storageError ? [] : ["not saved"]) : [s?.storage === "opfs" ? "on disk" : UNKNOWN]),
			],
			errors,
			storageError: s?.storageError ?? null,
			status: busy ? `${textSnapshot?.message ?? "Starting"}…` : null,
		};
	});

	function mbits(bytesPerSecond: number): string {
		return ((bytesPerSecond * 8) / 1e6).toFixed(1);
	}

	function debugLogger(): ((line: string) => void) | undefined {
		try {
			return localStorage.getItem("mw-debug") === "1" ? (line) => console.debug(`[recovery] ${line}`) : undefined;
		} catch {
			return undefined;
		}
	}

	const { engine, recorder } = createEngine();
	const subtitles = subtitleSources();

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

	const POSITION_SAVE_MS = 5_000;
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

	let served: string | null = $state(null);
	let playerReady = $state(false);
	const nativeUrl = $derived(served && nativeCandidate(baseName) ? served : null);

	let videoBitrate: number | null = $state(null);
	let playbackRate = $state(1);

	function onPlayerEvent(event: PlayerEvent) {
		if (event.type === "loaded") {
			videoBitrate = averageBitrate(file.size, event.durationMs);
			sendBitrate();
		}
		recorder.playback(event);
	}

	function onRate(rate: number) {
		playbackRate = rate;
		sendBitrate();
	}

	function sendBitrate() {
		if (videoBitrate !== null) engine.setBitrate(Math.min(MAX_BITRATE, effectiveBitrate(videoBitrate, playbackRate)));
	}

	function downloadBytes(): ReadableStream<Uint8Array> {
		const bytes = engine.fileBytes();
		if (!bytes) throw new Error("The video isn't fully recovered yet");
		return bytes;
	}

	const download: PlayerDownload = $derived({
		state: snapshot?.phase === "complete" ? "ready" : "pending",
		percent: Math.min(99, Math.floor(percent)),
		href: served,
		size: file.size,
		open: downloadBytes,
	});

	onMount(() => {
		const hold = holdTorrent(infoHash, { ephemeral: !readPreference("savePieces") });
		let unserve: (() => void) | undefined;
		let gone = false;
		void hold.ready.then(({ ephemeral }) => {
			if (!gone) void engine.start({ ephemeral });
		});
		void streamWorkerReady().then((ok) => {
			if (gone) return;
			if (ok) {
				unserve = serveFile(infoHash, fileIndex, engine.stream, baseName);
				served = streamUrl(infoHash, fileIndex);
			}
			playerReady = true;
		});
		void sessionMemory()
			.then((memory) => memory?.position(infoHash, fileIndex))
			.then((kept) => (resumeMs = resumePoint(kept)))
			.catch(() => {});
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

	<div class="text-center md:mt-6">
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
		<div class="flex flex-col gap-5" data-testid="progress-block">
			<div class="flex flex-col gap-1 text-center">
				<div class="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 max-sm:flex-col" data-testid="progress-headline">
					<p class="text-2xl font-semibold tabular-nums">
						{view.percent}&nbsp;%
						<span class="text-sm font-normal text-muted-foreground">recovered</span>
					</p>
					<SpeedTag health={textHealth} swarm={textSnapshot?.phase === "recovering" ? textSnapshot.health : null} {playbackRate} />
				</div>
				<p class="text-sm text-muted-foreground tabular-nums">
					<span class="whitespace-nowrap">{view.pieces}<span class="max-sm:hidden">&nbsp;pieces</span></span>&nbsp;·{" "}
					<span class="whitespace-nowrap">{view.sizes}</span>&nbsp;·{" "}
					<span class="whitespace-nowrap">{view.eta}</span>
				</p>
				<p class="text-sm text-muted-foreground tabular-nums">
					Playable from the start: {view.playable} ({view.playablePercent}&nbsp;%)
				</p>
			</div>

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
				<p data-testid="playback-window" data-window-bytes={textSnapshot?.windowBytes ?? 0} data-bitrate={textSnapshot?.bitrate ?? 0}>
					{@render fields([`Playback window ${view.windowBytes}`, `video ${view.videoRate} Mbit/s`])}{#if view.neededRate}<span class="max-sm:hidden">&nbsp;·{" "}<span class="whitespace-nowrap">{view.neededRate}</span></span>{/if}
				</p>
				<p class="max-md:min-h-[2lh]">
					{@render fields(view.requestFields)}
				</p>
				<p
					class="flex min-h-4 min-w-0 items-center justify-center gap-1.5"
					class:text-destructive={view.errors.length > 0}
					title={view.errors.length > 0 ? view.errors.join(" · ") : undefined}
				>
					{#if view.errors.length > 0}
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
