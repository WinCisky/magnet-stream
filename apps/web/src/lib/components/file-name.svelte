<script lang="ts">
	import { nameParts } from "$lib/magnet/files";

	let { name, class: className = "" }: { name: string; class?: string } = $props();
</script>

<!-- bdi: a right-to-left name keeps its order, and the page its alignment. -->
<span class="wrap-anywhere {className}"><bdi>{#each nameParts(name) as part, i (i)}{part}<wbr />{/each}</bdi></span>
