<!--
	The Cast control of the player bar (docs/design.md §6, §6.3; U4-05): a
	`.control` icon button like its neighbours. Idle, a click casts (the
	device picker needs this very click: `onCast` runs in it). While
	connecting the icon pulses (not with reduced motion) and the button opens
	the cast menu with "Cancel"; while casting the menu says "Playing on
	<device>" and offers "Stop casting". Hidden otherwise (castView): it never
	shows as a dead button.
-->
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
		/** The player frame: the menu is portaled and kept inside it (full screen). */
		frame: HTMLElement | undefined;
		/** Inside the click: the machine's `connect` opens the device picker. */
		onCast: () => void;
		/** "Cancel" or "Stop casting". */
		onStop: () => void;
		onOpenChange?: (open: boolean) => void;
		/** The focused button went away (the cast stopped or failed): the host puts focus back in the bar. */
		onFocusLost?: () => void;
	} = $props();

	let open = $state(false);
	let wrapper: HTMLSpanElement | undefined = $state();
	/** The menu's action was just chosen (focus is in the menu, outside this element). */
	let chosen = false;
	let shown: CastView["button"] = "hidden";

	// The trigger unmounts when a cast ends (Stop, Cancel, a failure): if it had focus (or its menu
	// did), focus would fall to the page. Checked before the DOM changes, restored after.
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

	// A cast that ends while its menu is open: nothing left to stop.
	$effect(() => {
		if (!view.menu && open) {
			open = false;
			onOpenChange?.(false);
		}
	});

	async function cast(e: MouseEvent) {
		const hadFocus = e.currentTarget === document.activeElement;
		onCast();
		// The idle button gives way to the menu's: focus follows it.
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
