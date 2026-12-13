<script lang="ts">
	import { onMount } from "svelte";
	import { ModeWatcher } from "mode-watcher";
	import type { Metainfo } from "@magnet-stream/engine/metainfo";
	import { LOOKUP_CAP_MS, type TorrentMetadata } from "$lib/magnet/api";
	import { LookupFailedError, PageSession, type LookupResult } from "$lib/torrent/page-session";
	import { TorrentInputError, readTorrentFile } from "$lib/torrent/torrent-input";
	import type { LookupProgress } from "$lib/torrent/lookup-wait";
	import { isVideoFile } from "$lib/magnet/files";
	import { diagnostics, type SessionRecorder } from "$lib/diagnostics/recorder";
	import { historyRecorder } from "$lib/history/history-recorder";
	import { sweepEphemeral } from "$lib/torrent/library";
	import MagnetInputStep from "./magnet-input-step.svelte";
	import FileSelectStep from "./file-select-step.svelte";
	import FileViewStep from "./file-view-step.svelte";
	import LibraryStep, { type LibraryTab } from "./library-step.svelte";

	let inputValue = $state("");
	let step = $state<"input" | "select" | "view" | "library">("input");
	/** The Library's tab (`?library=`). */
	let libraryTab = $state<LibraryTab>("saved");
	let verifying = $state(false);
	let verifyPhase = $state<"metadata" | "seeders" | null>(null);
	let error = $state<string | null>(null);
	let metadata = $state<TorrentMetadata | null>(null);
	let seedersCount = $state<number | null>(null);
	let selectedFileIndex = $state<number | null>(null);
	let currentMagnet = $state<string | null>(null);
	let lookupProgress = $state<LookupProgress | null>(null);
	/** A lookup failed and its session waits for a retry: the magnet and file asked for. */
	let failed = $state<{ magnet: string; file: number | null } | null>(null);

	let abortController: AbortController | null = null;
	// Raw state: passed to the view as props; the objects themselves are not made reactive.
	let session = $state.raw<PageSession | null>(null);
	let knownMeta = $state.raw<Metainfo | null>(null);
	/** Home was opened from a video's search button (for diagnostics). */
	let searchFromVideo = false;
	/** Diagnostics of the current session (lookup, tunnel, scout). */
	let sessionRecorder: SessionRecorder | null = null;
	/** A failed lookup's session closes after this long without a retry. */
	const FAILED_SESSION_IDLE_MS = 120_000;
	let failedTimer: ReturnType<typeof setTimeout> | undefined;

	function clearFailed() {
		clearTimeout(failedTimer);
		failedTimer = undefined;
		failed = null;
	}

	/** Close the torrent session (another magnet, home, inactivity after a failure). */
	function closeSession() {
		clearFailed();
		session?.close();
		session = null;
		sessionRecorder?.end();
		sessionRecorder = null;
	}

	function openSession(): PageSession {
		closeSession();
		const current = new PageSession();
		const recorder = diagnostics.session();
		current.onDiag = (d) => recorder.update(d);
		current.onLookupProgress = (p) => {
			if (session === current) lookupProgress = p;
		};
		session = current;
		sessionRecorder = recorder;
		return current;
	}

	const videoFiles = $derived(
		metadata
			? metadata.files
					.map((file, index) => ({ file, index }))
					.filter(({ file }) => isVideoFile(file.path))
			: []
	);

	const selectedFile = $derived(
		metadata && selectedFileIndex != null ? metadata.files[selectedFileIndex] : null
	);

	/**
	 * Add the torrent now open to the history (UX-01), with the file opened if
	 * there is one. Not when Incognito is on; failures never reach the flow.
	 */
	function recordOpened(file: number | null) {
		if (!metadata || !currentMagnet) return;
		void historyRecorder.record({ infoHash: metadata.info_hash, magnet: currentMagnet, name: metadata.name, file });
	}

	/** `{ library }`: the Library on that tab; null: home. */
	function updateUrl(params: { magnet: string; file?: number } | { library: LibraryTab } | null, mode: "push" | "replace") {
		const url = new URL(window.location.href);
		url.search = "";
		if (params && "library" in params) {
			url.searchParams.set("library", params.library);
		} else if (params) {
			url.searchParams.set("magnet", params.magnet);
			if (params.file != null) url.searchParams.set("file", String(params.file));
		}
		const newHref = url.toString();
		if (mode === "push") {
			history.pushState({}, "", newHref);
		} else if (newHref !== window.location.href) {
			history.replaceState({}, "", newHref);
		}
	}

	/**
	 * `opts.torrent`: the bytes of the .torrent file `magnetUri` was made
	 * from (IMP-01): the worker lists the files from it at once. The URL and
	 * the saved list keep the magnet, so a reload resumes from session memory.
	 */
	async function runVerification(
		magnetUri: string,
		fileIndexParam: number | null,
		opts: { push: boolean; torrent?: ArrayBuffer }
	) {
		abortController?.abort();
		const controller = new AbortController();
		abortController = controller;

		inputValue = magnetUri;
		error = null;
		verifying = true;
		verifyPhase = "metadata";
		lookupProgress = null;
		step = "input";

		// The same magnet after a failed lookup: look again in its session
		// (open WebSockets, peer book and back-offs kept), not from scratch.
		const again = !opts.torrent && failed !== null && failed.magnet === magnetUri && session !== null && session.retryable;
		let current: PageSession;
		let run: () => Promise<LookupResult>;
		if (again && session) {
			current = session;
			clearFailed();
			sessionRecorder?.retried();
			run = () => current.retry();
		} else {
			current = openSession();
			const torrent = opts.torrent;
			run = () => current.lookup(magnetUri, { capMs: LOOKUP_CAP_MS, ...(torrent ? { torrent } : {}) });
		}
		const recorder = sessionRecorder;

		try {
			let lookedUp: LookupResult;
			try {
				lookedUp = await timed(run, controller.signal, (ms, e) => diagnostics.metadataApi(ms, e));
			} catch (e) {
				if (controller.signal.aborted || session !== current) throw e;
				if (e instanceof LookupFailedError && current.retryable) {
					// The session stays for a retry, then closes when left alone.
					recorder?.failed(e.reason, e.progress);
					failed = { magnet: magnetUri, file: fileIndexParam };
					failedTimer = setTimeout(() => {
						if (session === current && failed) closeSession();
					}, FAILED_SESSION_IDLE_MS);
				} else {
					// Nothing to retry: no worker and WebSockets left behind.
					closeSession();
				}
				throw e;
			}
			recorder?.listed(lookedUp.source);
			const meta = lookedUp.metadata;
			knownMeta = lookedUp.meta;
			const count = lookedUp.seeders;

			const videos = meta.files
				.map((file, index) => ({ file, index }))
				.filter(({ file }) => isVideoFile(file.path));

			if (videos.length === 0) {
				diagnostics.count("no_video_in_magnet");
				closeSession();
				knownMeta = null;
				metadata = null;
				currentMagnet = null;
				seedersCount = null;
				error = "No video file was found in this magnet.";
				step = "input";
				if (!opts.push) updateUrl(null, "replace");
				return;
			}

			metadata = meta;
			seedersCount = count;
			currentMagnet = magnetUri;

			if (videos.length === 1) {
				selectedFileIndex = videos[0].index;
				step = "view";
				updateUrl({ magnet: magnetUri, file: videos[0].index }, opts.push ? "push" : "replace");
			} else if (fileIndexParam != null && videos.some((v) => v.index === fileIndexParam)) {
				selectedFileIndex = fileIndexParam;
				step = "view";
				if (opts.push) updateUrl({ magnet: magnetUri, file: fileIndexParam }, "push");
			} else {
				step = "select";
				diagnostics.count("file_list_shown");
				updateUrl({ magnet: magnetUri }, opts.push ? "push" : "replace");
			}
			recordOpened(step === "view" ? selectedFileIndex : null);
		} catch (e) {
			if (controller.signal.aborted) return;
			metadata = null;
			currentMagnet = null;
			seedersCount = null;
			error = e instanceof Error ? e.message : "Something went wrong.";
			step = "input";
			if (!opts.push) updateUrl(null, "replace");
		} finally {
			if (abortController === controller) {
				verifying = false;
				verifyPhase = null;
				abortController = null;
			}
		}
	}

	/** Run a request and report its time and outcome (not when the user cancelled it). */
	async function timed<T>(
		run: () => Promise<T>,
		signal: AbortSignal,
		report: (ms: number, error: string | null) => void,
	): Promise<T> {
		const started = performance.now();
		try {
			const result = await run();
			report(performance.now() - started, null);
			return result;
		} catch (e) {
			// A lookup that gave up is counted by its reason (its message carries counts).
			const why = e instanceof LookupFailedError ? `lookup ${e.reason}` : e instanceof Error ? e.message : String(e);
			if (!signal.aborted) report(performance.now() - started, why);
			throw e;
		}
	}

	function syncFromUrl() {
		const url = new URL(window.location.href);
		const magnet = url.searchParams.get("magnet");
		const fileParam = url.searchParams.get("file");
		const fileIndex = fileParam != null && /^\d+$/.test(fileParam) ? Number(fileParam) : null;

		const library = url.searchParams.get("library");
		const inLibrary = library !== null || url.searchParams.has("saved");
		if (magnet || inLibrary) searchFromVideo = false;

		// The Library (UX-05): `?library=saved|history`; the old `?saved`, or a
		// tab this page doesn't know, opens Saved and is written the new way.
		if (inLibrary) {
			abortController?.abort();
			abortController = null;
			verifying = false;
			verifyPhase = null;
			error = null;
			libraryTab = library === "history" ? "history" : "saved";
			step = "library";
			if (library !== libraryTab) updateUrl({ library: libraryTab }, "replace");
			return;
		}

		if (!magnet) {
			abortController?.abort();
			closeSession();
			knownMeta = null;
			abortController = null;
			verifying = false;
			verifyPhase = null;
			error = null;
			inputValue = "";
			metadata = null;
			currentMagnet = null;
			selectedFileIndex = null;
			step = "input";
			return;
		}

		if (currentMagnet === magnet && metadata) {
			const videos = videoFiles;
			if (fileIndex != null && videos.some((v) => v.index === fileIndex)) {
				selectedFileIndex = fileIndex;
				step = "view";
				recordOpened(fileIndex);
			} else if (videos.length === 1) {
				selectedFileIndex = videos[0].index;
				step = "view";
				updateUrl({ magnet, file: videos[0].index }, "replace");
			} else if (fileIndex == null) {
				step = "select";
			} else {
				error = "File not found in this magnet.";
				metadata = null;
				currentMagnet = null;
				step = "input";
				updateUrl(null, "replace");
			}
			return;
		}

		runVerification(magnet, fileIndex, { push: false });
	}

	function handleSubmit() {
		if (verifying) return;
		const value = inputValue.trim();
		if (!value) return;
		if (!/^magnet:\?/i.test(value)) {
			diagnostics.count("invalid_magnet");
			error = "Enter a valid magnet link.";
			return;
		}
		error = null;
		diagnostics.count(searchFromVideo ? "magnet_submitted_from_video" : "magnet_submitted");
		searchFromVideo = false;
		runVerification(value, failed?.magnet === value ? failed.file : null, { push: true });
	}

	/** A .torrent file picked or dropped: read and checked here, then looked up like its magnet. */
	async function handleFile(file: File) {
		if (verifying) return;
		error = null;
		let input;
		try {
			input = await readTorrentFile(file);
		} catch (e) {
			diagnostics.count("invalid_torrent_file");
			error = e instanceof TorrentInputError ? e.message : "The .torrent file couldn't be read.";
			return;
		}
		if (verifying) return;
		diagnostics.count("torrent_file_opened");
		searchFromVideo = false;
		runVerification(input.magnet, null, { push: true, torrent: input.bytes });
	}

	function handleRetry() {
		if (verifying || !failed) return;
		diagnostics.count("lookup_retried");
		runVerification(failed.magnet, failed.file, { push: false });
	}

	function navigate(params: { magnet: string; file?: number } | { library: LibraryTab } | null) {
		updateUrl(params, "push");
		syncFromUrl();
	}

	function handleSelect(index: number) {
		if (!currentMagnet) return;
		diagnostics.count(step === "view" ? "other_video_picked" : "file_picked");
		selectedFileIndex = index;
		step = "view";
		recordOpened(index);
		updateUrl({ magnet: currentMagnet, file: index }, "push");
	}

	onMount(() => {
		diagnostics.start();
		// Scratch pieces a killed tab left behind (OQ-13 revised) go first; a
		// video opened meanwhile waits for it (library.ts holdTorrent). When it
		// is over, `data-sweep` on the root says so ("deleted kept", counts
		// only): the e2e tests wait on it.
		void sweepEphemeral().then((result) => {
			document.documentElement.dataset.sweep = result ? `${result.deleted} ${result.kept}` : "none";
		});
		syncFromUrl();
		window.addEventListener("popstate", syncFromUrl);
		return () => {
			window.removeEventListener("popstate", syncFromUrl);
			abortController?.abort();
			closeSession();
		};
	});
