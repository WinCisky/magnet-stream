<script lang="ts">
	import { mergeProps } from "bits-ui";
	import { badgeVariants } from "$lib/components/ui/badge/index.js";
	import * as Tooltip from "$lib/components/ui/tooltip/index.js";
	import { cn } from "$lib/utils.js";
	import { formatRateFixed } from "$lib/magnet/files";
	import type { StreamHealth } from "$lib/player/health";
	import { formatRate } from "$lib/player/speed";
	import type { SwarmHealth } from "$lib/torrent/session-protocol";

	let {
		health,
		swarm,
		playbackRate,
	}: {
		health: StreamHealth | null;
		swarm: SwarmHealth | null;
		playbackRate: number;
	} = $props();

	let open = $state(false);

	const tagState = $derived(health?.state ?? "measuring");
	const ratioText = $derived(health?.ratio != null ? `${Math.min(99.9, health.ratio).toFixed(1)}×` : null);
	const rateText = $derived(health?.rate != null ? formatRateFixed(health.rate) : null);
	const escalation = $derived(swarm && ["joining", "joined", "unavailable"].includes(swarm.escalation) ? swarm.escalation : null);

	const relay = $derived.by(() => {
		if (!swarm || !escalation) return null;
		if (escalation === "joining") {
			if (swarm.reason === "slow") return "Slow download: asking the relay server to join…";
			if (swarm.reason === "few_peers") return "Few peers sending: asking the relay server to join…";
			return "Asking the relay server to join…";
		}
		if (escalation === "joined") return `Relay joined · ${swarm.inbound === 0 ? "waiting for peers" : `${swarm.inbound} ${swarm.inbound === 1 ? "peer" : "peers"}`}`;
		return "The relay server couldn't join";
	});

	const speed = $derived(playbackRate !== 1 ? ` at ${formatRate(playbackRate)}×` : "");
	const lines = $derived(
		tagState === "complete"
			? ["Complete: the whole video is recovered"]
			: [
					`Download: ${rateText ?? "measuring…"}`,
					`Needed: ${health?.needed != null ? formatRateFixed(health.needed) : "— (reading the video)"}${speed}`,
					...(relay ? [relay] : []),
				],
	);

	const summary = $derived.by(() => {
		if (tagState === "complete") return "Video fully recovered";
		if (tagState === "measuring" || !health) return "Measuring the download speed";
		if (health.level < 0.25) return "Download slower than the video";
		if (health.level < 0.75) return "Download about as fast as the video";
		return "Download faster than the video";
	});
	const label = $derived(
		tagState === "complete"
			? "Download complete"
			: tagState === "measuring" || !rateText
				? "Download speed: measuring"
				: `Download speed: ${rateText.replace("\u00a0", " ")}${ratioText ? `, ${ratioText.replace("×", " times")} what the video needs` : ""}`,
	);
</script>

<span
	class="inline-flex"
	data-testid="speed-tag"
	data-state={tagState}
	data-level={(health?.level ?? 0).toFixed(2)}
	data-ratio={health?.ratio != null ? health.ratio.toFixed(2) : ""}
	data-escalation={escalation ?? "none"}
>
	<span role="status" class="sr-only">{summary}</span>
	<Tooltip.Provider>
		<Tooltip.Root bind:open disableCloseOnTriggerClick>
			<Tooltip.Trigger>
				{#snippet child({ props })}
					<button
						{...mergeProps(props, { onclick: () => (open = !open) })}
						type="button"
						aria-label={label}
						class={cn(
							badgeVariants({ variant: "status" }),
							"min-w-28 tabular-nums sm:min-w-40",
							// A 44 px tall tap target on touch (design §7): the pill stays 20 px, the hit area reaches 14 px above and below it.
							"relative pointer-coarse:overflow-visible pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-3.5 pointer-coarse:after:content-['']",
						)}
						style:--status-color={health?.color ?? undefined}
					>
						<span aria-hidden="true">
							{#if tagState === "complete"}
								Complete
							{:else if tagState === "rate" && rateText}
								{rateText}{#if ratioText}<span class="max-sm:hidden">&nbsp;·&nbsp;{ratioText}</span>{/if}
							{:else}
								Measuring…
							{/if}
						</span>
					</button>
				{/snippet}
			</Tooltip.Trigger>
			<Tooltip.Content sideOffset={6} role="tooltip" data-testid="speed-tag-detail">
				<div class="flex flex-col gap-0.5 tabular-nums">
					{#each lines as line (line)}
						<p>{line}</p>
					{/each}
				</div>
			</Tooltip.Content>
		</Tooltip.Root>
	</Tooltip.Provider>
</span>
