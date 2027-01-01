<script lang="ts">
	import { Button } from "$lib/components/ui/button/index.js";
	import { cn } from "$lib/utils.js";
	import DiagnosticsMenu from "./diagnostics-menu.svelte";
	import ModeToggle from "./mode-toggle.svelte";

	let {
		current,
		onNavigate,
	}: {
		/** The link of the page shown; null on a page that has none. */
		current: "home" | "library" | null;
		onNavigate: (page: "home" | "library") => void;
	} = $props();

	const base = import.meta.env.BASE_URL.replace(/\/?$/, "/");
	const LINKS = [
		{ page: "home", label: "Home", href: base },
		{ page: "library", label: "Library", href: `${base}?library=saved` },
	] as const;

	/** A plain click changes page in place; one that asks for a new tab or window is the browser's. */
	function follow(event: MouseEvent, page: "home" | "library") {
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		onNavigate(page);
	}
</script>

<!-- The negative margins put the words and the icons, not their hover boxes, on the page's margins. -->
<header class="flex h-14 w-full shrink-0 items-center justify-between px-4 sm:px-6">
	<nav aria-label="Main" class="-ml-2.75 flex items-center pointer-coarse:gap-3.5">
		{#each LINKS as { page, label, href } (page)}
			<Button
				variant="ghost"
				size="sm"
				{href}
				aria-current={current === page ? "page" : undefined}
				class={cn(current !== page && "text-muted-foreground")}
				onclick={(event: MouseEvent) => follow(event, page)}
			>
				{label}
			</Button>
		{/each}
	</nav>
	<div class="-mr-2 flex items-center gap-1 pointer-coarse:gap-3.5">
		<DiagnosticsMenu />
		<ModeToggle />
	</div>
</header>