</script>

<ModeWatcher />

{#if step === "library"}
	<LibraryStep
		tab={libraryTab}
		onTab={(tab) => {
			// A tab switch replaces the entry: back leaves the Library.
			libraryTab = tab;
			updateUrl({ library: tab }, "replace");
		}}
		onOpen={(magnet, file, from) => {
			diagnostics.count(from === "history" ? "history_entry_opened" : "saved_video_opened");
			navigate(file === null ? { magnet } : { magnet, file });
		}}
		onBack={() => navigate(null)}
	/>
{:else if step === "select" && metadata}
	<FileSelectStep name={metadata.name} infoHash={metadata.info_hash} files={videoFiles} onSelect={handleSelect} onHome={() => navigate(null)} />
{:else if step === "view" && selectedFile && selectedFileIndex != null && seedersCount != null && metadata && currentMagnet}
	{#key `${currentMagnet}#${selectedFileIndex}`}
		<FileViewStep
			file={selectedFile}
			fileIndex={selectedFileIndex}
			files={videoFiles}
			allFiles={metadata.files}
			torrentName={metadata.name}
			magnet={currentMagnet}
			infoHash={metadata.info_hash}
			session={session}
			knownMeta={knownMeta}
			seeders={seedersCount}
			onSelect={handleSelect}
			onHome={() => navigate(null)}
			onSearch={() => {
				navigate(null);
				searchFromVideo = true;
			}}
		/>
	{/key}
{:else}
	<MagnetInputStep
		bind:value={inputValue}
		{verifying}
		phase={verifyPhase}
		{error}
		progress={lookupProgress}
		onSubmit={handleSubmit}
		onRetry={failed ? handleRetry : undefined}
		onFile={(file) => void handleFile(file)}
		onShowLibrary={() => {
			diagnostics.count("library_opened");
			navigate({ library: "saved" });
		}}
	/>
{/if}
