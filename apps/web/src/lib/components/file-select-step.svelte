<script lang="ts">
	import { onMount } from "svelte";
	import type { TorrentFile } from "$lib/magnet/api";
	import { savedProgress, type SavedProgress } from "$lib/torrent/library";
	import FileName from "./file-name.svelte";
	import FileTree from "./file-tree.svelte";
	import PageShell from "./page-shell.svelte";

	let {
		name,
		infoHash,
		files,
		onSelect,
	}: {
		name: string;
		infoHash: string;
		files: { file: TorrentFile; index: number }[];
		onSelect: (index: number) => void;
	} = $props();

	let saved = $state.raw(new Map<number, SavedProgress>());

	onMount(() => {
		savedProgress(infoHash)
			.then((p) => (saved = p))
			.catch(() => {});
	});
</script>

<PageShell>
	<div>
		<h1 class="text-lg font-medium"><FileName {name} /></h1>
		<p class="text-muted-foreground text-sm">{files.length === 1 ? "1 video" : `${files.length} videos`} · pick one</p>
	</div>
	<FileTree {files} {onSelect} {saved} />
</PageShell>
