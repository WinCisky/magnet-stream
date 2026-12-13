<script lang="ts">
	// ConfirmDelete (docs/design.md §4.2): every destructive action. A trash
	// button; a click turns it into a `destructive sm` confirm button for
	// CONFIRM_MS; a click on that runs `onConfirm`, with a spinner until it
	// settles. Icon-only in rows; with a visible label in toolbars. The logic
	// (one armed per page, the guard against a double click or a held key,
	// disabled) is in confirm-delete-state.ts.
	//
	// Focus: when the confirm button goes away while focused, the trash button
	// gets it back; if the row went (deleted), the next row's trash button
	// (else the previous row's), else `fallbackFocus`.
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
		/** What the first button does ("Delete clip.mkv", "Delete all"): its accessible name, and its text when not icon-only. */
		label: string;
		/** A row action (`ghost icon-sm`); false: a labelled `ghost sm` button (toolbars). */
		iconOnly?: boolean;
		/** The confirm button's text. */
		confirmText?: string;
		/** The word next to the spinner (labelled buttons only). */
		workingText?: string;
		/** Another deletion runs: neither button acts, and an armed one disarms. */
		disabled?: boolean;
		/** Does the deletion; errors are the caller's to show. */
		onConfirm: () => Promise<void>;
		/** Where focus goes when this button and its row's neighbours are gone. */
		fallbackFocus?: () => HTMLElement | null | undefined;
	} = $props();

	let phase = $state<ConfirmPhase>("idle");
	let trashButton: HTMLElement | null = $state(null);
	let confirmButton: HTMLElement | null = $state(null);
	let destroyed = false;

	const machine = new ConfirmState((next, previous) => {
		// Disarmed (timeout, disabled) while the confirm button had focus: back to the trash button.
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

	/** A held key's repeat never reaches the confirm button. */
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
