<script lang="ts">
	import { tick, untrack } from "svelte";
	import ArrowUpDownIcon from "@lucide/svelte/icons/arrow-up-down";
	import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
	import HouseIcon from "@lucide/svelte/icons/house";
	import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
	import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
	import SearchIcon from "@lucide/svelte/icons/search";
	import type { Row } from "@magnet-stream/search-plugin";
	import { mergeProps } from "bits-ui";
	import { Button } from "$lib/components/ui/button/index.js";
	import * as DropdownMenu from "$lib/components/ui/dropdown-menu/index.js";
	import { Input } from "$lib/components/ui/input/index.js";
	import * as Tooltip from "$lib/components/ui/tooltip/index.js";
	import type { Picked } from "$lib/flow/pick";
	import type { ShownSearch } from "$lib/search/kept-search";
	import { failedLines } from "$lib/search/messages";
	import { SORT_LABELS, moreButton, rowMeta, searchStatus, type SortOrder } from "$lib/search/results-view";
	import { progressText, type LookupProgress } from "$lib/torrent/lookup-wait";
	import EmptyState from "./empty-state.svelte";
	import ListRow, { LIST_CLASS } from "./list-row.svelte";
	import PageShell from "./page-shell.svelte";

	let {
		search,
		picked,
		progress,
		onSearch,
		onPick,
		onSort,
		onMore,
		onRetry,
		onHome,
	}: {
		search: ShownSearch;
		picked: Picked | null;
		progress: LookupProgress | null;
		/** Returns why the text can't be used, if it can't. */
		onSearch: (text: string) => string | null;
		onPick: (row: Row) => void;
		onSort: (order: SortOrder) => void;
		onMore: () => void;
		/** Asks the plugins that failed again. */
		onRetry: () => void;
		onHome: () => void;
	} = $props();

	let typed = $state("");
	let error = $state<string | null>(null);
	let tipOpen = $state(false);
	let title: HTMLHeadingElement | null = $state(null);
	let form: HTMLFormElement | null = $state(null);
	let list: HTMLUListElement | null = $state(null);
	let moreEl: HTMLElement | null = $state(null);

	const place = $derived(search.place);
	const rows = $derived(search.snapshot.rows);
	const status = $derived(searchStatus(search.snapshot));
	const failed = $derived(failedLines(search.snapshot.plugins));
	const more = $derived(moreButton(search.snapshot));
	const empty = $derived(!typed.trim());
	const pickedKey = $derived(picked?.key);
	const doing = $derived.by(() => {
		if (picked?.status === "looking") return progressText(progress);
		const text = picked?.status === "asking" ? `Asking ${picked.plugin} for the torrent…` : picked?.status === "failed" ? picked.message : "";
		return { long: text, short: text, said: text };
	});

	function focusRow(at: number) {
		list?.children[at]?.querySelector("button")?.focus({ preventScroll: true });
	}

	function focusTitle() {
		title?.focus({ preventScroll: true });
	}

	// Another search, or the one that was left: it shows as it was, with the focus on the row it was left for.
	$effect(() => {
		const { row, scrollY } = place;
		untrack(() => {
			typed = search.query;
			error = null;
			window.scrollTo(0, scrollY);
			const at = row === null ? -1 : rows.findIndex((r) => r.key === row);
			if (at >= 0) focusRow(at);
			// Whoever searches from the field goes on typing there, but on a touch screen the keyboard would cover the list.
			else if (!form?.contains(document.activeElement) || matchMedia("(pointer: coarse)").matches) focusTitle();
		});
	});

	$effect.pre(() => {
		if (more || untrack(() => moreEl === null || document.activeElement !== moreEl)) return;
		void tick().then(() => focusRow(rows.length - 1));
	});

	function submit(event: SubmitEvent) {
		event.preventDefault();
		if (!empty) error = onSearch(typed);
	}

	function pressSearch(event: MouseEvent) {
		if (!empty) return;
		event.preventDefault();
		event.stopPropagation();
		tipOpen = true;
	}
</script>

