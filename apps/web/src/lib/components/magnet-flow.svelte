<script lang="ts">
	import { onMount, tick } from "svelte";
	import { cleanQuery, type Plugin, type Row } from "@magnet-stream/search-plugin";
	import { ModeWatcher } from "mode-watcher";
	import { PageSession } from "$lib/torrent/page-session";
	import { TorrentInputError, readTorrentFile } from "$lib/torrent/torrent-input";
	import { diagnostics } from "$lib/diagnostics/recorder";
	import { historyRecorder } from "$lib/history/history-recorder";
	import { sweepEphemeral } from "$lib/torrent/library";
	import { REFUSED, readBar } from "$lib/flow/bar";
	import { Lookup, NOT_LOOKING, type LookupRequest, type LookupState, type OpenTorrent } from "$lib/flow/lookup";
	import { ResultPick, type Picked } from "$lib/flow/pick";
	import { needsRewrite, parseRoute, routeUrl, type LibraryTab, type Route } from "$lib/flow/route";
	import { KeptSearch, type ShownSearch } from "$lib/search/kept-search";
	import { search } from "$lib/search/plugin-client";
	import { pluginStore } from "$lib/search/plugin-store";
	import MagnetInputStep from "./magnet-input-step.svelte";
	import FileSelectStep from "./file-select-step.svelte";
	import FileViewStep from "./file-view-step.svelte";
	import LibraryStep from "./library-step.svelte";
	import PluginsStep from "./plugins-step.svelte";
	import ResultsStep from "./results-step.svelte";
	import TopBar from "./top-bar.svelte";

	let step = $state<"input" | "results" | "select" | "view" | "library" | "plugins">("input");
	let libraryTab = $state<LibraryTab>("saved");
	let inputValue = $state("");
	let error = $state<string | null>(null);
	/** What failed on the home page. In search mode its magnet isn't in the box, so Retry has to outlive the session. */
	let failedHere: LookupRequest | null = $state.raw(null);
	let lookupState: LookupState = $state.raw(NOT_LOOKING);
	let opened: OpenTorrent | null = $state.raw(null);
	let selectedFileIndex = $state<number | null>(null);
	/** Those that are on; null until they have been read, which the prerendered page can't do. */
	let plugins: Plugin[] | null = $state.raw(null);
	let results: ShownSearch | null = $state.raw(null);
	let picked: Picked | null = $state.raw(null);

	const searching = $derived(plugins !== null && plugins.length > 0);
	const selectedFile = $derived(opened && selectedFileIndex != null ? opened.metadata.files[selectedFileIndex] : null);

	const lookup = new Lookup({ open: () => new PageSession(), diagnostics, onChange: (state) => (lookupState = state) });
	const picks = new ResultPick({ lookup, diagnostics, onChange: (now) => (picked = now) });
	const kept = new KeptSearch({
		onChange: (shown) => (results = shown),
		isOn: (plugin) => plugins?.some((p) => p.address === plugin.address) === true,
		search: async (...request) => {
			const outcome = await search(...request);
			if (!outcome.ok) diagnostics.count(`search_failed_${outcome.failure.code}`);
			return outcome;
		},
	});

	function updateUrl(route: Route, mode: "push" | "replace") {
		const newHref = routeUrl(route, window.location.href);
		if (mode === "push") {
			history.pushState({}, "", newHref);
		} else if (newHref !== window.location.href) {
			history.replaceState({}, "", newHref);
		}
	}

	function navigate(route: Route) {
		updateUrl(route, "push");
		syncFromUrl();
	}

	/** Home and Library, in the bar of every page. The page already shown is no new entry, and home starts afresh. */
	function navigateTo(page: "home" | "library") {
		const route: Route = page === "home" ? { page } : { page, tab: "saved" };
		const shown = step === page || routeUrl(route, window.location.href) === window.location.href;
		if (page === "library") {
			if (!shown) diagnostics.count("library_opened");
			// Left for the Library, the player's torrent is closed, as it is for home: nothing stays connected.
			if (opened) {
				lookup.close();
				opened = null;
			}
		}
		updateUrl(route, shown ? "replace" : "push");
		syncFromUrl();
	}

	function recordOpened(file: number | null) {
		if (!opened) return;
		const { magnet, metadata } = opened;
		void historyRecorder.record({ infoHash: metadata.info_hash, magnet, name: metadata.name, file });
	}

	function showFile(file: number) {
		selectedFileIndex = file;
		step = "view";
	}

	/** Plays a file of a torrent just looked up, or lists its videos for null. */
	function openTorrent(torrent: OpenTorrent, file: number | null, mode: "push" | "replace") {
		opened = torrent;
		if (file === null) {
			step = "select";
			diagnostics.count("file_list_shown");
			updateUrl({ page: "magnet", magnet: torrent.magnet }, mode);
		} else {
			showFile(file);
			updateUrl({ page: "magnet", magnet: torrent.magnet, file }, mode);
		}
		recordOpened(file);
	}

	/**
	 * Looks a torrent up on the home page. "replace": the address is already the torrent's, and
	 * becomes home's if it fails. `box` is what the search box holds after a failure.
	 */
	async function look(request: LookupRequest, mode: "push" | "replace", box = "") {
		inputValue = request.magnet;
		error = null;
		failedHere = null;
		opened = null;
		step = "input";
		const outcome = await lookup.look(request);
		if (!outcome) return;
		if (outcome.ok) return openTorrent(outcome.torrent, outcome.file, mode);
		error = outcome.message;
		failedHere = lookup.state.failed;
		if (searching) inputValue = box;
		if (mode === "replace") updateUrl({ page: "home" }, "replace");
	}

	/** Notes where the results are left, and for which row, so that they come back as they were. */
	function leaveResults(row: string | null) {
		if (step === "results" && results) Object.assign(results.place, { scrollY: window.scrollY, row });
	}

	async function pick(row: Row) {
		const outcome = await picks.pick(row);
		if (!outcome) return;
		leaveResults(row.key);
		openTorrent(outcome.torrent, outcome.file, "push");
		await tick();
		window.scrollTo(0, 0);
	}

	function syncFromUrl() {
		const url = new URL(window.location.href);
		const route = parseRoute(url);
		leaveResults(null);
		picks.cancel();
		error = null;
		failedHere = null;

		if (route.page === "library" || route.page === "plugins") {
			lookup.cancel();
			step = route.page;
			if (route.page === "library") libraryTab = route.tab;
			if (needsRewrite(url, route)) updateUrl(route, "replace");
			return;
		}

		if (route.page === "magnet") return openAddress(route.magnet, route.file);

		lookup.close();
		opened = null;
		if (route.page === "search") {
			const query = cleanQuery(route.query);
			if (query.ok && plugins && searching) {
				kept.resume(query.value, plugins);
				step = "results";
				return;
			}
			updateUrl({ page: "home" }, "replace");
		}
		inputValue = "";
		step = "input";
	}

	function openAddress(magnet: string, file?: number) {
		if (opened?.magnet !== magnet) {
			void look({ magnet, file: file ?? null }, "replace");
			return;
		}
		const { videos } = opened;
		if (file !== undefined && videos.some((v) => v.index === file)) {
			showFile(file);
			recordOpened(file);
		} else if (videos.length === 1) {
			showFile(videos[0].index);
			updateUrl({ page: "magnet", magnet, file: videos[0].index }, "replace");
		} else if (file === undefined) {
			step = "select";
		} else {
			lookup.close();
			opened = null;
			error = "File not found in this magnet.";
			step = "input";
			updateUrl({ page: "home" }, "replace");
		}
	}

	/** Uses what is typed on the home page or on the results. Returns why it can't be used, if it can't. */
	function submit(text: string): string | null {
		const typed = readBar(text, searching);
		if (!typed) return null;
		if ("refused" in typed) {
			if (searching) failedHere = null;
			if (typed.refused === "not_a_magnet") diagnostics.count("invalid_magnet");
			return REFUSED[typed.refused];
		}
		if ("query" in typed) {
			searchFor(typed.query);
			return null;
		}
		const { magnet } = typed;
		diagnostics.count("magnet_submitted");
		const { failed } = lookupState;
		if (step === "results") navigate({ page: "magnet", magnet });
		else void look({ magnet, file: failed?.magnet === magnet ? failed.file : null }, "push", text);
		return null;
	}

	function searchFor(query: string) {
		if (!plugins) return;
		diagnostics.count("search_submitted");
		const again = step === "results" && results?.query === query;
		picks.cancel();
		lookup.close();
		kept.start(query, plugins);
		updateUrl({ page: "search", query }, again ? "replace" : "push");
		step = "results";
	}

	async function handleFile(file: File) {
		if (lookupState.looking) return;
		error = null;
		const input = await readTorrentFile(file).catch((e: unknown) => (e instanceof TorrentInputError ? e.message : "The .torrent file couldn't be read."));
		// Too late, once another lookup has started or the user has left.
		if (lookupState.looking || step !== "input") return;
		if (typeof input === "string") {
			diagnostics.count("invalid_torrent_file");
			error = input;
			return;
		}
		diagnostics.count("torrent_file_opened");
		void look({ magnet: input.magnet, file: null, torrent: input.bytes }, "push", inputValue);
	}

	function handleRetry() {
		if (!failedHere) return;
		diagnostics.count("lookup_retried");
		void look(failedHere, "replace", inputValue);
	}

	function handleSelect(index: number) {
		if (!opened) return;
		diagnostics.count(step === "view" ? "other_video_picked" : "file_picked");
		showFile(index);
		recordOpened(index);
		updateUrl({ page: "magnet", magnet: opened.magnet, file: index }, "push");
	}

	function readPlugins() {
		plugins = pluginStore.list().filter((p) => p.on);
		if (plugins.length > 0) return;
		kept.end();
		if (step === "results") syncFromUrl();
	}

	onMount(() => {
		diagnostics.start();
		void sweepEphemeral().then((result) => {
			document.documentElement.dataset.sweep = result ? `${result.deleted} ${result.kept}` : "none";
		});
		readPlugins();
		syncFromUrl();
		const stopPlugins = pluginStore.onChange(readPlugins);
		window.addEventListener("popstate", syncFromUrl);
		return () => {
			stopPlugins();
			window.removeEventListener("popstate", syncFromUrl);
			picks.cancel();
			lookup.close();
			kept.end();
		};
	});
