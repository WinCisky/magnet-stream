<script lang="ts" module>
	export const PAGE_WIDTH = "mx-auto w-full max-w-5xl px-4";
</script>

<script lang="ts">
	import type { Snippet } from "svelte";
	import { cn } from "$lib/utils.js";
	import ModeToggle from "./mode-toggle.svelte";

	let {
		actions,
		end,
		themeToggle = true,
		class: className,
		mainClass,
		footer,
		children,
	}: {
		actions?: Snippet;
		end?: Snippet;
		themeToggle?: boolean;
		class?: string;
		mainClass?: string;
		footer?: Snippet;
		children: Snippet;
	} = $props();
</script>

<div class={cn("flex min-h-dvh flex-col", className)}>
	<div class={cn(PAGE_WIDTH, "flex flex-1 flex-col gap-5 pt-4 pb-8")}>
		<header class="flex min-h-8 items-center gap-2 pointer-coarse:gap-3.5">
			{@render actions?.()}
			<div class="ml-auto flex items-center gap-2 pointer-coarse:gap-3.5">
				{@render end?.()}
				{#if themeToggle}
					<ModeToggle />
				{/if}
			</div>
		</header>
		<main class={cn("flex flex-1 flex-col gap-4", mainClass)}>
			{@render children()}
		</main>
	</div>
	{@render footer?.()}
</div>
