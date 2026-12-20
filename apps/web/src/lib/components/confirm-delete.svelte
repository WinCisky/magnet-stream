<script lang="ts">
	import { onDestroy, tick } from "svelte";
	import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
	import TrashIcon from "@lucide/svelte/icons/trash";
	import { Button } from "$lib/components/ui/button/index.js";
	import { ConfirmState, type ConfirmPhase } from "./confirm-delete-state";

	let {
		label,
		iconOnly = true,
		confirmText = "Delete",
		workingText = "Deleting…",
		disabled = false,
		onConfirm,
		fallbackFocus,
	}: {
		label: string;
		iconOnly?: boolean;
		confirmText?: string;
		workingText?: string;
		disabled?: boolean;
		onConfirm: () => Promise<void>;
		fallbackFocus?: () => HTMLElement | null | undefined;
	} = $props();

	let phase = $state<ConfirmPhase>("idle");
	let trashButton: HTMLElement | null = $state(null);
	let confirmButton: HTMLElement | null = $state(null);
	let destroyed = false;

	const machine = new ConfirmState((next, previous) => {
		const refocus = previous === "confirm" && next === "idle" && confirmButton !== null && confirmButton === document.activeElement;
		phase = next;
		if (refocus) void tick().then(() => trashButton?.focus());
	});

	$effect(() => {
		if (disabled) machine.disarm();
	});

	async function ask() {
		if (!machine.ask(disabled)) return;
		await tick();
		confirmButton?.focus();
	}

	async function run(event: MouseEvent) {
		if (!machine.accepts(disabled, event.detail > 1)) return;
		const hadFocus = confirmButton !== null && confirmButton === document.activeElement;
		const row = confirmButton?.closest("li");
		const neighbours = [row?.nextElementSibling, row?.previousElementSibling];
		await machine.confirm(onConfirm);
		if (!hadFocus) return;
		await tick();
		if (!destroyed && trashButton) {
			trashButton.focus();
			return;
		}
		for (const n of neighbours) {
			const target = n?.isConnected ? n.querySelector<HTMLElement>("[data-confirm-delete]") : null;
			if (target) {
				target.focus();
				return;
			}
		}
		fallbackFocus?.()?.focus();
	}

	function holdRepeat(event: KeyboardEvent) {
		if (event.repeat) event.preventDefault();
	}

	onDestroy(() => {
		destroyed = true;
		machine.destroy();
	});
</script>

{#if phase === "working"}
	{#if iconOnly}
		<Button variant="ghost" size="icon-sm" disabled aria-label={workingText}>
			<LoaderCircleIcon class="animate-spin" />
		</Button>
	{:else}
		<Button variant="ghost" size="sm" disabled>
			<LoaderCircleIcon class="animate-spin" />
			{workingText}
		</Button>
	{/if}
{:else if phase === "confirm"}
	<Button bind:ref={confirmButton} variant="destructive" size="sm" {disabled} onclick={run} onkeydown={holdRepeat}>{confirmText}</Button>
{:else if iconOnly}
	<Button bind:ref={trashButton} data-confirm-delete="" variant="ghost" size="icon-sm" aria-label={label} {disabled} onclick={ask}>
		<TrashIcon />
	</Button>
{:else}
	<Button bind:ref={trashButton} data-confirm-delete="" variant="ghost" size="sm" {disabled} onclick={ask}>
		<TrashIcon />
		{label}
	</Button>
{/if}