</script>

<ModeWatcher />

<div class="flex min-h-dvh flex-col">
	<TopBar current={step === "library" ? "library" : step === "input" ? "home" : null} onNavigate={navigateTo} />
	{#if step === "library"}
		<LibraryStep
			tab={libraryTab}
			onTab={(tab) => {
				// A tab switch replaces the entry: back leaves the Library.
				libraryTab = tab;
				updateUrl({ page: "library", tab }, "replace");
			}}
			onOpen={(magnet, file, from) => {
				diagnostics.count(from === "history" ? "history_entry_opened" : "saved_video_opened");
				navigate(file === null ? { page: "magnet", magnet } : { page: "magnet", magnet, file });
			}}
		/>
	{:else if step === "plugins"}
		<PluginsStep />
	{:else if step === "results" && results}
		<ResultsStep
			search={results}
			{picked}
			progress={lookupState.progress}
			onSearch={submit}
			onPick={(row) => void pick(row)}
			onSort={(order) => kept.setOrder(order)}
			onFilter={(filter) => kept.setFilter(filter)}
			onMore={() => kept.showMore()}
			onRetry={() => kept.retry()}
		/>
	{:else if step === "select" && opened}
		<FileSelectStep name={opened.metadata.name} infoHash={opened.metadata.info_hash} files={opened.videos} onSelect={handleSelect} />
	{:else if step === "view" && opened && selectedFile && selectedFileIndex != null}
		{#key `${opened.magnet}#${selectedFileIndex}`}
			<FileViewStep
				file={selectedFile}
				fileIndex={selectedFileIndex}
				files={opened.videos}
				allFiles={opened.metadata.files}
				torrentName={opened.metadata.name}
				magnet={opened.magnet}
				infoHash={opened.metadata.info_hash}
				session={opened.session}
				knownMeta={opened.meta}
				seeders={opened.seeders}
				onSelect={handleSelect}
			/>
		{/key}
	{:else}
		<MagnetInputStep
			bind:value={inputValue}
			verifying={lookupState.looking}
			{error}
			progress={lookupState.progress}
			pluginsOn={plugins?.length ?? null}
			onSubmit={() => (error = submit(inputValue))}
			onRetry={failedHere && (searching || lookupState.failed) ? handleRetry : undefined}
			onFile={(file) => void handleFile(file)}
			onShowPlugins={() => navigate({ page: "plugins" })}
		/>
	{/if}
</div>
