<!--
	The status line inside the player frame (docs/design.md §4.2 StatusLine,
	in-frame variant): a pill over the picture, white at 80 % on black at
	60 %, with an optional spinner or alert icon. One look for every in-frame
	status: the player's "Loading…" / "Waiting for data…", the Cast lines.

	With `onclick` it is the one in-frame action ("Turn on sound"): a button
	in the same shape, light (white at 90 % on black text) so it reads as
	something to press; it takes clicks inside the frame's click-through
	containers. The Cast line and this action share one slot at the top of
	the frame (design §6.3), stacked, so they never overlap.
-->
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
		/** `spinner`: work in progress; `alert`: something failed. */
		icon?: "spinner" | "alert" | null;
		/** Makes the pill a button (the one action in the frame). */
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
