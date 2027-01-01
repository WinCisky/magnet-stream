<script lang="ts">
	import MagnetForm from "./magnet-form.svelte";
	import PageShell from "./page-shell.svelte";
	import type { LookupProgress } from "$lib/torrent/lookup-wait";

	let {
		value = $bindable(""),
		verifying = false,
		error = null,
		progress = null,
		pluginsOn,
		onSubmit,
		onRetry = undefined,
		onFile = undefined,
		onShowPlugins,
	}: {
		value: string;
		verifying?: boolean;
		error?: string | null;
		progress?: LookupProgress | null;
		pluginsOn: number | null;
		onSubmit: () => void;
		onRetry?: () => void;
		onFile?: (file: File) => void;
		onShowPlugins: () => void;
	} = $props();
</script>

<PageShell mainClass="justify-center">
	<div class="mx-auto flex w-full max-w-2xl flex-col gap-6 pb-[12dvh]">
		<h1 class="flex items-center justify-center gap-3 text-2xl font-medium tracking-tight sm:text-3xl">
			<img src={`${import.meta.env.BASE_URL.replace(/\/?$/, "/")}favicon.svg`} alt="" class="size-8 shrink-0 sm:size-9" />
			What do you want to watch?
		</h1>
		<MagnetForm bind:value {verifying} {error} {progress} {pluginsOn} {onSubmit} {onRetry} {onFile} {onShowPlugins} />
	</div>
</PageShell>
