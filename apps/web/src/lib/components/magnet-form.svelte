<script lang="ts">
	import { onMount } from "svelte";
	import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
	import FileUpIcon from "@lucide/svelte/icons/file-up";
	import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
	import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
	import { mergeProps } from "bits-ui";
	import { Button } from "$lib/components/ui/button/index.js";
	import * as Tooltip from "$lib/components/ui/tooltip/index.js";
	import PreferencesMenu from "./preferences-menu.svelte";
	import type { LookupProgress } from "$lib/torrent/lookup-wait";

	let {
		value = $bindable(""),
		verifying = false,
		phase = null,
		error = null,
		progress = null,
		onSubmit,
		onRetry = undefined,
		onFile = undefined,
	}: {
		value: string;
		verifying?: boolean;
		phase?: "metadata" | "seeders" | null;
		error?: string | null;
		/** What the lookup has tried so far (no addresses). */
		progress?: LookupProgress | null;
		onSubmit: () => void;
		/** Shown with the error: look again in the same session. */
		onRetry?: () => void;
		/** A .torrent file was picked or dropped (one at a time). */
		onFile?: (file: File) => void;
	} = $props();

	let inputEl: HTMLTextAreaElement | null = $state(null);
	let fileEl: HTMLInputElement | null = $state(null);
	/** A file is dragged over the box. */
	let dragging = $state(false);

	function takeFiles(files: FileList | null | undefined) {
		if (!files || files.length === 0 || verifying || !onFile) return;
		// One file at a time: the first one.
		onFile(files[0]);
	}

	function handleFileChange(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		takeFiles(input.files);
		// The same file picked again still fires a change.
		input.value = "";
	}

	function hasFiles(e: DragEvent): boolean {
		return e.dataTransfer?.types.includes("Files") === true;
	}

	function handleDragOver(e: DragEvent) {
		if (!onFile || !hasFiles(e)) return;
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = verifying ? "none" : "copy";
		dragging = !verifying;
	}

	function handleDrop(e: DragEvent) {
		if (!onFile || !hasFiles(e)) return;
		e.preventDefault();
		dragging = false;
		takeFiles(e.dataTransfer?.files);
	}

	const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
	/** The lookup's counts once there is something to show (else "Fetching torrent metadata…"). */
	const counts = $derived(
		phase === "metadata" && progress && (progress.found > 0 || progress.elapsedMs >= 1_000) ? progress : null
	);

	/** Nothing to search for: the button is `aria-disabled` (so its tooltip can show) and a submit does nothing. */
	const empty = $derived(!value.trim());
	let tipOpen = $state(false);

	function handleSubmit(e: SubmitEvent) {
		e.preventDefault();
		if (verifying || empty) return;
		onSubmit();
	}

	/** An empty prompt: the press shows why (a tap has no hover) and submits nothing. */
	function pressSearch(e: MouseEvent) {
		if (!empty) return;
		e.preventDefault();
		// The box's own click would focus the text and blur the button, closing the tooltip.
		e.stopPropagation();
		tipOpen = true;
	}

	function handleKeydown(e: KeyboardEvent) {
		// A magnet is one line: Enter always searches.
		if (e.key === "Enter") {
			e.preventDefault();
			if (!empty) onSubmit();
		}
	}

	onMount(() => {
		inputEl?.focus();
	});
</script>

