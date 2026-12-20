<script lang="ts">
	import type { Snippet } from "svelte";
	import type { HTMLAttributes } from "svelte/elements";
	import CircleAlertIcon from "@lucide/svelte/icons/circle-alert";
	import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";

	let {
		icon = null,
		onclick,
		children,
		...rest
	}: HTMLAttributes<HTMLElement> & {
		icon?: "spinner" | "alert" | null;
		onclick?: () => void;
		children: Snippet;
	} = $props();

	const shape = "flex max-w-full min-w-0 items-center gap-2 rounded-full px-3 py-1.5 text-xs sm:text-sm";
</script>

{#snippet face()}
	{#if icon === "spinner"}
		<LoaderCircleIcon class="size-4 shrink-0 animate-spin" />
	{:else if icon === "alert"}
		<CircleAlertIcon class="size-4 shrink-0" />
	{/if}
	{@render children()}
{/snippet}

{#if onclick}
	<button {...rest as HTMLAttributes<HTMLButtonElement>} type="button" {onclick} class="pointer-events-auto {shape} bg-white/90 text-black">
		{@render face()}
	</button>
{:else}
	<p {...rest} class="{shape} bg-black/60 text-white/80">
		{@render face()}
	</p>
{/if}
