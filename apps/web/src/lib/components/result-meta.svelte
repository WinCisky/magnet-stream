<script lang="ts">
	import ArrowDownIcon from "@lucide/svelte/icons/arrow-down";
	import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
	import GlobeIcon from "@lucide/svelte/icons/globe";
	import type { Row } from "@magnet-stream/search-plugin";
	import { Badge } from "$lib/components/ui/badge/index.js";
	import { formatBytes } from "$lib/magnet/files";
	import { flagUrl } from "$lib/search/flags";
	import type { ReleaseInfo } from "$lib/search/release-title";
	import { counted, rowOrigin } from "$lib/search/results-view";

	let { row, info }: { row: Row; info: ReleaseInfo } = $props();

	const MOST_FLAGS = 4;
	const tags = $derived([info.codec, info.source, info.audio, ...info.hdr].filter((tag) => tag !== undefined));
	const unnamed = $derived(info.multi && info.languages.length < 2);
	const languages = $derived([...info.languages.map((l) => l.name), ...(unnamed ? ["several languages"] : [])].join(", "));
	const origin = $derived(rowOrigin(row));
</script>

<span class="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 pt-1">
	{#if info.resolution || tags.length > 0 || languages}
		<span class="flex flex-wrap items-center gap-1" data-testid="release-badges">
			{#if info.resolution}<Badge>{info.resolution}p</Badge>{/if}
			{#each tags as tag (tag)}<Badge variant="outline">{tag}</Badge>{/each}
			{#if languages}
				<Badge variant="outline" title="Audio: {languages}">
					<GlobeIcon />
					<span class="sr-only">Audio: {languages}</span>
					{#each info.languages.slice(0, MOST_FLAGS) as { code, flag } (code)}
						<span class="inline-flex items-center gap-1" aria-hidden="true"><img src={flagUrl(flag)} alt="" class="ring-border h-2.5 w-[15px] rounded-[2px] ring-1" />{code}</span>
					{/each}
					{#if info.languages.length > MOST_FLAGS}<span aria-hidden="true">+{info.languages.length - MOST_FLAGS}</span>{/if}
					{#if unnamed}<span aria-hidden="true">Multi</span>{/if}
				</Badge>
			{/if}
		</span>
	{/if}
	{#if row.size !== undefined}<span class="whitespace-nowrap">{formatBytes(row.size)}</span>{/if}
	{#if row.seeders !== undefined}
		<span class={["inline-flex items-center gap-0.5 whitespace-nowrap", row.seeders > 0 && "text-seeders"]} title="Seeders">
			<ArrowUpIcon class="size-3" /><span aria-hidden="true">{row.seeders.toLocaleString("en")}</span><span class="sr-only">{counted(row.seeders, "seeder")}</span>
		</span>
	{/if}
	{#if row.leechers !== undefined}
		<span class={["inline-flex items-center gap-0.5 whitespace-nowrap", row.leechers > 0 && "text-leechers"]} title="Leechers">
			<ArrowDownIcon class="size-3" /><span aria-hidden="true">{row.leechers.toLocaleString("en")}</span><span class="sr-only">{counted(row.leechers, "leecher")}</span>
		</span>
	{/if}
	<span class="wrap-anywhere">
		{#if origin.date}<span class="whitespace-nowrap" title="When the torrent was published"><span class="sr-only">published{" "}</span>{origin.date} ·</span>{" "}{/if}<bdi>{origin.plugins}</bdi>
	</span>
</span>