<form onsubmit={handleSubmit} class="flex w-full flex-col gap-2">
	<!-- One box, like a chat prompt: the text on top, the actions under it. Clicking anywhere focuses the text. -->
	<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
	<div
		onclick={() => inputEl?.focus()}
		ondragover={handleDragOver}
		ondragleave={() => (dragging = false)}
		ondrop={handleDrop}
		data-dragging={dragging ? "" : undefined}
		data-testid="magnet-box"
		class="data-[dragging]:border-ring data-[dragging]:ring-ring/50 data-[dragging]:ring-3 border-input bg-background dark:bg-input/30 focus-within:border-ring focus-within:ring-ring/50 flex cursor-text flex-col gap-2 rounded-2xl border p-3 shadow-sm transition-[color,box-shadow] focus-within:ring-3 has-[textarea:disabled]:opacity-60"
	>
		<!-- Grows with the link up to a few lines (trackers make magnets long), then scrolls. -->
		<textarea
			bind:this={inputEl}
			bind:value
			disabled={verifying}
			onkeydown={handleKeydown}
			placeholder={onFile ? "Paste a magnet link, or drop a .torrent file here" : "Paste a magnet link: magnet:?xt=urn:btih:…"}
			aria-label="Magnet link"
			rows={2}
			class="placeholder:text-muted-foreground field-sizing-content max-h-40 min-h-12 w-full resize-none overflow-y-auto bg-transparent px-1 text-base break-all outline-none placeholder-shown:break-normal disabled:cursor-not-allowed md:text-sm"
		></textarea>

		<div class="flex items-center gap-2 pointer-coarse:gap-3.5">
			<p class="text-muted-foreground min-w-0 flex-1 truncate px-1 text-xs" aria-live="polite" data-testid="lookup-progress">
				{#if verifying && counts}
					<!-- Below `sm` a short label keeps the counts readable. -->
					<span class="max-sm:hidden">Looking for the file list… {plural(counts.found, "peer", "peers")} found · {counts.tried} tried · {counts.connected} connected</span>
					<span class="sm:hidden">File list… {counts.found} found · {counts.tried} tried · {counts.connected} connected</span>
				{:else if verifying && phase === "metadata"}
					Fetching torrent metadata…
				{:else if verifying && phase === "seeders"}
					Looking for seeders…
				{:else}
					<kbd class="font-sans">Enter</kbd> to search
				{/if}
			</p>
			{#if onFile}
				<input
					bind:this={fileEl}
					type="file"
					accept=".torrent,application/x-bittorrent"
					class="hidden"
					aria-label="Torrent file"
					data-testid="torrent-file-input"
					onchange={handleFileChange}
				/>
				<!-- Not while looking up (it would be disabled): the status line gets the row. -->
				{#if !verifying}
					<Button
						type="button"
						variant="ghost"
						size="sm"
						onclick={(e: MouseEvent) => {
							e.stopPropagation();
							fileEl?.click();
						}}
						aria-label="Open a .torrent file"
						title="Open a .torrent file"
					>
						<FileUpIcon />
						.torrent
					</Button>
				{/if}
			{/if}
			<Tooltip.Provider>
				<Tooltip.Root bind:open={tipOpen} disableCloseOnTriggerClick disabled={!empty || verifying}>
					<Tooltip.Trigger>
						{#snippet child({ props })}
							<Button
								{...mergeProps(props, { onclick: pressSearch })}
								type="submit"
								size="icon-sm"
								disabled={verifying}
								aria-disabled={empty && !verifying ? "true" : undefined}
								aria-label="Search"
								class="rounded-full"
							>
								{#if verifying}
									<LoaderCircleIcon class="animate-spin" />
								{:else}
									<ArrowUpIcon />
								{/if}
							</Button>
						{/snippet}
					</Tooltip.Trigger>
					<Tooltip.Content sideOffset={8} collisionPadding={8} role="tooltip">Paste a magnet link first</Tooltip.Content>
				</Tooltip.Root>
			</Tooltip.Provider>
		</div>
	</div>

	<PreferencesMenu />

	{#if error}
		<div class="flex flex-col items-center gap-2 px-1">
			<p class="text-destructive text-center text-sm" data-testid="lookup-error">{error}</p>
			{#if onRetry}
				<Button type="button" variant="outline" size="sm" onclick={onRetry} disabled={verifying}>
					<RotateCwIcon />
					Retry
				</Button>
			{/if}
		</div>
	{/if}
</form>
