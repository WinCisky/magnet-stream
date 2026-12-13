<script lang="ts">
	import LibraryIcon from "@lucide/svelte/icons/library";
	import { Button } from "$lib/components/ui/button/index.js";
	import DiagnosticsMenu from "./diagnostics-menu.svelte";
	import MagnetForm from "./magnet-form.svelte";
	import PageShell from "./page-shell.svelte";
	import type { LookupProgress } from "$lib/torrent/lookup-wait";

	let {
		value = $bindable(""),
		verifying = false,
		phase = null,
		error = null,
		progress = null,
		onSubmit,
		onRetry = undefined,
		onFile = undefined,
		onShowLibrary,
	}: {
		value: string;
		verifying?: boolean;
		phase?: "metadata" | "seeders" | null;
		error?: string | null;
		progress?: LookupProgress | null;
		onSubmit: () => void;
		onRetry?: () => void;
		onFile?: (file: File) => void;
		onShowLibrary: () => void;
	} = $props();
</script>

<PageShell mainClass="justify-center">
	{#snippet actions()}
		<!-- Icon only on mobile (the label stays for screen readers), as the other labelled top-bar buttons. -->
		<Button variant="outline" size="sm" onclick={onShowLibrary} aria-label="Library" class="max-sm:w-8 max-sm:px-0">
			<LibraryIcon />
			<span class="max-sm:sr-only">Library</span>
		</Button>
		<DiagnosticsMenu />
	{/snippet}

	<!-- Sits a bit above the middle, like a prompt. -->
	<div class="mx-auto flex w-full max-w-2xl flex-col gap-6 pb-[12dvh]">
		<h1 class="flex items-center justify-center gap-3 text-2xl font-medium tracking-tight sm:text-3xl">
			<img src={`${import.meta.env.BASE_URL.replace(/\/?$/, "/")}favicon.svg`} alt="" class="size-8 shrink-0 sm:size-9" />
			What do you want to watch?
		</h1>
		<MagnetForm bind:value {verifying} {phase} {error} {progress} {onSubmit} {onRetry} {onFile} />
	</div>
</PageShell>
