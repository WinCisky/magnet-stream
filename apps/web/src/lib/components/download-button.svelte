<script lang="ts" module>
	export type PlayerDownload = {
		state: "pending" | "ready";
		percent: number;
		href: string | null;
		size: number;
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
		inPlayer,
	}: {
		name: string;
		size: number;
		open: () => ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>;
		inPlayer?: { state: PlayerDownload["state"]; percent: number; href: string | null; portal?: HTMLElement; hidden?: boolean };
	} = $props();

	let saved: number | null = $state(null);
	let error: string | null = $state(null);
	let tipOpen = $state(false);
	let linkUntil = 0;
	const LINK_GUARD_MS = 4_000;

	$effect(() => {
		if (inPlayer?.hidden) tipOpen = false;
	});

	const percent = $derived(saved !== null && size > 0 ? Math.floor((100 * saved) / size) : 0);
	const title = $derived(error ? `Download failed: ${error}` : saved !== null ? `Saving… ${percent} %` : `Download ${name}`);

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

	function press(e: MouseEvent) {
		if (!ready) {
			e.preventDefault();
			tipOpen = true;
			return;
		}
		if (inPlayer?.href) {
			e.preventDefault();
			if (Date.now() < linkUntil) return;
			linkUntil = Date.now() + LINK_GUARD_MS;
			downloadStream(inPlayer.href);
			diagnostics.count("video_downloaded");
		} else {
			void download();
		}
	}

	function keys(e: KeyboardEvent) {
		if (e.key === " " || (e.key === "Enter" && !ready)) {
			e.preventDefault();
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
		<DownloadIcon class={["size-5", error && "text-destructive"]} />
	{/if}
{/snippet}

{#if inPlayer}
	<Tooltip.Provider>
		<Tooltip.Root bind:open={tipOpen}>
			<Tooltip.Trigger>
				{#snippet child({ props })}
					{#if inPlayer.href}
						{@const { type: _type, ...linkProps } = props}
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
			<Tooltip.Content portalProps={{ to: inPlayer.portal }} collisionBoundary={inPlayer.portal} collisionPadding={8} sideOffset={8} role="tooltip" class="dark">
				{tip}
			</Tooltip.Content>
		</Tooltip.Root>
	</Tooltip.Provider>
{:else}
	<Button variant="ghost" size="icon-sm" onclick={download} disabled={saved !== null} aria-label={title} {title} class={[error && "text-destructive"]}>
		{#if saved !== null}
			<LoaderCircleIcon class="animate-spin" />
		{:else}
			<DownloadIcon />
		{/if}
	</Button>
{/if}