{#snippet failures()}
	{#if failed.lines.length > 0}
		<div class="flex items-center gap-x-4 gap-y-2 max-sm:flex-col max-sm:items-start" data-testid="failed-plugins">
			<div class="text-destructive min-w-0 flex-1 text-xs wrap-anywhere">
				{#each failed.lines as { name, what }, i (i)}
					<p><bdi>{name}</bdi>: {what}</p>
				{/each}
				{#if failed.others}<p>{failed.others}</p>{/if}
			</div>
			<Button
				variant="outline"
				size="sm"
				aria-label="Retry the plugins that failed"
				onclick={() => {
					onRetry();
					if (rows.length > 0) focusRow(rows.length - 1);
					else focusTitle();
				}}
			>
				Retry
			</Button>
		</div>
	{/if}
{/snippet}

<PageShell>
	{#snippet actions()}
		<Button variant="outline" size="icon-sm" onclick={onHome} aria-label="Home" title="Home">
			<HouseIcon />
		</Button>
	{/snippet}

	<h1 bind:this={title} tabindex="-1" class="text-lg font-medium outline-none">Search results</h1>

	<div class="flex flex-col gap-2">
		<form bind:this={form} onsubmit={submit} class="flex items-center gap-2">
			<div class="relative min-w-0 flex-1">
				<SearchIcon class="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2" />
				<Input
					bind:value={typed}
					oninput={() => (error = null)}
					type="text"
					role="searchbox"
					enterkeyhint="search"
					autocomplete="off"
					spellcheck={false}
					aria-label="Search for a video"
					aria-invalid={error ? "true" : undefined}
					aria-describedby={error ? "search-error" : undefined}
					class="pl-8"
				/>
			</div>
			<Tooltip.Provider>
				<Tooltip.Root bind:open={tipOpen} disableCloseOnTriggerClick disabled={!empty}>
					<Tooltip.Trigger>
						{#snippet child({ props })}
							<Button {...mergeProps(props, { onclick: pressSearch })} type="submit" size="sm" aria-disabled={empty ? "true" : undefined}>Search</Button>
						{/snippet}
					</Tooltip.Trigger>
					<Tooltip.Content sideOffset={8} collisionPadding={8} role="tooltip">Type what to search for first</Tooltip.Content>
				</Tooltip.Root>
			</Tooltip.Provider>
		</form>
		{#if error}
			<p id="search-error" role="alert" class="text-destructive text-sm">{error}</p>
		{/if}
	</div>

	<div class="flex flex-col gap-2">
		<div class="flex flex-wrap items-center gap-x-4 gap-y-2">
			<p class="text-muted-foreground flex items-start gap-2 text-xs tabular-nums max-sm:w-full" aria-live="polite" data-testid="search-status">
				{#if search.snapshot.searching && rows.length === 0}
					<LoaderCircleIcon class="size-4 shrink-0 animate-spin" />
				{/if}
				<span>{status}</span>
			</p>
			{#if rows.length > 0}
				<DropdownMenu.Root>
					<DropdownMenu.Trigger>
						{#snippet child({ props })}
							<Button {...props} variant="ghost" size="sm" class="sm:ml-auto">
								<ArrowUpDownIcon />
								Sort: {SORT_LABELS[search.snapshot.order]}
								<ChevronDownIcon />
							</Button>
						{/snippet}
					</DropdownMenu.Trigger>
					<DropdownMenu.Content align="end">
						<DropdownMenu.Label>Sort by</DropdownMenu.Label>
						<DropdownMenu.RadioGroup bind:value={() => search.snapshot.order, (order) => onSort(order as SortOrder)}>
							{#each Object.entries(SORT_LABELS) as [order, label] (order)}
								<DropdownMenu.RadioItem value={order}>{label}</DropdownMenu.RadioItem>
							{/each}
						</DropdownMenu.RadioGroup>
					</DropdownMenu.Content>
				</DropdownMenu.Root>
			{/if}
		</div>

		{#if rows.length === 0}{@render failures()}{/if}

		{#if rows.length > 0}
			<ul class={LIST_CLASS} bind:this={list}>
				{#each rows as row, i (row.key)}
					{@const state = row.key === pickedKey ? picked : null}
					<ListRow name={row.title} onclick={() => onPick(row)} current={state !== null}>
						{#snippet meta()}
							<span class="block wrap-anywhere">
								{#each rowMeta(row) as { kind, text } (kind)}
									{#if kind === "plugins"}<bdi>{text}</bdi>{:else if kind === "date"}<span class="whitespace-nowrap" title="When the torrent was published"><span class="sr-only">published{" "}</span>{text} ·</span>{" "}{:else}<span class={["whitespace-nowrap", kind === "leechers" && "max-sm:hidden"]}>{text} ·</span>{" "}{/if}
								{/each}
							</span>
							{#if state}
								<span class={["block min-h-12 wrap-anywhere sm:min-h-4", state.status === "failed" && "text-destructive"]} data-testid="picked-status">
									<span class="max-sm:hidden">{doing.long}</span>
									<span class="sm:hidden">{doing.short}</span>
								</span>
							{/if}
						{/snippet}
						{#snippet actions()}
							{#if state?.status === "failed"}
								{#if state.retry}
									<Button
										variant="ghost"
										size="icon-sm"
										aria-label={`Retry ${row.title}`}
										onclick={() => {
											onPick(row);
											focusRow(i);
										}}
									>
										<RotateCwIcon />
									</Button>
								{/if}
							{:else if state}
								<span class="flex size-8 items-center justify-center"><LoaderCircleIcon class="text-muted-foreground size-4 animate-spin" /></span>
							{/if}
						{/snippet}
					</ListRow>
				{/each}
			</ul>
		{:else if !search.snapshot.searching && search.snapshot.plugins.some((p) => p.status === "answered")}
			<EmptyState>No results for '{search.query}'.</EmptyState>
		{/if}
		<p class="sr-only" aria-live="polite">{doing.said}</p>

		{#if more}
			<Button bind:ref={moreEl} variant="outline" size="sm" class="mt-2 self-start" aria-disabled={more.busy ? "true" : undefined} onclick={() => !more.busy && onMore()}>
				{#if more.busy}<LoaderCircleIcon class="animate-spin" />{/if}
				{more.label}
			</Button>
		{/if}

		{#if rows.length > 0}{@render failures()}{/if}
	</div>
</PageShell>
