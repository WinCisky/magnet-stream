<script lang="ts" module>
	export const LIST_CLASS = "divide-y rounded-md border";

	const SLOT_WIDTH: Record<1 | 2, string> = { 1: "min-w-8", 2: "min-w-[4.25rem] pointer-coarse:min-w-19.5" };
</script>

<script lang="ts">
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
		name: string;
		onclick: () => void;
		badge?: Snippet;
		meta?: Snippet;
		actions?: Snippet;
		slots?: 1 | 2;
		leading?: Snippet;
		current?: boolean;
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
