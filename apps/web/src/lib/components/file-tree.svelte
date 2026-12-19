<script lang="ts">
	import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
	import FolderIcon from "@lucide/svelte/icons/folder";
	import FolderOpenIcon from "@lucide/svelte/icons/folder-open";
	import FilmIcon from "@lucide/svelte/icons/film";
	import SearchIcon from "@lucide/svelte/icons/search";
	import { Badge } from "$lib/components/ui/badge/index.js";
	import { Input } from "$lib/components/ui/input/index.js";
	import { Button } from "$lib/components/ui/button/index.js";
	import { formatBytes } from "$lib/magnet/files";
	import type { TorrentFile } from "$lib/magnet/api";
	import type { SavedProgress } from "$lib/torrent/library";
	import {
		allFolderIds,
		buildFileTree,
		defaultOpenFolders,
		filterTree,
		foldersAround,
		visibleRows,
	} from "$lib/magnet/tree";
	import { cn } from "$lib/utils.js";
	import ListRow, { LIST_CLASS } from "./list-row.svelte";
	import SavedBadge from "./saved-badge.svelte";

	let {
		files,
		onSelect,
		current = null,
		saved = new Map(),
		sticky = false,
	}: {
		files: { file: TorrentFile; index: number }[];
		onSelect: (index: number) => void;
		/** The file being viewed: its folders start open and it's marked. */
		current?: number | null;
		saved?: Map<number, SavedProgress>;
		/** Keep the filter in view while the rows scroll (inside a scroll box). */
		sticky?: boolean;
	} = $props();

	/** Below this many videos a filter box is just clutter. */
	const FILTER_MIN_FILES = 8;

	const tree = $derived(buildFileTree(files));
	const hasFolders = $derived(tree.children.some((n) => n.kind === "folder"));
	let query = $state("");
	let open = $derived(
		new Set([...defaultOpenFolders(tree), ...(current === null ? [] : foldersAround(tree, current))]),
	);
	const filtering = $derived(query.trim() !== "");
	const shown = $derived(filterTree(tree, query));
	const rows = $derived(shown ? visibleRows(shown, (dir) => filtering || open.has(dir.id)) : []);

	function toggle(id: string) {
		const next = new Set(open);
		if (!next.delete(id)) next.add(id);
		open = next;
	}

	function videos(n: number): string {
		return n === 1 ? "1 video" : `${n} videos`;
	}
</script>

<div class="flex flex-col gap-2">
	{#if files.length >= FILTER_MIN_FILES || hasFolders}
		<div class={cn("bg-background flex flex-col gap-1 pb-1", sticky && "sticky top-0 z-10")}>
			<div class="flex flex-wrap items-center gap-x-2 gap-y-1 pointer-coarse:gap-y-2">
				{#if files.length >= FILTER_MIN_FILES}
					<div class="relative min-w-48 flex-1">
						<SearchIcon class="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2" />
						<Input
							type="text"
							role="searchbox"
							enterkeyhint="search"
							bind:value={query}
							placeholder={`Filter ${videos(files.length)}`}
							aria-label="Filter videos by name"
							autocomplete="off"
							spellcheck={false}
							class="pl-8"
						/>
					</div>
				{/if}
				{#if hasFolders && !filtering}
					<div class="ml-auto flex shrink-0 gap-1 pointer-coarse:gap-3.5">
						<Button variant="ghost" size="sm" onclick={() => (open = new Set(allFolderIds(tree)))}>Expand all</Button>
						<Button variant="ghost" size="sm" onclick={() => (open = new Set())}>Collapse all</Button>
					</div>
				{/if}
			</div>
			{#if filtering}
				<p class="text-muted-foreground text-xs" aria-live="polite">
					{shown ? `${shown.fileCount} of ${videos(files.length)} match` : "No video matches"}
				</p>
			{/if}
		</div>
	{/if}

	{#if rows.length > 0}
		<ul class={LIST_CLASS}>
			{#each rows as row (row.node.id)}
				{@const node = row.node}
				<!-- The tree's lines: one column (w-6) per level, its line under the parent's chevron (left-2). -->
				{#snippet leading()}
					{#each row.guides as through, i (i)}
						<span class="relative w-6 shrink-0" aria-hidden="true">
							{#if through}<span class="bg-border absolute -inset-y-3 left-2 w-px"></span>{/if}
						</span>
					{/each}
					{#if row.depth > 0}
						<span class="relative w-6 shrink-0" aria-hidden="true">
							<span class={cn("bg-border absolute -top-3 left-2 w-px", row.last ? "h-5.5" : "-bottom-3")}></span>
							<span class="bg-border absolute top-2.5 left-2 h-px w-3"></span>
						</span>
					{/if}
					{#if node.kind === "folder"}
						<span class="relative flex shrink-0 gap-1">
							<ChevronRightIcon class={cn("text-muted-foreground mt-0.5 size-4 transition-transform", row.open && "rotate-90")} />
							{#if row.open}
								<span class="bg-border absolute top-5 -bottom-3 left-2 w-px" aria-hidden="true"></span>
								<FolderOpenIcon class="text-muted-foreground mt-0.5 size-4" />
							{:else}
								<FolderIcon class="text-muted-foreground mt-0.5 size-4" />
							{/if}
						</span>
					{:else}
						<FilmIcon class="text-muted-foreground mt-0.5 size-4 shrink-0" />
					{/if}
				{/snippet}
				{#if node.kind === "folder"}
					<ListRow name={node.name} {leading} expanded={row.open} disabled={filtering} onclick={() => toggle(node.id)}>
						{#snippet meta()}{videos(node.fileCount)} · {formatBytes(node.size)}{/snippet}
					</ListRow>
				{:else}
					{@const progress = saved.get(node.index)}
					{@const isCurrent = node.index === current}
					{#snippet badges()}
						{#if isCurrent}<Badge variant="outline">Current</Badge>{/if}
						{#if progress}<SavedBadge {progress} />{/if}
					{/snippet}
					<ListRow
						name={node.name}
						{leading}
						current={isCurrent}
						badge={isCurrent || progress ? badges : undefined}
						onclick={() => onSelect(node.index)}
					>
						{#snippet meta()}{formatBytes(node.size)}{/snippet}
					</ListRow>
				{/if}
			{/each}
		</ul>
	{/if}
</div>
