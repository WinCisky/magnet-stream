<script lang="ts" module>
	export type LibraryTab = "saved" | "history";
</script>

<script lang="ts">
	// The Library (docs/design.md §5.2, UX-05): tabs Saved | History. The tab
	// is the page's (`?library=`), switched through `onTab`. Saved: the videos
	// kept in OPFS, "Complete only", "Delete all". History: the torrents looked
	// up (history-db.ts), searched by name and info-hash, reopened (magnet
	// re-validated), removed or cleared. Names, magnets and info-hashes are
	// shown, never logged.
	import { onMount, untrack } from "svelte";
	import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
	import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
	import SearchIcon from "@lucide/svelte/icons/search";
	import { Button } from "$lib/components/ui/button/index.js";
	import { Input } from "$lib/components/ui/input/index.js";
	import { Switch } from "$lib/components/ui/switch/index.js";
	import * as Tabs from "$lib/components/ui/tabs/index.js";
	import { formatBytes } from "$lib/magnet/files";
	import {
		deleteAllSaved,
		deleteSavedFile,
		deleteSavedTorrent,
		libraryAvailable,
		listSaved,
		savedFileBytes,
		type SavedFile,
		type SavedLibrary,
	} from "$lib/torrent/library";
	import { historyStore, type HistoryEntry, type HistoryStore } from "$lib/history/history-db";
	import { entryName, openedAgo, reopenTarget } from "$lib/history/history-view";
	import { onPreferenceChange, readPreference } from "$lib/settings/preferences";
	import { diagnostics } from "$lib/diagnostics/recorder";
	import ConfirmDelete from "./confirm-delete.svelte";
	import DownloadButton from "./download-button.svelte";
	import EmptyState from "./empty-state.svelte";
	import FileName from "./file-name.svelte";
	import ListRow, { LIST_CLASS } from "./list-row.svelte";
	import PageShell from "./page-shell.svelte";
	import SavedBadge from "./saved-badge.svelte";

	let {
		tab,
		onTab,
		onOpen,
		onBack,
	}: {
		tab: LibraryTab;
		/** Another tab picked: the page updates the URL (replace) and `tab`. */
		onTab: (tab: LibraryTab) => void;
		/** `index` null: show the magnet's files to choose from. */
		onOpen: (magnet: string, index: number | null, from: LibraryTab) => void;
		onBack: () => void;
	} = $props();

	// --- Saved ---

	let library: SavedLibrary | null = $state.raw(null);
	/** The list couldn't be read (cleared when it is read again). */
	let listError: string | null = $state(null);
	/** The last delete failed. */
	let savedError: string | null = $state(null);
	/** A delete of the saved videos is running: the other delete buttons wait. */
	let deleting = $state(false);
	let completeOnly = $state(false);

	const count = $derived((library?.files.length ?? 0) + (library?.unnamed.length ?? 0));
	const totalBytes = $derived(library?.files.reduce((n, f) => n + f.savedBytes, 0) ?? 0);
	const partial = $derived(library?.files.filter((f) => !f.complete).length ?? 0);
	const shownFiles = $derived(library ? (completeOnly ? library.files.filter((f) => f.complete) : library.files) : []);
	/** Names of the saved files, to name the file a History entry last opened. */
	const savedNames = $derived(new Map(library?.files.map((f) => [`${f.infoHash}:${f.index}`, baseName(f.path)]) ?? []));

	async function loadSaved() {
		if (!libraryAvailable()) return;
		try {
			library = await listSaved();
			listError = null;
		} catch (e) {
			listError = e instanceof Error ? e.message : "Couldn't read the saved videos";
			diagnostics.error("saved list", listError);
		}
	}

	async function deleteSaved(all: boolean, run: () => Promise<void>) {
		deleting = true;
		savedError = null;
		try {
			await run();
			diagnostics.count(all ? "saved_deleted_all" : "saved_deleted_one");
		} catch (e) {
			savedError = e instanceof Error ? e.message : "Couldn't delete it";
			diagnostics.error("saved delete", savedError);
		} finally {
			deleting = false;
			await loadSaved();
		}
	}

	function fileKey(f: SavedFile): string {
		return `${f.infoHash}:${f.index}`;
	}

	function baseName(path: string): string {
		return path.split("/").at(-1) ?? path;
	}

	/** "Show / Season 1": the torrent and the folders the file sits in. Empty when the torrent is the file itself. */
	function where(f: SavedFile): string {
		if (f.path === f.torrentName) return "";
		const folders = f.path.split("/").slice(0, -1);
		return [f.torrentName, ...folders].join(" / ");
	}

	/** "Show / S1 · 1.4 GB" (the size alone for a one-file torrent), "896.00 KB of 2.50 MB" while partial. */
	function sizeText(f: SavedFile): string {
		return f.complete ? formatBytes(f.size) : `${formatBytes(f.savedBytes)} of ${formatBytes(f.size)}`;
	}

	// --- History ---

	/** Undefined: not opened yet; null: no IndexedDB. */
	let store: HistoryStore | null | undefined = $state.raw(undefined);
	/** Every entry (null until read). */
	let entries: HistoryEntry[] | null = $state.raw(null);
	/** The entries the search matches, for `matchedQuery`. */
	let matches: HistoryEntry[] | null = $state.raw(null);
	let matchedQuery = $state("");
	let query = $state("");
	/**
	 * What went wrong last: reading or searching (`list`, cleared by the next
	 * read or search that works), or an action (`action`: remove, clear, open;
	 * cleared by the next action or a new search).
	 */
	let historyError: { text: string; from: "list" | "action" } | null = $state(null);
	/** A remove or clear runs: the other delete buttons wait. */
	let historyBusy = $state(false);
	let tabsList: HTMLElement | null = $state(null);
	let incognito = $state(false);
	let now = $state(Date.now());
	let searchSeq = 0;

	const searching = $derived(query.trim() !== "");
	// While a first search runs, the full list stays (no spinner between keystrokes).
	const rows = $derived(searching ? (matches ?? entries) : entries);

	async function loadHistory() {
		try {
			store ??= await historyStore();
			entries = store ? await store.list() : [];
			if (historyError?.from === "list") historyError = null;
		} catch {
			historyError = { text: "Couldn't read the history.", from: "list" };
			diagnostics.error("history list", historyError.text);
			entries = [];
		}
		await runSearch(query, false);
	}

	/**
	 * Results for `q`; a later search wins over one still running. `typed`:
	 * the user changed the query (an action error goes too).
	 */
	async function runSearch(q: string, typed: boolean) {
		const seq = ++searchSeq;
		const worked = () => {
			if (historyError && (typed || historyError.from === "list")) historyError = null;
		};
		if (q.trim() === "" || !store) {
			matches = null;
			matchedQuery = q;
			worked();
			return;
		}
		try {
			const found = await store.search(q);
			if (seq !== searchSeq) return;
			matches = found;
			matchedQuery = q;
			worked();
		} catch {
			if (seq === searchSeq) historyError = { text: "Couldn't search the history.", from: "list" };
		}
	}

	async function removeEntry(run: (s: HistoryStore) => Promise<void>, counter: string) {
		if (!store || historyBusy) return;
		historyBusy = true;
		historyError = null;
		try {
			await run(store);
			diagnostics.count(counter);
		} catch {
			historyError = { text: "Couldn't change the history.", from: "action" };
			diagnostics.error("history delete", historyError.text);
		} finally {
			historyBusy = false;
		}
		await loadHistory();
	}

	/** Where focus goes when a delete took the last row (or the toolbar) away: the tab. */
	function tabFocus(): HTMLElement | null {
		return tabsList?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? null;
	}

	function openEntry(entry: HistoryEntry) {
		historyError = null;
		const target = reopenTarget(entry);
		if (!target) {
			historyError = { text: "This entry's magnet link isn't valid.", from: "action" };
			return;
		}
		onOpen(target.magnet, target.file, "history");
	}

	/** "opened 2 h ago · last: ep1.mkv": the file's name when it is saved here (the history keeps only its index). */
	function historyMeta(entry: HistoryEntry): string {
		const parts = [`opened ${openedAgo(entry.lastOpenedAt, now)}`];
		const last = entry.lastFile === null ? undefined : savedNames.get(`${entry.infoHash}:${entry.lastFile}`);
		// A one-file torrent's last file is the row's own name.
		if (last && last !== entryName(entry)) parts.push(`last: ${last}`);
		return parts.join(" · ");
	}

	$effect(() => {
		const q = query;
		// Only the query is tracked (runSearch reads and writes other state).
		untrack(() => void runSearch(q, true));
	});

	onMount(() => {
		incognito = readPreference("incognito");
		const stop = onPreferenceChange("incognito", (on) => (incognito = on));
		// "opened N min ago" moves on while the page is open.
		const clock = setInterval(() => (now = Date.now()), 30_000);
		void loadSaved();
		void loadHistory();
		return () => {
			stop();
			clearInterval(clock);
		};
	});
