<script lang="ts">
	// Saved ✓ / Partial · NN % (docs/design.md §4.1 Badge).
	import CheckIcon from "@lucide/svelte/icons/check";
	import { Badge } from "$lib/components/ui/badge/index.js";
	import { partialPercent } from "$lib/magnet/files";
	import type { SavedProgress } from "$lib/torrent/library";

	let { progress }: { progress: SavedProgress } = $props();
</script>

{#if progress.complete}
	<Badge variant="secondary"><CheckIcon />Saved</Badge>
{:else}
	<Badge variant="dashed" class="tabular-nums">Partial · {partialPercent(progress.savedBytes, progress.size)}</Badge>
{/if}
