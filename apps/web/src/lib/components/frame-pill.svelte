<!--
	The status line inside the player frame (docs/design.md §4.2 StatusLine,
	in-frame variant): a pill over the picture, white at 80 % on black at
	60 %, with an optional spinner or alert icon. One look for every in-frame
	status: the player's "Loading…" / "Waiting for data…", the Cast lines.
-->
<script lang="ts">
	import type { Snippet } from "svelte";
	import type { HTMLAttributes } from "svelte/elements";
	import CircleAlertIcon from "@lucide/svelte/icons/circle-alert";
	import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";

	let {
		icon = null,
		children,
		...rest
	}: HTMLAttributes<HTMLParagraphElement> & {
		/** `spinner`: work in progress; `alert`: something failed. */
		icon?: "spinner" | "alert" | null;
		children: Snippet;
	} = $props();
</script>

<p {...rest} class="flex max-w-full min-w-0 items-center gap-2 rounded-full bg-black/60 px-3 py-1.5 text-xs text-white/80 sm:text-sm">
	{#if icon === "spinner"}
		<LoaderCircleIcon class="size-4 shrink-0 animate-spin" />
	{:else if icon === "alert"}
		<CircleAlertIcon class="size-4 shrink-0" />
	{/if}
	{@render children()}
</p>
