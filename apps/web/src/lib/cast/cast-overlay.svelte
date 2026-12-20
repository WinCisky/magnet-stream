<script lang="ts">
	import CastIcon from "@lucide/svelte/icons/cast";
	import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
	import FramePill from "$lib/components/frame-pill.svelte";
	import type { Snippet } from "svelte";
	import { lineParts, type CastView } from "./view";

	let { view, children }: { view: CastView; children?: Snippet } = $props();

	const parts = $derived(view.line ? lineParts(view.line) : null);
	const rest = $derived({ text: parts?.rest ?? "", spaced: /^\s/.test(parts?.rest ?? "") });
</script>

{#if view.frame}
	<div class="pointer-events-none absolute inset-0 bg-black" data-testid="cast-frame">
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

<div class="pointer-events-none absolute inset-x-0 top-3 flex flex-col items-center gap-2 px-3" data-testid="frame-top">
	<div class="-mb-2 flex max-w-full justify-center has-[p]:mb-0" role="status" aria-live="polite">
		{#if view.line}
			<FramePill
				icon={view.line.kind === "progress" ? "spinner" : view.line.kind === "error" ? "alert" : null}
				data-testid="cast-line"
				data-kind={view.line.kind}
				title={view.line.text + (view.line.tail ?? "")}
			>
				<span class={["flex min-w-0 justify-center max-sm:flex-wrap", rest.spaced && "gap-x-1"]}
					><span class="flex min-w-0">{#if parts?.lead}<span class="shrink-0 whitespace-pre">{parts.lead}</span>{/if}<span class="min-w-0 truncate" data-cut="device-name">{parts?.name}</span></span
					>{#if rest.text}<span class="shrink-0 whitespace-nowrap">{rest.text}</span>{/if}</span
				>
			</FramePill>
		{/if}
	</div>
	{@render children?.()}
</div>
