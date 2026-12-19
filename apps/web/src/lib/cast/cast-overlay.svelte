<!--
	What the player frame shows for a cast (docs/design.md §6.3; U4-05),
	from castView:
	- while the receiver has playback, a dark still over the whole picture
	  with "Playing on <device>" centred in the space above the control bar
	  (it never reaches the seek bar: at 375×667 the icon goes, the title is
	  `text-sm` and at most two lines) and what the receiver does under it;
	- one status line at the top of the frame: "Connecting to <device>…"
	  (spinner) while connecting, then for 5 s why a cast ended, ending in
	  "playing here" (no modal). It is the player's in-frame pill
	  (FramePill, as "Loading…"), in a live region, in the frame's top slot
	  with what the player adds under it ("Turn on sound": `children`).
	Neither takes clicks: a click on the picture still plays or pauses (the
	receiver, while casting).
-->
<script lang="ts">
	import CastIcon from "@lucide/svelte/icons/cast";
	import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
	import FramePill from "$lib/components/frame-pill.svelte";
	import type { Snippet } from "svelte";
	import { lineParts, type CastView } from "./view";

	let { view, children }: { view: CastView; children?: Snippet } = $props();

	const parts = $derived(view.line ? lineParts(view.line) : null);
	/**
	 * What follows the name. Its leading space stays in the text (the line reads whole)
	 * but isn't drawn (`whitespace-nowrap` drops it at the start of the item): the flex
	 * gap stands in for it, and is gone when the rest wraps.
	 */
	const rest = $derived({ text: parts?.rest ?? "", spaced: /^\s/.test(parts?.rest ?? "") });
</script>

{#if view.frame}
	<div class="pointer-events-none absolute inset-0 bg-black" data-testid="cast-frame">
		<!-- Above the control bar (seek bar + buttons: 4.25rem from the bottom), whatever the frame's height. -->
		<div class="absolute inset-x-0 top-0 bottom-[4.25rem] flex flex-col items-center justify-center gap-1 overflow-hidden px-6 py-2 text-center sm:gap-2" data-testid="cast-column">
			<CastIcon class="size-8 shrink-0 text-white/60 max-sm:hidden" />
			<p class="line-clamp-2 max-w-md text-sm font-medium wrap-anywhere text-white sm:text-base" data-testid="cast-title" data-cut="cast-title" title={view.frame.title}>{view.frame.title}</p>
			<p class="flex min-h-5 shrink-0 items-center gap-1.5 text-xs text-white/60 sm:text-sm" data-testid="cast-detail">
				{#if view.frame.detail}
					{#if view.frame.spinner}<LoaderCircleIcon class="size-4 animate-spin" />{/if}
					{view.frame.detail}
				{/if}
			</p>
		</div>
	</div>
{/if}

<!--
	The frame's one top slot (design §6.3): the cast line first, then what
	the player adds after it ("Turn on sound", `children`), stacked and
	centred so two pills never overlap, at 375 px or any width.
-->
<div class="pointer-events-none absolute inset-x-0 top-3 flex flex-col items-center gap-2 px-3" data-testid="frame-top">
	<!-- Always there, so a new line is announced. Empty, it takes no gap. -->
	<div class="-mb-2 flex max-w-full justify-center has-[p]:mb-0" role="status" aria-live="polite">
		{#if view.line}
			<FramePill
				icon={view.line.kind === "progress" ? "spinner" : view.line.kind === "error" ? "alert" : null}
				data-testid="cast-line"
				data-kind={view.line.kind}
				title={view.line.text + (view.line.tail ?? "")}
			>
				<!--
					Only a long device name is cut, never what happened nor "playing here" (`data-cut`:
					the layout e2e allows this cut and the title's two lines only). Below `sm` the rest may take a second line, never a third: what comes before the name and the
					name are one item (the name shrinks), the rest the other. The space between them is
					the flex gap, so a wrapped rest doesn't start with one (`rest`).
				-->
				<span class={["flex min-w-0 justify-center max-sm:flex-wrap", rest.spaced && "gap-x-1"]}
					><span class="flex min-w-0">{#if parts?.lead}<span class="shrink-0 whitespace-pre">{parts.lead}</span>{/if}<span class="min-w-0 truncate" data-cut="device-name">{parts?.name}</span></span
					>{#if rest.text}<span class="shrink-0 whitespace-nowrap">{rest.text}</span>{/if}</span
				>
			</FramePill>
		{/if}
	</div>
	{@render children?.()}
</div>