</script>

{#snippet loading()}
	<div class="text-muted-foreground flex items-center gap-2 text-sm">
		<LoaderCircleIcon class="size-4 animate-spin" />
		Loading…
	</div>
{/snippet}

{#snippet incognitoHint()}
	Incognito is on: nothing is being added.
{/snippet}

<PageShell>
	{#snippet actions()}
		<Button variant="outline" size="sm" onclick={onBack}>
			<ArrowLeftIcon />
			Back
		</Button>
	{/snippet}

	<h1 class="text-lg font-medium">Library</h1>

	<Tabs.Root value={tab} onValueChange={(v) => onTab(v === "history" ? "history" : "saved")} class="gap-4">
		<Tabs.List bind:ref={tabsList}>
			<Tabs.Trigger value="saved">Saved</Tabs.Trigger>
			<Tabs.Trigger value="history">History</Tabs.Trigger>
		</Tabs.List>

		<Tabs.Content value="saved" class="flex flex-col gap-2">
			{#if tab === "saved"}
				{#if !libraryAvailable()}
					<EmptyState>This browser doesn't let the page save anything (no origin private file system).</EmptyState>
				{:else}
					{#if library && count > 0}
						<div class="flex flex-wrap items-center gap-x-4 gap-y-2">
							<p class="text-muted-foreground text-xs tabular-nums max-sm:w-full" data-testid="saved-summary">
								{library.files.length} video{library.files.length === 1 ? "" : "s"} · {formatBytes(totalBytes)}{#if partial > 0}&nbsp;· {partial} partial{/if}
							</p>
							<div class="flex items-center gap-2 sm:ml-auto">
								<Switch id="library-complete-only" bind:checked={completeOnly} />
								<label for="library-complete-only" class="text-sm">Complete only</label>
								<ConfirmDelete
									label="Delete all"
									iconOnly={false}
									confirmText="Delete all"
									disabled={deleting}
									onConfirm={() => deleteSaved(true, deleteAllSaved)}
									fallbackFocus={tabFocus}
								/>
							</div>
						</div>
					{/if}

					{#if listError}
						<p class="text-destructive text-sm">{listError}</p>
					{/if}
					{#if savedError}
						<p class="text-destructive text-sm">{savedError}</p>
					{/if}

					{#if !library}
						{#if !listError}
							{@render loading()}
						{/if}
					{:else if count === 0}
						<EmptyState>
							Nothing saved yet. Turn on 'Save partial video chunks' in Preferences to keep what you watch.
						</EmptyState>
					{:else}
						{#if shownFiles.length > 0}
							<ul class={LIST_CLASS}>
								{#each shownFiles as f (fileKey(f))}
									<ListRow name={baseName(f.path)} onclick={() => onOpen(f.magnet, f.index, "saved")} slots={2}>
										{#snippet badge()}
											<SavedBadge progress={f} />
										{/snippet}
										{#snippet meta()}
											{#if where(f)}<FileName name={where(f)} /> · {/if}{sizeText(f)}
										{/snippet}
										{#snippet actions()}
											{#if f.complete}
												<DownloadButton name={baseName(f.path)} size={f.size} open={() => savedFileBytes(f.infoHash, f.index)} />
											{/if}
											<ConfirmDelete
												label={`Delete ${f.path}`}
												disabled={deleting}
												onConfirm={() => deleteSaved(false, () => deleteSavedFile(f.infoHash, f.index))}
												fallbackFocus={tabFocus}
											/>
										{/snippet}
									</ListRow>
								{/each}
							</ul>
						{:else if completeOnly}
							<EmptyState>No complete video yet.</EmptyState>
						{/if}

						{#if library.unnamed.length > 0 && !completeOnly}
							<p class="text-muted-foreground mt-2 text-xs">
								Saved before names were recorded. Open one to see its files; the video you pick is listed by name from
								then on.
							</p>
							<ul class={LIST_CLASS}>
								{#each library.unnamed as t (t.infoHash)}
									<ListRow name={t.infoHash} onclick={() => onOpen(`magnet:?xt=urn:btih:${t.infoHash}`, null, "saved")} slots={2}>
										{#snippet meta()}
											{t.pieces} piece{t.pieces === 1 ? "" : "s"} saved
										{/snippet}
										{#snippet actions()}
											<ConfirmDelete
												label={`Delete ${t.infoHash}`}
												disabled={deleting}
												onConfirm={() => deleteSaved(false, () => deleteSavedTorrent(t.infoHash))}
												fallbackFocus={tabFocus}
											/>
										{/snippet}
									</ListRow>
								{/each}
							</ul>
						{/if}
					{/if}
				{/if}
			{/if}
		</Tabs.Content>

		<Tabs.Content value="history" class="flex flex-col gap-2">
			{#if tab === "history"}
				{#if store === null}
					<EmptyState>This browser doesn't let the page keep a history (no IndexedDB).</EmptyState>
				{:else if entries === null}
					{@render loading()}
				{:else if entries.length === 0}
					<EmptyState>
						Nothing here yet.{#if incognito}{" "}{@render incognitoHint()}{/if}
					</EmptyState>
					{#if historyError}
						<p class="text-destructive text-sm">{historyError.text}</p>
					{/if}
				{:else}
					<div class="flex flex-wrap items-center gap-2">
						<div class="relative w-full sm:max-w-sm">
							<SearchIcon class="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2" />
							<Input
								type="text"
								role="searchbox"
								enterkeyhint="search"
								bind:value={query}
								placeholder="Search by name or info-hash"
								aria-label="Search the history"
								autocomplete="off"
								spellcheck={false}
								class="pl-8"
							/>
						</div>
						<div class="sm:ml-auto">
							<ConfirmDelete
								label="Clear history"
								iconOnly={false}
								confirmText="Clear history"
								workingText="Clearing…"
								disabled={historyBusy}
								onConfirm={() => removeEntry((s) => s.clear(), "history_cleared")}
								fallbackFocus={tabFocus}
							/>
						</div>
					</div>

					{#if incognito}
						<p class="text-muted-foreground text-xs">{@render incognitoHint()}</p>
					{/if}
					{#if historyError}
						<p class="text-destructive text-sm">{historyError.text}</p>
					{/if}

					{#if rows === null}
						{@render loading()}
					{:else if rows.length === 0}
						<EmptyState>No match for '{matchedQuery.trim()}'.</EmptyState>
					{:else}
						<ul class={LIST_CLASS}>
							{#each rows as entry (entry.infoHash)}
								<ListRow name={entryName(entry)} onclick={() => openEntry(entry)}>
									{#snippet meta()}
										{historyMeta(entry)}
									{/snippet}
									{#snippet actions()}
										<ConfirmDelete
											label={`Remove ${entryName(entry)} from History`}
											disabled={historyBusy}
											onConfirm={() => removeEntry((s) => s.remove(entry.infoHash), "history_removed_one")}
											fallbackFocus={tabFocus}
										/>
									{/snippet}
								</ListRow>
							{/each}
						</ul>
					{/if}
				{/if}
			{/if}
		</Tabs.Content>
	</Tabs.Root>
</PageShell>
