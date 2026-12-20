<script lang="ts">
	import { tick } from "svelte";
	import CastIcon from "@lucide/svelte/icons/cast";
	import * as DropdownMenu from "$lib/components/ui/dropdown-menu/index.js";
	import type { CastView } from "./view";

	let {
		view,
		frame,
		onCast,
		onStop,
		onOpenChange,
		onFocusLost,
	}: {
		view: CastView;
		frame: HTMLElement | undefined;
		onCast: () => void;
		onStop: () => void;
		onOpenChange?: (open: boolean) => void;
		onFocusLost?: () => void;
	} = $props();

	let open = $state(false);
	let wrapper: HTMLSpanElement | undefined = $state();
	let chosen = false;
	let shown: CastView["button"] = "hidden";

	$effect.pre(() => {
		const now = view.button;
		const was = shown;
		shown = now;
		if (!(was === "connecting" || was === "casting") || !(now === "hidden" || now === "idle")) return;
		const had = chosen || (wrapper?.contains(document.activeElement) ?? false);
		chosen = false;
		if (!had) return;
		void tick().then(() => {
			const active = document.activeElement;
			if (!active || active === document.body || !active.isConnected) onFocusLost?.();
		});
	});

	$effect(() => {
		if (!view.menu && open) {
			open = false;
			onOpenChange?.(false);
		}
	});

	async function cast(e: MouseEvent) {
		const hadFocus = e.currentTarget === document.activeElement;
		onCast();
		if (hadFocus) {
			await tick();
			wrapper?.querySelector<HTMLElement>("button")?.focus();
		}
	}
</script>

<span bind:this={wrapper} class="contents" data-testid="cast-control" data-cast-button={view.button}>
	{#if view.button === "idle"}
		<button type="button" class="control" aria-label={view.label} title="Cast" onclick={cast}>
			<CastIcon class="size-5" />
		</button>
	{:else if view.menu}
		<DropdownMenu.Root
			bind:open
			onOpenChange={(next) => {
				onOpenChange?.(next);
			}}
		>
			<DropdownMenu.Trigger>
				{#snippet child({ props })}
					<button {...props} type="button" class="control" aria-label={view.label} title={view.menu?.heading}>
						<CastIcon class="size-5 {view.button === 'connecting' ? 'animate-pulse motion-reduce:animate-none' : ''}" />
					</button>
				{/snippet}
			</DropdownMenu.Trigger>
			<DropdownMenu.Content
				side="top"
				align="end"
				collisionBoundary={frame}
				collisionPadding={8}
				portalProps={{ to: frame }}
				class="dark [color-scheme:dark] w-64"
			>
				<DropdownMenu.Label class="wrap-anywhere">{view.menu.heading}</DropdownMenu.Label>
				<DropdownMenu.Item
					onSelect={() => {
						chosen = true;
						onStop();
					}}
				>
					{view.menu.action}
				</DropdownMenu.Item>
			</DropdownMenu.Content>
		</DropdownMenu.Root>
	{/if}
</span>
