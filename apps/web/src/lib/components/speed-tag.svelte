<script lang="ts">
	import { formatRateFixed } from "$lib/magnet/files";
	import type { StreamHealth } from "$lib/player/health";
	import type { SwarmHealth } from "$lib/torrent/session-protocol";

	let {
		health,
		swarm,
	}: {
		health: StreamHealth | null;
		swarm: SwarmHealth | null;
	} = $props();

	const tagState = $derived(health?.state ?? "measuring");
	// Always a rate, 0.0 KB/s until one is measured.
	const text = $derived(tagState === "complete" ? "Complete" : formatRateFixed(health?.rate ?? 0));
	const escalation = $derived(swarm && ["joining", "joined", "unavailable"].includes(swarm.escalation) ? swarm.escalation : null);

	const summary = $derived.by(() => {
		if (tagState === "complete") return "Video fully recovered";
		if (tagState === "measuring" || !health) return "Measuring the download speed";
		if (health.level < 0.25) return "Download slower than the video";
		if (health.level < 0.75) return "Download about as fast as the video";
		return "Download faster than the video";
	});
</script>

<!--
	Inline text, set inside the "NN.N % recovered" line by the caller: it shares that line's baseline and
	spacing. A fixed width, left-aligned: 0.0 KB/s, 999.9 MB/s and Complete take the same room (no layout shift).
-->
<span
	class="inline-block w-[12ch] text-left text-sm font-normal whitespace-nowrap text-muted-foreground tabular-nums"
	data-testid="speed-tag"
	data-state={tagState}
	data-level={(health?.level ?? 0).toFixed(2)}
	data-ratio={health?.ratio != null ? health.ratio.toFixed(2) : ""}
	data-escalation={escalation ?? "none"}
	><span
		aria-hidden="true"
		class="mr-1.5 inline-block size-1.5 rounded-full bg-muted-foreground align-middle"
		style:background-color={health?.color ?? undefined}
	></span>{text}</span
><span role="status" class="sr-only">{summary}</span>
