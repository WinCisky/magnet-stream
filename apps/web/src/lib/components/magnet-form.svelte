<script lang="ts">
	import { onMount } from "svelte";
	import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
	import FileUpIcon from "@lucide/svelte/icons/file-up";
	import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
	import PuzzleIcon from "@lucide/svelte/icons/puzzle";
	import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
	import { mergeProps } from "bits-ui";
	import { Button } from "$lib/components/ui/button/index.js";
	import * as Tooltip from "$lib/components/ui/tooltip/index.js";
	import { isMagnet } from "$lib/flow/bar";
	import PreferencesMenu from "./preferences-menu.svelte";
	import { progressText, type LookupProgress } from "$lib/torrent/lookup-wait";

	let {
		value = $bindable(""),
		verifying = false,
		error = null,
		progress = null,
		pluginsOn,
		onSubmit,
		onRetry = undefined,
		onFile = undefined,
		onShowPlugins,
	}: {
		value: string;
		verifying?: boolean;
		error?: string | null;
		progress?: LookupProgress | null;
		/** How many search plugins are on: with one or more, the box searches. Null until they have been read. */
		pluginsOn: number | null;
		onSubmit: () => void;
		onRetry?: () => void;
		onFile?: (file: File) => void;
		onShowPlugins: () => void;
	} = $props();

	const searching = $derived(pluginsOn !== null && pluginsOn > 0);
	const placeholder = $derived.by(() => {
		// The page is prerendered: what it can't know yet it doesn't say, so that the words don't change under the eyes.
		if (pluginsOn === null) return "";
		if (searching) return "Search for a video, or paste a magnet link";
		return onFile ? "Paste a magnet link, or drop a .torrent file here" : "Paste a magnet link: magnet:?xt=urn:btih:…";
	});

	let inputEl: HTMLTextAreaElement | null = $state(null);
	let fileEl: HTMLInputElement | null = $state(null);
	let dragging = $state(false);

	function takeFiles(files: FileList | null | undefined) {
		if (!files || files.length === 0 || verifying || !onFile) return;
		onFile(files[0]);
	}

	function handleFileChange(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		takeFiles(input.files);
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

	const looking = $derived(progressText(progress));
	const empty = $derived(!value.trim());
	let tipOpen = $state(false);

	function handleSubmit(e: SubmitEvent) {
		e.preventDefault();
		if (verifying || empty) return;
		onSubmit();
	}

	function pressSearch(e: MouseEvent) {
		if (!empty) return;
		e.preventDefault();
		e.stopPropagation();
		tipOpen = true;
	}

	function handleKeydown(e: KeyboardEvent) {
		// While composing, Enter accepts what an input method suggests.
		if (e.key === "Enter" && !e.isComposing) {
			e.preventDefault();
			if (!empty) onSubmit();
		}
	}

	onMount(() => {
		inputEl?.focus();
	});
</script>

<form onsubmit={handleSubmit} class="flex w-full flex-col gap-2">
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
		<textarea
			bind:this={inputEl}
			bind:value
			disabled={verifying}
			onkeydown={handleKeydown}
			{placeholder}
			aria-label={searching ? "Search for a video" : "Magnet link"}
			rows={2}
			class={[
				"placeholder:text-muted-foreground field-sizing-content max-h-40 min-h-12 w-full resize-none overflow-y-auto bg-transparent px-1 text-base outline-none placeholder-shown:break-normal disabled:cursor-not-allowed md:text-sm",
				(!searching || isMagnet(value)) && "break-all",
			]}
		></textarea>

		<div class="flex items-center gap-2 pointer-coarse:gap-3.5">
			<p class="text-muted-foreground min-w-0 flex-1 truncate px-1 text-xs" aria-live="polite" data-testid="lookup-progress">
				{#if verifying}
					<span class="max-sm:hidden">{looking.long}</span>
					<span class="sm:hidden">{looking.short}</span>
				{:else}
					<kbd class="font-sans">Enter</kbd> to {searching && isMagnet(value) ? "open the magnet" : "search"}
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
					<Tooltip.Content sideOffset={8} collisionPadding={8} role="tooltip">{searching ? "Type what to search for first" : "Paste a magnet link first"}</Tooltip.Content>
				</Tooltip.Root>
			</Tooltip.Provider>
		</div>
	</div>

	<div class="flex flex-wrap items-center gap-2 pointer-coarse:gap-3.5">
		<PreferencesMenu />
		<Button type="button" variant="ghost" size="sm" onclick={onShowPlugins} aria-label={searching ? `Search plugins, ${pluginsOn} on` : undefined}>
			<PuzzleIcon />
			<span class="tabular-nums">Search plugins{searching ? ` · ${pluginsOn}` : ""}</span>
		</Button>
	</div>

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
