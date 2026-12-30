<script lang="ts" module>
	let castKeys = 0;
</script>

<script lang="ts">
	import { onDestroy, onMount, tick } from "svelte";
	import { MediaQuery } from "svelte/reactivity";
	import PlayIcon from "@lucide/svelte/icons/play";
	import PauseIcon from "@lucide/svelte/icons/pause";
	import RotateCcwIcon from "@lucide/svelte/icons/rotate-ccw";
	import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
	import Volume2Icon from "@lucide/svelte/icons/volume-2";
	import VolumeXIcon from "@lucide/svelte/icons/volume-x";
	import MaximizeIcon from "@lucide/svelte/icons/maximize";
	import MinimizeIcon from "@lucide/svelte/icons/minimize";
	import CaptionsIcon from "@lucide/svelte/icons/captions";
	import CaptionsOffIcon from "@lucide/svelte/icons/captions-off";
	import AudioLinesIcon from "@lucide/svelte/icons/audio-lines";
	import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
	import CircleAlertIcon from "@lucide/svelte/icons/circle-alert";
	import SettingsIcon from "@lucide/svelte/icons/settings";
	import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
	import { mergeProps } from "bits-ui";
	import * as DropdownMenu from "$lib/components/ui/dropdown-menu/index.js";
	import * as Tooltip from "$lib/components/ui/tooltip/index.js";
	import { Slider } from "$lib/components/ui/slider/index.js";
	import DownloadButton, { type PlayerDownload } from "$lib/components/download-button.svelte";
	import PlaybackSpeed, { panelHeader } from "$lib/components/playback-speed.svelte";
	import FramePill from "$lib/components/frame-pill.svelte";
	import CastButton from "$lib/cast/cast-button.svelte";
	import CastOverlay from "$lib/cast/cast-overlay.svelte";
	import { createCastAdapter } from "$lib/cast/adapter";
	import { audioChoiceOf } from "$lib/cast/audio";
	import { createCastController, type CastController, type CastDiagEvent } from "$lib/cast/controller";
	import { canCast } from "$lib/cast/format";
	import { initialState, type CastState } from "$lib/cast/machine";
	import { normalizeAppId } from "$lib/cast/sdk";
	import { castTestHook } from "$lib/cast/test-hook";
	import { castView, VOLUME_NOTE } from "$lib/cast/view";
	import { VideoPlayer, type MediaPlayer, type PlayerEvent, type PlayerState } from "./player";
	import { NativePlayer, nativeCandidate } from "./native";
	import { extensionOf, nativePlayable, type MediaCodecs } from "./codecs";
	import { probeCodecs } from "./probe";
	import type { ByteSource, SubtitleSource } from "./source";
	import { formatTime } from "./time";
	import { cantPlayReason, undecodableNotice } from "./errors";
	import { formatRate, loadRate, normalizeRate, rateForKey, saveRate } from "./speed";
	import { DEFAULT_VOLUME, loadVolume, saveVolume } from "./volume";
	import { ScreenWakeLock } from "./wake-lock";

	let {
		source,
		url = null,
		name,
		available = [],
		subtitles = [],
		startMs = 0,
		download = null,
		onEvent,
		onTime,
		onRate,
		onCast,
	}: {
		source: ByteSource;
		url?: string | null;
		name: string;
		available?: readonly (readonly [number, number])[];
		subtitles?: SubtitleSource[];
		startMs?: number;
		download?: PlayerDownload | null;
		onEvent?: (event: PlayerEvent) => void;
		onTime?: (ms: number, durationMs: number) => void;
		onRate?: (rate: number) => void;
		onCast?: (event: CastDiagEvent) => void;
	} = $props();

	const SKIP_MS = 10_000;
	const uid = $props.id();
	const audioNoteId = `${uid}-cast-audio-note`;
	const HIDE_CONTROLS_MS = 2_500;

	let frame: HTMLDivElement | undefined = $state();
	let stage: HTMLDivElement | undefined = $state();
	let player: MediaPlayer | null = null;
	let s: PlayerState | null = $state.raw(null);
	let pressed = $state(false);
	let fullscreen = $state(false);
	let active = $state(true);
	let settingsOpen = $state(false);
	let castOpen = $state(false);
	let audioOpen = $state(false);
	let subtitlesOpen = $state(false);
	let overControls = $state(false);
	let dragging: number | null = $state(null);
	let hover: number | null = $state(null);
	let bar: HTMLDivElement | undefined = $state();
	let hideTimer: ReturnType<typeof setTimeout> | undefined;
	let chosen: "native" | "libmedia" | null = $state(null);
	let holds: string[] = $state([]);
	let lastPointer = "mouse";
	let wantedRate = 1;
	let wantedVolume = DEFAULT_VOLUME;
	let rate = $state(1);
	let speedOpen = $state(false);
	type SettingsPanel = "speed" | "subtitles" | "audio";
	let settingsPanel: SettingsPanel | null = $state(null);
	let settingsContent: HTMLElement | null = $state(null);
	let speedContent: HTMLElement | null = $state(null);
	const narrow = new MediaQuery("(max-width: 639.98px)");
	const settingsInFrame = $derived(!narrow.current || fullscreen);
	let volumeSlider: HTMLElement | null = $state(null);

	let cast: CastController | null = null;
	let castState: CastState = $state.raw(initialState());
	const castUi = $derived(castView(castState));
	const remote = $derived(castUi.remote);

	const duration = $derived(remote && castState.ctx.duration ? castState.ctx.duration : (s?.durationMs ?? 0));
	const position = $derived(remote ? castState.ctx.position : (s?.currentMs ?? 0));
	const shown = $derived(dragging ?? (duration > 0 ? Math.min(position / duration, 1) : 0));
	const playing = $derived(remote ? castState.ctx.playing : s?.status === "playing");

	// The screen stays awake while the video plays on this page; casting, paused, ended or failed let it sleep.
	const wakeLock = new ScreenWakeLock();
	$effect(() => wakeLock.set(!remote && s?.status === "playing"));
	onDestroy(() => wakeLock.dispose());
	const shownRate = $derived(remote ? castState.ctx.rate : rate);
	const busy = $derived(
		!remote && ((pressed && !s) || (s?.status === "loading" && pressed) || (playing && s?.waiting) || (pressed && s?.status === "ready")),
	);
	const testSound = castTestHook()?.soundPill;
	const askSound = $derived(((s?.needsGesture ?? false) || (testSound?.() ?? false)) && playing && !remote);
	let volumeTip: "mute" | "slider" | null = $state(null);
	$effect(() => {
		if (!remote || !showControls) volumeTip = null;
	});
	$effect(() => {
		if (!narrow.current) return;
		audioOpen = false;
		subtitlesOpen = false;
		volumeTip = null;
	});
	const menuOpen = $derived(settingsOpen || castOpen || (!narrow.current && (audioOpen || subtitlesOpen)));
	const showControls = $derived(remote || !playing || active || overControls || menuOpen || dragging !== null);
	let barHeight = $state(0);
	const cueLift = $derived(showControls && barHeight > 0 ? Math.max(0, barHeight - 24) : 0);
	const readingHeader = $derived(!remote && !pressed && (!s || s.status === "loading"));
	const notice = $derived(!remote && showControls && s && s.status !== "loading" && s.status !== "error" ? undecodableNotice(s.undecodable) : null);
	const volume = $derived(s?.muted ? 0 : (s?.volume ?? 1));

	$effect(() => {
		const thumb = volumeSlider?.querySelector('[role="slider"]');
		if (!thumb) return;
		thumb.setAttribute("aria-label", "Volume");
		thumb.setAttribute("aria-valuetext", `${Math.round(volume * 100)} %`);
		if (remote) thumb.setAttribute("aria-disabled", "true");
		else thumb.removeAttribute("aria-disabled");
	});

	function setVolume(v: number) {
		if (remote) {
			volumeTip = "slider";
			return;
		}
		player?.setMuted(v === 0);
		player?.setVolume(v);
		if (v > 0) {
			wantedVolume = v;
			saveVolume(v);
		}
	}

	onMount(() => {
		const container = stage;
		if (!container) return;
		const probing = new AbortController();
		wantedRate = loadRate();
		wantedVolume = loadVolume();
		followRate(wantedRate);
		const castKey = `file-${++castKeys}`;
		const hook = castTestHook();
		const castEnabled = hook !== null || normalizeAppId(import.meta.env.PUBLIC_CAST_APP_ID) !== null;
		const controller = createCastController({
			host: { pauseLocal, resumeLocal },
			createAdapter: hook ? hook.createAdapter : () => createCastAdapter(),
			config: hook?.config,
			onDiagnostics: (event) => onCast?.(event),
		});
		cast = controller;
		const unwatch = controller.subscribe((next) => {
			castState = next;
			if (castView(next).remote && next.ctx.duration) onTime?.(next.ctx.position, next.ctx.duration);
		});
		controller.setFile({ key: castKey, format: null, source });
		void choose(probing.signal).then(
			({ native, codecs }) => {
				if (probing.signal.aborted) return;
				player = makePlayer(container, native ? url : null, codecs);
				if (startMs > 0) player.resumeAt(startMs);
				if (pressed) void player.play();
				if (castEnabled) {
					const verdict = canCast({ ext: extensionOf(name) });
					if (verdict.cast) controller.setFile({ key: castKey, format: verdict.format, source });
				}
			},
			() => {},
		);
		const onFullscreen = () => (fullscreen = document.fullscreenElement === frame);
		document.addEventListener("fullscreenchange", onFullscreen);
		return () => {
			probing.abort();
			clearTimeout(hideTimer);
			document.removeEventListener("fullscreenchange", onFullscreen);
			unwatch();
			controller.dispose();
			cast = null;
			void player?.destroy();
			player = null;
		};
	});

	function pauseLocal(): void {
		if (pressed && (s?.status === "ready" || s?.status === "loading")) pause();
		else void player?.pause();
	}

	function resumeLocal(command: { at: number; play: boolean; file: "current" | "previous" }): void {
		if (!player || command.file !== "current") return;
		const status = s?.status;
		const at = Math.max(0, command.at);
		if (!status || status === "loading" || (!pressed && status === "ready")) player.resumeAt(at);
		if (status && status !== "loading") {
			const seeking = player.seek(at);
			if (status === "ended" && !command.play) {
				const from = player;
				void seeking.then(() => (player === from ? from.pause() : undefined));
			}
		}
		if (command.play) play();
	}

	function startCast(): void {
		const status = s?.status;
		const started = pressed || status === "playing" || status === "paused";
		const at = status === "ended" ? 0 : started || startMs <= 0 || (s?.currentMs ?? 0) > 0 ? (s?.currentMs ?? 0) : startMs;
		const wants = status === "playing" || (pressed && (status === "ready" || status === "loading"));
		cast?.send({ type: "cast", at: Math.max(0, at), playing: wants, rate, audio: audioOf(s?.audioId) });
	}

	function audioOf(id: number | undefined) {
		return audioChoiceOf(s?.audioTracks.find((t) => t.id === id));
	}

	function selectAudio(id: number) {
		void player?.selectAudio(id);
		if (remote) cast?.send({ type: "audio", audio: audioOf(id) });
	}

	async function choose(signal: AbortSignal): Promise<{ native: boolean; codecs: MediaCodecs | null }> {
		if (!url || !nativeCandidate(name)) return { native: false, codecs: null };
		const codecs = await probeCodecs(source, extensionOf(name), signal).catch(() => null);
		if (!codecs) return { native: false, codecs: null };
		const canPlay = (type: string) => document.createElement("video").canPlayType(type);
		return { native: nativePlayable(codecs, canPlay).native, codecs };
	}

	function report(event: PlayerEvent) {
		if (event.type === "buffered") holds = [...holds.slice(-19), `${event.kind}:${event.toEnd ? "end" : (event.aheadMs / 1000).toFixed(1)}`];
		onEvent?.(event);
	}

	function onChange(next: PlayerState) {
		s = next;
		followRate(next.rate);
		if (!remote && (next.status === "playing" || next.status === "paused" || next.status === "ended")) onTime?.(next.currentMs, next.durationMs);
	}

	function makePlayer(container: HTMLDivElement, nativeUrl: string | null, codecs: MediaCodecs | null = null): MediaPlayer {
		chosen = nativeUrl ? "native" : "libmedia";
		if (!nativeUrl) {
			const libmedia = new VideoPlayer({ container, source, name, subtitles, onChange, onEvent: report });
			libmedia.setRate(wantedRate);
			libmedia.setVolume(wantedVolume);
			return libmedia;
		}
		const native: NativePlayer = new NativePlayer({
			container,
			url: nativeUrl,
			source,
			name,
			subtitles,
			codecs: codecs ? { video: codecs.video[0] ?? null, audio: codecs.audio[0] ?? null } : undefined,
			onChange,
			onEvent: report,
			onUnsupported: (_reason, atMs) => {
				if (player !== native) return;
				const at = atMs > 0 ? atMs : native.current.currentMs;
				void native.destroy();
				const next = makePlayer(container, null);
				player = next;
				if (at > 0 || startMs > 0) next.resumeAt(at > 0 ? at : startMs);
				if (pressed) void next.play();
			},
		});
		native.setRate(wantedRate);
		native.setVolume(wantedVolume);
		return native;
	}

	$effect(() => {
		const at = startMs;
		if (at > 0) player?.resumeAt(at);
	});

	function play() {
		pressed = true;
		void player?.play();
	}

	function pause(): void {
		void player?.pause();
		pressed = false;
	}

	function setRate(next: number) {
		const r = normalizeRate(next);
		wantedRate = r;
		saveRate(r);
		if (player) player.setRate(r);
		else followRate(r);
		if (remote) cast?.send({ type: "rate", rate: r });
	}

	function followRate(next: number) {
		if (next === rate) return;
		rate = next;
		onRate?.(next);
	}

	function subtitleValue(st: PlayerState): string {
		return st.subtitleTracks.find((t) => t.key === st.subtitle)?.label ?? "Off";
	}

	function audioValue(st: PlayerState): string {
		return st.audioTracks.find((t) => t.id === st.audioId)?.label ?? "—";
	}

	async function openPanel(panel: SettingsPanel) {
		settingsPanel = panel;
		await tick();
		const into =
			panel === "speed"
				? settingsContent?.querySelector<HTMLElement>('[role="slider"]')
				: (settingsContent?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]') ??
					settingsContent?.querySelector<HTMLElement>('[role="menuitemradio"]'));
		into?.focus();
	}

	async function closePanel() {
		const from = settingsPanel ?? "speed";
		settingsPanel = null;
		speedOpen = false;
		await tick();
		settingsContent?.querySelector<HTMLElement>(`[data-settings-row="${from}"]`)?.focus();
	}

	function onPicture() {
		if (lastPointer === "touch" && !showControls) poke();
		else toggle();
	}

	function toggle() {
		if (remote) {
			cast?.send({ type: castState.ctx.playing ? "pause" : "play" });
			return;
		}
		if (!player || !s || s.status === "error") return;
		if (s.status === "playing") void player.pause();
		else if (pressed && (s.status === "ready" || s.status === "loading")) pause();
		else play();
	}

	function seekTo(ms: number) {
		if (remote) {
			cast?.send({ type: "seek", at: Math.max(0, duration > 0 ? Math.min(ms, duration) : ms) });
			return;
		}
		if (!player || !s || duration <= 0) return;
		const first = s.status === "ready" && !pressed;
		if (s.status === "ended") pressed = true;
		void player.seek(Math.max(0, Math.min(ms, duration)));
		if (first) play();
	}

	function toggleFullscreen() {
		if (!frame) return;
		if (document.fullscreenElement) void document.exitFullscreen();
		else void frame.requestFullscreen?.().catch(() => {});
	}

	function poke() {
		active = true;
		clearTimeout(hideTimer);
		hideTimer = setTimeout(() => (active = false), HIDE_CONTROLS_MS);
	}

	function fractionAt(e: PointerEvent): number {
		if (!bar) return 0;
		const rect = bar.getBoundingClientRect();
		return Math.min(Math.max((e.clientX - rect.left) / rect.width, 0), 1);
	}

	function onBarDown(e: PointerEvent) {
		if (duration <= 0 || e.button !== 0) return;
		bar?.setPointerCapture(e.pointerId);
		dragging = fractionAt(e);
	}

	function onBarMove(e: PointerEvent) {
		hover = fractionAt(e);
		if (dragging !== null) dragging = hover;
	}

	function onBarUp(e: PointerEvent) {
		if (dragging === null) return;
		const at = fractionAt(e);
		dragging = null;
		seekTo(at * duration);
	}

	function onKey(e: KeyboardEvent) {
		const altGraph = e.getModifierState?.("AltGraph") ?? false;
		if (!s || (s.status === "error" && !remote) || e.metaKey || ((e.ctrlKey || e.altKey) && !altGraph)) return;
		const target = e.target as HTMLElement | null;
		if (target?.closest("input, textarea, select, [contenteditable], dialog, [role=menu], [role=slider]:not([tabindex='-1'])")) return;
		if (document.querySelector("dialog[open]")) return;
		const stepped = rateForKey(e.key, shownRate);
		if (stepped !== null) {
			setRate(stepped);
			e.preventDefault();
			poke();
			return;
		}
		if (e.ctrlKey || e.altKey) return;
		switch (e.key) {
			case " ":
			case "k":
				toggle();
				break;
			case "ArrowLeft":
				seekTo(position - SKIP_MS);
				break;
			case "ArrowRight":
				seekTo(position + SKIP_MS);
				break;
			case "f":
				toggleFullscreen();
				break;
			case "m":
				if (!remote) player?.setMuted(!s.muted);
				break;
			case "c":
				player?.toggleSubtitles();
				break;
			default:
				return;
		}
		e.preventDefault();
		poke();
	}
