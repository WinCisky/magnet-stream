<script lang="ts" module>
	export const PAGE_WIDTH = "mx-auto w-full max-w-5xl px-4";
</script>

<script lang="ts">
	import type { Snippet } from "svelte";
	import { cn } from "$lib/utils.js";

	let {
		mainClass,
		footer,
		children,
	}: {
		mainClass?: string;
		footer?: Snippet;
		children: Snippet;
	} = $props();
</script>

<main class={cn(PAGE_WIDTH, "flex flex-1 flex-col gap-4 pt-3 pb-8", mainClass)}>
	{@render children()}
</main>
{@render footer?.()}
