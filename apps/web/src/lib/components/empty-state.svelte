<script lang="ts">
	// EmptyState (docs/design.md §4.2): one muted sentence, left-aligned, plus
	// an action only if one helps.
	import type { Snippet } from "svelte";

	let { children, action }: { children: Snippet; action?: Snippet } = $props();
</script>

<div class="flex flex-col items-start gap-2">
	<p class="text-muted-foreground text-sm">{@render children()}</p>
	{@render action?.()}
</div>
