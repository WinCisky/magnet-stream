<script lang="ts" module>
	/** The list a ListRow sits in (docs/design.md §4.2). */
	export const LIST_CLASS = "divide-y rounded-md border";

	/** Width of the trailing slot by the number of `icon-sm` actions it holds, so rows align. */
	const SLOT_WIDTH: Record<1 | 2, string> = { 1: "min-w-8", 2: "min-w-[4.25rem]" };
</script>

<script lang="ts">
	// ListRow (docs/design.md §4.2): one clickable area (name, optional badge
	// right-aligned, meta line), then the trailing actions, vertically
	// centred, in a fixed-width slot.
	import type { Snippet } from "svelte";
	import FileName from "./file-name.svelte";

	let {
		name,
		onclick,
		badge,
		meta,
		actions,
		slots = 1,
	}: {
		/** Line 1 (`FileName` wrapping). */
		name: string;
		onclick: () => void;
		/** Right-aligned on line 1. */
		badge?: Snippet;
		/** Line 2 (`text-xs` muted, `tabular-nums`). */
		meta?: Snippet;
		/** `ghost icon-sm` buttons. */
		actions?: Snippet;
		/** How many actions the slot is sized for. */
		slots?: 1 | 2;
	} = $props();
</script>

<li class="flex items-center gap-1 p-1.5">
	<button
		type="button"
		{onclick}
		class="hover:bg-accent hover:text-accent-foreground flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors"
	>
		<span class="flex w-full flex-wrap items-baseline gap-x-2 gap-y-0.5 sm:flex-nowrap">
			<FileName {name} class="min-w-0 text-sm font-medium" />
			{#if badge}<span class="ml-auto shrink-0">{@render badge()}</span>{/if}
		</span>
		{#if meta}
			<span class="text-muted-foreground text-xs tabular-nums">{@render meta()}</span>
		{/if}
	</button>
	{#if actions}
		<div class="flex min-h-11 shrink-0 items-center justify-end gap-1 {SLOT_WIDTH[slots]}">
			{@render actions()}
		</div>
	{/if}
</li>
