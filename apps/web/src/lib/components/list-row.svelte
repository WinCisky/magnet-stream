<script lang="ts" module>
	/** The list a ListRow sits in (docs/design.md §4.2). */
	export const LIST_CLASS = "divide-y rounded-md border";

	/**
	 * Width of the trailing slot by the number of `icon-sm` actions it holds,
	 * so rows align. On touch the actions sit 14 px apart, so their 44 px hit
	 * areas (Button `::after`, docs/design.md §7) don't overlap.
	 */
	const SLOT_WIDTH: Record<1 | 2, string> = { 1: "min-w-8", 2: "min-w-[4.25rem] pointer-coarse:min-w-19.5" };
</script>

<script lang="ts">
	// ListRow (docs/design.md §4.2): one clickable area (an optional leading
	// part, then the name with an optional badge right-aligned on line 1 and
	// the meta line under it), then the trailing actions, vertically centred,
	// in a fixed-width slot. Saved, History and the file tree.
	import type { Snippet } from "svelte";
	import FileName from "./file-name.svelte";

	let {
		name,
		onclick,
		badge,
		meta,
		actions,
		slots = 1,
		leading,
		current = false,
		expanded,
		disabled = false,
	}: {
		/** Line 1 (`FileName` wrapping). */
		name: string;
		onclick: () => void;
		/** Right-aligned on line 1, at every width: a long name wraps beside it. */
		badge?: Snippet;
		/** Line 2 (`text-xs` muted, `tabular-nums`). */
		meta?: Snippet;
		/** `ghost icon-sm` buttons. */
		actions?: Snippet;
		/** How many actions the slot is sized for. */
		slots?: 1 | 2;
		/**
		 * Before the name, inside the clickable area (the file tree's guides
		 * and icons). Its box is as tall as the row's content; the row's
		 * padding adds 0.75 rem above and below it (`-top-3` / `-bottom-3`
		 * reach the row's edges), so lines can run from row to row.
		 */
		leading?: Snippet;
		/** The item being shown (the file playing): `aria-current`, highlighted. */
		current?: boolean;
		/** A row that opens and closes others (a folder): `aria-expanded`. */
		expanded?: boolean;
		disabled?: boolean;
	} = $props();
</script>

<li class="flex items-center gap-1 p-1.5 pointer-coarse:gap-2">
	<button
		type="button"
		{onclick}
		{disabled}
		aria-current={current ? "true" : undefined}
		aria-expanded={expanded}
		class={[
			"focus-visible:ring-ring/50 enabled:hover:bg-accent enabled:hover:text-accent-foreground flex min-w-0 flex-1 items-start gap-1.5 rounded-md px-2 py-1.5 text-left transition-colors outline-none focus-visible:ring-3",
			current && "bg-accent text-accent-foreground",
		]}
	>
		{#if leading}<span class="flex shrink-0 self-stretch">{@render leading()}</span>{/if}
		<span class="flex min-w-0 flex-1 flex-col items-start gap-0.5">
			<span class="flex w-full items-start gap-2">
				<FileName {name} class="min-w-0 flex-1 text-sm font-medium" />
				{#if badge}<span class="flex shrink-0 items-center gap-1">{@render badge()}</span>{/if}
			</span>
			{#if meta}
				<span class="text-muted-foreground text-xs tabular-nums">{@render meta()}</span>
			{/if}
		</span>
	</button>
	{#if actions}
		<div class="flex min-h-11 shrink-0 items-center justify-end gap-1 pointer-coarse:gap-3.5 {SLOT_WIDTH[slots]}">
			{@render actions()}
		</div>
	{/if}
</li>
