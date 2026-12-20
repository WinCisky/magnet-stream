<script lang="ts">
	import { nameParts } from "$lib/magnet/files";

	let { name, class: className = "" }: { name: string; class?: string } = $props();
</script>

<span class="wrap-anywhere {className}">{#each nameParts(name) as part, i (i)}{part}<wbr />{/each}</span>
