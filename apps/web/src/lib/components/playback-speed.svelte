<script lang="ts">
	// The playback speed panel (docs/design.md §6.2, UX-04), inside the
	// player's settings menu: the current value, a slider from 1× to 3× in
	// steps of 0.05 between − and +, and the presets (highlighted only on an
	// exact match). The rate itself lives in the player (video-player.svelte).
	import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
	import MinusIcon from "@lucide/svelte/icons/minus";
	import PlusIcon from "@lucide/svelte/icons/plus";
	import { Button } from "$lib/components/ui/button/index.js";
	import { Slider } from "$lib/components/ui/slider/index.js";
	import * as ToggleGroup from "$lib/components/ui/toggle-group/index.js";
	import { MAX_RATE, MIN_RATE, RATE_PRESETS, RATE_STEP, formatRate, isPreset, normalizeRate, stepRate } from "$lib/player/speed";

	let {
		rate,
		onRate,
		onBack,
	}: {
		/** The rate in force (normalized: speed.ts). */
		rate: number;
		onRate: (rate: number) => void;
		/** The header's back arrow: to the settings list (mobile) or out of the sub-menu (desktop). */
		onBack?: () => void;
	} = $props();

	let slider: HTMLElement | null = $state(null);
	let panel: HTMLElement | undefined = $state();

	// The slider primitive names neither its thumb nor its value: the thumb is what assistive tech reads.
	$effect(() => {
		const thumb = slider?.querySelector('[role="slider"]');
		thumb?.setAttribute("aria-label", "Playback speed");
		thumb?.setAttribute("aria-valuetext", `${formatRate(rate)}×`);
	});

	/**
	 * − / + by one step. The button is disabled at the end it reaches: focus
	 * moves to the slider first, so it isn't lost to the page.
	 */
	function step(delta: number) {
		const next = stepRate(rate, delta);
		if (next <= MIN_RATE || next >= MAX_RATE) slider?.querySelector<HTMLElement>('[role="slider"]')?.focus();
		onRate(next);
	}

	/** Keys inside the panel are its own: the menu around it would move between items, close a sub-menu (←) or the menu (Tab). */
	function onKeydown(e: KeyboardEvent) {
		if (e.key === "Tab" && panel) {
			const stops = [...panel.querySelectorAll<HTMLElement>("button, [role='slider']")].filter(
				(el) => !el.hasAttribute("disabled") && el.tabIndex >= 0,
			);
			const at = stops.indexOf(e.target as HTMLElement);
			if (stops.length > 0) {
				e.preventDefault();
				stops[(at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length]?.focus();
			}
		}
		if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", "Tab"].includes(e.key)) {
			e.stopPropagation();
		}
	}
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (keys are only kept from the menu around it) -->
<div bind:this={panel} class="flex flex-col gap-2 p-1" role="group" aria-label="Playback speed" data-testid="playback-speed" onkeydown={onKeydown}>
	<div class="flex items-center gap-1">
		{#if onBack}
			<Button variant="ghost" size="icon-sm" aria-label="Back to settings" onclick={onBack}>
				<ChevronLeftIcon />
			</Button>
		{/if}
		<span class="flex-1 text-sm font-medium" class:pl-1={!onBack}>Speed</span>
		<span class="pr-1 text-sm tabular-nums" data-testid="playback-speed-value">{formatRate(rate)}×</span>
	</div>
	<div class="flex items-center gap-2">
		<Button
			variant="ghost"
			size="icon-sm"
			aria-label="Slower"
			disabled={rate <= MIN_RATE}
			onclick={() => step(-RATE_STEP)}
		>
			<MinusIcon />
		</Button>
		<Slider
			bind:ref={slider}
			type="single"
			bind:value={() => rate, (v: number) => onRate(normalizeRate(v))}
			min={MIN_RATE}
			max={MAX_RATE}
			step={RATE_STEP}
			class="flex-1"
		/>
		<Button
			variant="ghost"
			size="icon-sm"
			aria-label="Faster"
			disabled={rate >= MAX_RATE}
			onclick={() => step(RATE_STEP)}
		>
			<PlusIcon />
		</Button>
	</div>
	<ToggleGroup.Root
		type="single"
		variant="outline"
		size="sm"
		class="w-full"
		aria-label="Speed presets"
		bind:value={() => (isPreset(rate) ? String(rate) : ""), (v: string) => v && onRate(Number(v))}
	>
		{#each RATE_PRESETS as preset (preset)}
			<ToggleGroup.Item value={String(preset)} class="flex-1 tabular-nums">{formatRate(preset)}</ToggleGroup.Item>
		{/each}
	</ToggleGroup.Root>
</div>
