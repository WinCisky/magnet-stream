<script lang="ts" module>
	import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
	import * as DropdownMenu from "$lib/components/ui/dropdown-menu/index.js";

	export { panelHeader };
</script>

{#snippet panelHeader(title: string, onBack: () => void, value: string | null = null, valueTestId: string | undefined = undefined)}
	<DropdownMenu.Item closeOnSelect={false} onSelect={onBack} aria-label="Back to settings">
		<ChevronLeftIcon />
		<span class="flex-1 font-medium">{title}</span>
		{#if value !== null}<span class="text-muted-foreground text-xs tabular-nums" data-testid={valueTestId}>{value}</span>{/if}
	</DropdownMenu.Item>
	<DropdownMenu.Separator />
{/snippet}

<script lang="ts">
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
		rate: number;
		onRate: (rate: number) => void;
		onBack?: () => void;
	} = $props();

	let slider: HTMLElement | null = $state(null);
	let panel: HTMLElement | undefined = $state();

	$effect(() => {
		const thumb = slider?.querySelector('[role="slider"]');
		thumb?.setAttribute("aria-label", "Playback speed");
		thumb?.setAttribute("aria-valuetext", `${formatRate(rate)}×`);
	});

	function step(delta: number) {
		const next = stepRate(rate, delta);
		if (next <= MIN_RATE || next >= MAX_RATE) slider?.querySelector<HTMLElement>('[role="slider"]')?.focus();
		onRate(next);
	}

	function onKeydown(e: KeyboardEvent) {
		if (e.key === "Tab" && panel) {
			const stops = [...panel.querySelectorAll<HTMLElement>("[role='menuitem'], button, [role='slider']")].filter(
				(el) => !el.hasAttribute("disabled") && (el.tabIndex >= 0 || el.getAttribute("role") === "menuitem"),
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
<div bind:this={panel} class="flex flex-col" role="group" aria-label="Playback speed" data-testid="playback-speed" onkeydown={onKeydown}>
	{#if onBack}
		{@render panelHeader("Speed", onBack, `${formatRate(rate)}×`, "playback-speed-value")}
	{:else}
		<p class="flex items-center px-2 py-1.5 text-sm">
			<span class="flex-1 font-medium">Speed</span>
			<span class="text-muted-foreground text-xs tabular-nums" data-testid="playback-speed-value">{formatRate(rate)}×</span>
		</p>
	{/if}
	<div class="flex flex-col gap-2 p-1">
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
</div>
