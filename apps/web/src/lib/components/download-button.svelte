<script lang="ts" module>
	/**
	 * What the player needs to offer the download: the page computes it from
	 * the recovery, so the player never reaches into the engine.
	 */
	export type PlayerDownload = {
		/** "ready": the whole file is in (verified); "pending": not yet. */
		state: "pending" | "ready";
		/** Whole percent of the file recovered (shown while pending). */
		percent: number;
		/** The streaming service worker's URL for the file; null: not served, the pieces are read instead (`open`). */
		href: string | null;
		size: number;
		/** The file's bytes, for the streaming save (used when `href` is null). */
		open: () => ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>;
	};
</script>

<script lang="ts">
	import DownloadIcon from "@lucide/svelte/icons/download";
	import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
	import { mergeProps } from "bits-ui";
	import { Button } from "$lib/components/ui/button/index.js";
	import * as Tooltip from "$lib/components/ui/tooltip/index.js";
	import { saveFile } from "$lib/torrent/download";
	import { downloadStream } from "$lib/stream/bridge";
	import { diagnostics } from "$lib/diagnostics/recorder";

	let {
		name,
		size,
		open,
		iconOnly = false,
		inPlayer,
	}: {
		/** The file name to save as. */
		name: string;
		size: number;
		open: () => ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>;
		/** Just the icon (in lists); otherwise the icon and "Download". */
		iconOnly?: boolean;
		/**
		 * The player's control (design §6): a `.control` icon button, always
		 * shown, `aria-disabled` until the file is complete, with a tooltip
		 * portaled into `portal` (the player frame, so it shows in full screen).
		 * With an `href` it is the service worker's attachment link.
		 */
		inPlayer?: { state: PlayerDownload["state"]; percent: number; href: string | null; portal?: HTMLElement; hidden?: boolean };
	} = $props();

	/** Bytes saved so far; null: not saving. */
	let saved: number | null = $state(null);
	let error: string | null = $state(null);
	let tipOpen = $state(false);
	/** The link path has no progress to show: presses are ignored while its frame is still saving. */
	let linkUntil = 0;
	const LINK_GUARD_MS = 4_000;

	// The control bar hid itself (playback went on): the tooltip must not stay over the picture.
	$effect(() => {
		if (inPlayer?.hidden) tipOpen = false;
	});

	const percent = $derived(saved !== null && size > 0 ? Math.floor((100 * saved) / size) : 0);
	const title = $derived(error ? `Download failed: ${error}` : saved !== null ? `Saving… ${percent}%` : `Download ${name}`);

	const ready = $derived(inPlayer?.state === "ready" && saved === null);
	const tip = $derived(
		error
			? `Download failed: ${error}`
			: saved !== null
				? `Saving… ${percent} %`
				: inPlayer?.state === "ready"
					? "Download"
					: `Available when fully downloaded · ${inPlayer?.percent ?? 0} %`,
	);

	async function download() {
		if (saved !== null) return;
		error = null;
		saved = 0;
		try {
			if (await saveFile(name, open, (bytes) => (saved = bytes))) diagnostics.count("video_downloaded");
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
			diagnostics.error("download", error);
		} finally {
			saved = null;
		}
	}

	/** The player's button: saves when ready; before that a press shows why it can't (a tap has no hover). */
	function press(e: MouseEvent) {
		if (!ready) {
			e.preventDefault();
			tipOpen = true;
			return;
		}
		if (inPlayer?.href) {
			// Through the service worker (a plain link click would leave the page).
			e.preventDefault();
			if (Date.now() < linkUntil) return;
			linkUntil = Date.now() + LINK_GUARD_MS;
			downloadStream(inPlayer.href);
			diagnostics.count("video_downloaded");
		} else {
			void download();
		}
	}

	/** A link without a target takes no Enter (and a link takes no Space): do what a button does. */
	function keys(e: KeyboardEvent) {
		if (e.key === " " || (e.key === "Enter" && !ready)) {
			e.preventDefault();
			// The player's own shortcuts (Space plays) are not for this key.
			e.stopPropagation();
			if (e.repeat) return;
			(e.currentTarget as HTMLElement).click();
		}
	}
</script>

{#snippet face()}
	{#if saved !== null}
		<LoaderCircleIcon class="size-5 animate-spin" />
	{:else}
		<DownloadIcon class={["size-5", error && "text-red-400"]} />
	{/if}
{/snippet}

{#if inPlayer}
	<Tooltip.Provider>
		<Tooltip.Root bind:open={tipOpen}>
			<Tooltip.Trigger>
				{#snippet child({ props })}
					{#if inPlayer.href}
						{@const { type: _type, ...linkProps } = props}
						<!-- The attachment link; until the file is complete it has no target (and stays focusable for its tooltip). -->
						<a
							{...mergeProps(linkProps, { onclick: press, onkeydown: keys })}
							href={ready ? `${inPlayer.href}?download=1` : undefined}
							role={ready ? undefined : "link"}
							tabindex={ready ? undefined : 0}
							aria-disabled={ready ? undefined : "true"}
							aria-label={`Download ${name}`}
							class="control"
						>
							{@render face()}
						</a>
					{:else}
						<button
							{...mergeProps(props, { onclick: press })}
							type="button"
							aria-disabled={ready ? undefined : "true"}
							aria-label={`Download ${name}`}
							class="control"
						>
							{@render face()}
						</button>
					{/if}
				{/snippet}
			</Tooltip.Trigger>
			<Tooltip.Content portalProps={{ to: inPlayer.portal }} sideOffset={8} role="tooltip" class="dark">{tip}</Tooltip.Content>
		</Tooltip.Root>
	</Tooltip.Provider>
{:else}
	<Button
		variant={iconOnly ? "ghost" : "outline"}
		size={iconOnly ? "icon-sm" : "sm"}
		onclick={download}
		disabled={saved !== null}
		aria-label={title}
		{title}
		class={[error && "text-destructive", !iconOnly && "max-sm:w-8 max-sm:px-0"]}
	>
		{#if saved !== null}
			<LoaderCircleIcon class="animate-spin" />
			{#if !iconOnly}<span class="tabular-nums max-sm:sr-only">{percent}%</span>{/if}
		{:else}
			<DownloadIcon />
			{#if !iconOnly}<span class="max-sm:sr-only">{error ? "Retry download" : "Download"}</span>{/if}
		{/if}
	</Button>
{/if}