</script>

<svelte:window onkeydown={onKey} />

{#snippet volumeNote()}
	<Tooltip.Content portalProps={{ to: frame }} collisionBoundary={frame} collisionPadding={8} sideOffset={8} role="tooltip" class="dark">{VOLUME_NOTE}</Tooltip.Content>
{/snippet}

{#snippet audioList(st: PlayerState)}
	{#if castUi.audioNote}
		<p id={audioNoteId} class="text-muted-foreground px-2 pb-1.5 text-xs" data-testid="cast-audio-note">{castUi.audioNote}</p>
	{/if}
	<DropdownMenu.RadioGroup
		aria-label="Audio"
		aria-describedby={castUi.audioNote ? audioNoteId : undefined}
		value={String(st.audioId)}
		onValueChange={(v) => selectAudio(Number(v))}
	>
		{#each st.audioTracks as track (track.id)}
			<DropdownMenu.RadioItem value={String(track.id)} disabled={castUi.audioNote !== null || (!remote && !track.supported)}>
				<span class="min-w-0 flex-1 wrap-anywhere">{track.label}</span>
				<span class="text-muted-foreground shrink-0 text-xs">{track.detail}</span>
			</DropdownMenu.RadioItem>
		{/each}
	</DropdownMenu.RadioGroup>
{/snippet}

{#snippet subtitleList(st: PlayerState)}
	{@const own = st.subtitleTracks.filter((t) => !t.external)}
	{@const files = st.subtitleTracks.filter((t) => t.external)}
	{#if st.subtitlesBlocked}
		<p class="text-muted-foreground px-2 pb-1.5 text-xs">Subtitles can't show until the page is reloaded.</p>
	{/if}
	{#if st.subtitleError}
		<p class="text-destructive px-2 pb-1.5 text-xs wrap-anywhere">{st.subtitleError}</p>
	{/if}
	<DropdownMenu.RadioGroup aria-label="Subtitles" value={st.subtitle ?? "off"} onValueChange={(v) => player?.selectSubtitle(v === "off" ? null : v)}>
		<DropdownMenu.RadioItem value="off">Off</DropdownMenu.RadioItem>
		{#each own as track (track.key)}
			<DropdownMenu.RadioItem value={track.key} disabled={!track.supported}>
				<span class="min-w-0 flex-1 wrap-anywhere">{track.label}</span>
				<span class="text-muted-foreground shrink-0 text-xs">{track.detail}</span>
			</DropdownMenu.RadioItem>
		{/each}
		{#if files.length > 0}
			<DropdownMenu.Separator />
			<DropdownMenu.Label class="text-muted-foreground text-xs font-normal">Subtitle files</DropdownMenu.Label>
			{#each files as track (track.key)}
				<DropdownMenu.RadioItem value={track.key}>
					<span class="min-w-0 flex-1 wrap-anywhere">{track.label}</span>
					{#if st.subtitleLoading === track.key}
						<LoaderCircleIcon class="text-muted-foreground size-4 shrink-0 animate-spin" />
					{:else}
						<span class="text-muted-foreground shrink-0 text-xs">{track.detail}</span>
					{/if}
				</DropdownMenu.RadioItem>
			{/each}
		{/if}
	</DropdownMenu.RadioGroup>
{/snippet}


<div
	bind:this={frame}
	class="player-frame dark group relative w-full overflow-hidden bg-black text-white select-none {fullscreen ? 'h-full' : 'aspect-video rounded-lg'}"
	class:cursor-none={!showControls}
	style:--cue-lift="{cueLift}px"
	style:--bar-lift="{showControls ? barHeight : 0}px"
	data-cast-still={castUi.frame ? "" : undefined}
	role="region"
	aria-label="Video player"
	data-player={chosen}
	data-buffered={holds.join(" ")}
	data-rate={s?.rate}
	data-current-ms={s ? Math.round(s.currentMs) : undefined}
	data-cast={castState.name}
	onpointermove={poke}
	onpointerdown={(e) => {
		lastPointer = e.pointerType;
		// A touch on the controls keeps them up for another while.
		if (e.pointerType !== "mouse" && showControls) poke();
	}}
	onpointerleave={(e) => {
		// Touch pointers "leave" on every lift, before the click: hiding the
		// controls then makes the tap land on the picture instead of the button.
		if (e.pointerType === "mouse") active = false;
	}}
>
	<div bind:this={stage} class="absolute inset-0 [&>canvas]:!h-full [&>canvas]:!w-full [&>video]:h-full [&>video]:w-full"></div>

	<button
		type="button"
		class="absolute inset-0 h-full w-full {showControls ? 'cursor-default' : 'cursor-none'}"
		aria-label={playing ? "Pause" : "Play"}
		onclick={onPicture}
		ondblclick={toggleFullscreen}
		disabled={!remote && (!s || s.status === "error")}
	></button>

	<CastOverlay view={castUi}>
		{#if readingHeader}
			<FramePill icon="spinner">Reading the video's header…</FramePill>
		{/if}
		{#if notice}
			<FramePill icon="alert" data-testid="undecodable">{notice}</FramePill>
		{/if}
		{#if askSound && !s?.undecodable.some((u) => u.kind === "audio")}
			<FramePill onclick={() => void player?.resumeSound()}>
				<VolumeXIcon class="size-4 shrink-0" />
				Turn on sound
			</FramePill>
		{/if}
	</CastOverlay>

	{#if remote}
	{:else if s?.status === "error"}
		<div class="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/80 p-6 text-center">
			<CircleAlertIcon class="size-8 shrink-0 text-destructive max-sm:hidden" />
			<p class="font-medium">This video can't be played here</p>
			<p class="max-w-md text-sm text-white/80" data-testid="cant-play-reason">{cantPlayReason(s.error)}</p>
			<p class="text-xs text-white/60">Recovery carries on.</p>
			{#if download}
				<div class="text-white">
					<DownloadButton
						{name}
						size={download.size}
						open={download.open}
						inPlayer={{ state: download.state, percent: download.percent, href: download.href, portal: frame }}
					/>
				</div>
			{/if}
		</div>
	{:else if busy}
		<div class="pointer-events-none absolute inset-0 flex items-center justify-center">
			<FramePill icon="spinner">{s?.waiting ? "Waiting for data…" : "Loading…"}</FramePill>
		</div>
	{:else if !pressed || s?.status === "ended"}
		<button
			type="button"
			class="absolute top-1/2 left-1/2 z-10 flex size-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-white/90 text-black shadow-lg transition-transform hover:scale-105 disabled:opacity-60"
			aria-label={s?.status === "ended" ? "Play again" : "Play"}
			onclick={() => (s?.status === "ended" ? seekTo(0) : play())}
		>
			{#if s?.status === "ended"}
				<RotateCcwIcon class="size-7" />
			{:else}
				<PlayIcon class="ml-1 size-7 fill-current" />
			{/if}
		</button>
	{/if}

	{#if s && (s.status !== "error" || remote)}
		<div
			bind:clientHeight={barHeight}
			class="absolute right-0 bottom-0 left-0 bg-gradient-to-t from-black/85 via-black/40 to-transparent px-3 pt-8 pb-2 pointer-coarse:px-2 transition-opacity duration-200"
			class:opacity-0={!showControls}
			class:pointer-events-none={!showControls}
			onpointerenter={(e) => (overControls = e.pointerType === "mouse")}
			onpointerleave={() => (overControls = false)}
		>
			<div
				bind:this={bar}
				class="relative flex h-4 cursor-pointer touch-none items-center pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-top-7 pointer-coarse:before:bottom-0 pointer-coarse:before:content-['']"
				role="slider"
				tabindex="-1"
				aria-label="Seek"
				aria-valuemin={0}
				aria-valuemax={Math.round(duration / 1000)}
				aria-valuenow={Math.round((shown * duration) / 1000)}
				aria-valuetext={formatTime(shown * duration)}
				onpointerdown={onBarDown}
				onpointermove={onBarMove}
				onpointerup={onBarUp}
				onpointerleave={() => (hover = null)}
			>
				<div class="relative h-1 w-full overflow-hidden rounded-full bg-white/20 transition-[height] group-hover:h-1.5">
					{#each available as [from, to], i (i)}
						<div class="absolute inset-y-0 bg-white/35" style:left="{from * 100}%" style:width="{(to - from) * 100}%"></div>
					{/each}
					<div class="absolute inset-y-0 left-0 bg-white" style:width="{shown * 100}%"></div>
				</div>
				<div
					class="absolute size-3 -translate-x-1/2 rounded-full bg-white opacity-0 shadow transition-opacity group-hover:opacity-100"
					style:left="{shown * 100}%"
				></div>
				{#if hover !== null && duration > 0}
					<div
						class="pointer-events-none absolute bottom-5 -translate-x-1/2 rounded bg-black/80 px-1.5 py-0.5 text-xs tabular-nums"
						style:left="{Math.min(Math.max(hover, 0.04), 0.96) * 100}%"
					>
						{formatTime(hover * duration)}
					</div>
				{/if}
			</div>

			<div class="flex items-center gap-1 pointer-coarse:gap-0">
				<button type="button" class="control" aria-label={playing ? "Pause" : "Play"} onclick={toggle}>
					{#if playing}
						<PauseIcon class="size-5 fill-current" />
					{:else}
						<PlayIcon class="size-5 fill-current" />
					{/if}
				</button>
				{#if !narrow.current}
					<button type="button" class="control" aria-label="Back 10 seconds" onclick={() => seekTo(position - SKIP_MS)}>
						<RotateCcwIcon class="size-5" />
					</button>
					<button type="button" class="control" aria-label="Forward 10 seconds" onclick={() => seekTo(position + SKIP_MS)}>
						<RotateCwIcon class="size-5" />
					</button>
					<Tooltip.Provider>
						<Tooltip.Root open={volumeTip === "mute"} onOpenChange={(o) => (volumeTip = o ? "mute" : volumeTip === "mute" ? null : volumeTip)} disabled={!remote}>
							<Tooltip.Trigger>
								{#snippet child({ props })}
									<button
										{...mergeProps(props, {
											onclick: (e: MouseEvent) => {
												if (remote) {
													e.preventDefault();
													volumeTip = "mute";
												} else player?.setMuted(!s?.muted);
											},
										})}
										type="button"
										class="control"
										aria-label={s?.muted ? "Unmute" : "Mute"}
										aria-disabled={remote ? "true" : undefined}
										data-testid="mute"
									>
										{#if s?.muted || s?.volume === 0}
											<VolumeXIcon class="size-5" />
										{:else}
											<Volume2Icon class="size-5" />
										{/if}
									</button>
								{/snippet}
							</Tooltip.Trigger>
							{@render volumeNote()}
						</Tooltip.Root>
						<Tooltip.Root open={volumeTip === "slider"} onOpenChange={(o) => (volumeTip = o ? "slider" : volumeTip === "slider" ? null : volumeTip)} disabled={!remote}>
							<Tooltip.Trigger tabindex={-1}>
								{#snippet child({ props })}
									<Slider
										{...mergeProps(props, {
											// Casting: the slider's keys do nothing (the thumb would move the page's volume).
											onkeydowncapture: (e: KeyboardEvent) => {
												if (!remote || e.key === "Tab") return;
												e.preventDefault();
												e.stopPropagation();
												volumeTip = "slider";
											},
										})}
										bind:ref={volumeSlider}
										type="single"
										bind:value={() => volume, setVolume}
										min={0}
										max={1}
										step={0.05}
										variant="player"
										class={["w-20", remote && "opacity-50"]}
										data-testid="volume"
									/>
								{/snippet}
							</Tooltip.Trigger>
							{@render volumeNote()}
						</Tooltip.Root>
					</Tooltip.Provider>
				{/if}
				<span class="ml-1 text-xs whitespace-nowrap text-white/80 tabular-nums pointer-coarse:ml-0">
					{formatTime(shown * duration)} / {formatTime(duration)}
				</span>
				<span class="flex-1"></span>

				<CastButton
					view={castUi}
					{frame}
					onCast={startCast}
					onStop={() => cast?.send({ type: "stop" })}
					onOpenChange={(open) => (castOpen = open)}
					onFocusLost={() => frame?.querySelector<HTMLElement>("button.control")?.focus()}
				/>

				{#if download}
					<DownloadButton
						{name}
						size={download.size}
						open={download.open}
						inPlayer={{ state: download.state, percent: download.percent, href: download.href, portal: frame, hidden: !showControls }}
					/>
				{/if}

				{#if !narrow.current && s.audioTracks.length > 1}
					<DropdownMenu.Root bind:open={audioOpen}>
						<DropdownMenu.Trigger>
							{#snippet child({ props })}
								<button {...props} type="button" class="control" aria-label="Audio track">
									<AudioLinesIcon class="size-5" />
								</button>
							{/snippet}
						</DropdownMenu.Trigger>
						<DropdownMenu.Content
							side="top"
							align="end"
							collisionBoundary={frame}
							collisionPadding={8}
							portalProps={{ to: frame }}
							class="dark [color-scheme:dark] max-h-72 w-64"
							aria-describedby={castUi.audioNote ? audioNoteId : undefined}
						>
							<DropdownMenu.Label>Audio</DropdownMenu.Label>
							{@render audioList(s)}
						</DropdownMenu.Content>
					</DropdownMenu.Root>
				{/if}

				{#if !narrow.current && s.subtitleTracks.length > 0}
					<DropdownMenu.Root bind:open={subtitlesOpen}>
						<DropdownMenu.Trigger>
							{#snippet child({ props })}
								<button
									{...props}
									type="button"
									class="control"
									aria-label={s?.subtitle ? "Subtitles (on)" : "Subtitles (off)"}
									title="Subtitles (c)"
								>
									{#if s?.subtitleLoading}
										<LoaderCircleIcon class="size-5 animate-spin" />
									{:else if s?.subtitle}
										<CaptionsIcon class="size-5" />
									{:else}
										<CaptionsOffIcon class="size-5 opacity-70" />
									{/if}
								</button>
							{/snippet}
						</DropdownMenu.Trigger>
						<DropdownMenu.Content
							side="top"
							align="end"
							collisionBoundary={frame}
							collisionPadding={8}
							portalProps={{ to: frame }}
							class="dark [color-scheme:dark] max-h-80 w-72"
						>
							<DropdownMenu.Label>Subtitles</DropdownMenu.Label>
							{@render subtitleList(s)}
						</DropdownMenu.Content>
					</DropdownMenu.Root>
				{/if}

				<DropdownMenu.Root
					onOpenChange={(open) => {
						settingsOpen = open;
						if (!open) {
							settingsPanel = null;
							speedOpen = false;
						}
					}}
				>
					<DropdownMenu.Trigger>
						{#snippet child({ props })}
							<button {...props} type="button" class="control" aria-label="Settings" title="Settings">
								<SettingsIcon class="size-5" />
							</button>
						{/snippet}
					</DropdownMenu.Trigger>
					<DropdownMenu.Content
						bind:ref={settingsContent}
						side="top"
						align="end"
						collisionBoundary={settingsInFrame ? frame : undefined}
						collisionPadding={8}
						portalProps={{ to: settingsInFrame ? frame : "body" }}
						class="dark [color-scheme:dark] {settingsPanel ? 'w-72' : 'w-56'}"
						aria-describedby={narrow.current && settingsPanel === "audio" && castUi.audioNote ? audioNoteId : undefined}
					>
						{#if narrow.current && settingsPanel === "speed"}
							<PlaybackSpeed rate={shownRate} onRate={setRate} onBack={closePanel} />
						{:else if narrow.current && settingsPanel === "subtitles" && s.subtitleTracks.length > 0}
							{@render panelHeader("Subtitles", closePanel)}
							{@render subtitleList(s)}
						{:else if narrow.current && settingsPanel === "audio" && s.audioTracks.length > 1}
							{@render panelHeader("Audio", closePanel)}
							{@render audioList(s)}
						{:else if narrow.current}
							<DropdownMenu.Item closeOnSelect={false} onSelect={() => openPanel("speed")} data-settings-row="speed">
								<span class="flex-1">Speed</span>
								<span class="text-muted-foreground text-xs tabular-nums">{formatRate(shownRate)}×</span>
								<ChevronRightIcon />
							</DropdownMenu.Item>
							{#if s.subtitleTracks.length > 0}
								<DropdownMenu.Item closeOnSelect={false} onSelect={() => openPanel("subtitles")} data-settings-row="subtitles">
									<span class="shrink-0 flex-1">Subtitles</span>
									<span class="text-muted-foreground min-w-0 truncate text-xs">{subtitleValue(s)}</span>
									<ChevronRightIcon />
								</DropdownMenu.Item>
							{/if}
							{#if s.audioTracks.length > 1}
								<DropdownMenu.Item closeOnSelect={false} onSelect={() => openPanel("audio")} data-settings-row="audio">
									<span class="shrink-0 flex-1">Audio</span>
									<span class="text-muted-foreground min-w-0 truncate text-xs">{audioValue(s)}</span>
									<ChevronRightIcon />
								</DropdownMenu.Item>
							{/if}
						{:else}
							<DropdownMenu.Sub bind:open={speedOpen}>
								<DropdownMenu.SubTrigger data-settings-row="speed">
									<span class="flex-1">Speed</span>
									<span class="text-muted-foreground text-xs tabular-nums">{formatRate(shownRate)}×</span>
								</DropdownMenu.SubTrigger>
								<DropdownMenu.SubContent
									bind:ref={speedContent}
									side="left"
									align="end"
									collisionBoundary={frame}
									collisionPadding={8}
									class="dark [color-scheme:dark] w-72"
									onOpenAutoFocus={(e) => {
										// Into the panel: the slider takes the arrows.
										e.preventDefault();
										speedContent?.querySelector<HTMLElement>('[role="slider"]')?.focus();
									}}
								>
									<PlaybackSpeed rate={shownRate} onRate={setRate} onBack={closePanel} />
								</DropdownMenu.SubContent>
							</DropdownMenu.Sub>
						{/if}
					</DropdownMenu.Content>
				</DropdownMenu.Root>

				<button
					type="button"
					class="control"
					aria-label={fullscreen ? "Exit full screen" : "Full screen"}
					onclick={toggleFullscreen}
				>
					{#if fullscreen}
						<MinimizeIcon class="size-5" />
					{:else}
						<MaximizeIcon class="size-5" />
					{/if}
				</button>
			</div>
		</div>
	{/if}
</div>

<style>
	.player-frame :global(.ASS-box) {
		z-index: 1;
		transform: translateY(calc(-1 * var(--cue-lift, 0px)));
	}
	.player-frame[data-cast-still] :global(.ASS-box) {
		visibility: hidden;
	}
	.player-frame :global(video::-webkit-media-text-track-container) {
		transform: translateY(calc(-1 * var(--bar-lift, 0px)));
	}
	.player-frame :global(.control) {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 2.25rem;
		height: 2.25rem;
		border-radius: 0.375rem;
		transition: background-color 150ms;
	}
	.player-frame :global(.control:hover) {
		background-color: rgb(255 255 255 / 0.12);
	}
	.player-frame :global(.control[aria-disabled="true"]) {
		opacity: 0.5;
	}
	.player-frame :global(.control:focus-visible) {
		outline: 2px solid white;
		outline-offset: -2px;
	}
	@media (pointer: coarse) {
		.player-frame :global(.control) {
			width: 2.75rem;
			height: 2.75rem;
		}
	}
</style>
