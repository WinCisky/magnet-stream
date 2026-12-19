<script lang="ts">
	import ActivityIcon from "@lucide/svelte/icons/activity";
	import CopyIcon from "@lucide/svelte/icons/copy";
	import DownloadIcon from "@lucide/svelte/icons/download";
	import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
	import TrashIcon from "@lucide/svelte/icons/trash";
	import { onDestroy, tick } from "svelte";
	import { Button } from "$lib/components/ui/button/index.js";
	import * as DropdownMenu from "$lib/components/ui/dropdown-menu/index.js";
	import { diagnostics, type LastEscalation } from "$lib/diagnostics/recorder";
	import type { PhaseMetrics } from "$lib/diagnostics/phase";
	import type { CastRecord } from "$lib/diagnostics/records";
	import type { PathsDiag } from "$lib/torrent/session-protocol";
	import { ConfirmState, type ConfirmPhase } from "./confirm-delete-state";

	let visits: number | null = $state(null);
	let metrics: PhaseMetrics | null = $state(null);
	let lastRow: string | null = $state(null);
	let upload: { enabled: boolean; bytes: number; unchoked: number; messages: number } | null = $state(null);
	let paths: PathsDiag | null = $state(null);
	let escalation: LastEscalation | null = $state(null);
	let casting: CastRecord | null = $state(null);
	let copied = $state(false);
	let busy = $state(false);
	let error: string | null = $state(null);

	async function refresh(open: boolean) {
		if (!open) {
			deletion.disarm();
			return;
		}
		error = null;
		copied = false;
		visits = await diagnostics.visits();
		const phase = await diagnostics.phase().catch(() => null);
		metrics = phase?.metrics ?? null;
		lastRow = phase?.lastRow ?? null;
		upload = await diagnostics.lastUpload().catch(() => null);
		paths = await diagnostics.lastPaths().catch(() => null);
		escalation = await diagnostics.lastEscalation().catch(() => null);
		casting = await diagnostics.castTotals().catch(() => null);
	}

	const total = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0);
	/** "error ×5, timeout ×1": cause names and close codes only. */
	const causes = (counts: Record<string, number>) =>
		Object.entries(counts)
			.sort((a, b) => b[1] - a[1])
			.map(([k, v]) => `${k.replaceAll("_", " ")} ×${v}`)
			.join(", ");

	const mb = (bytes: number) => (bytes / 1e6).toFixed(1);

	async function copyRow() {
		if (!lastRow) return;
		try {
			await navigator.clipboard.writeText(lastRow);
			copied = true;
		} catch {
			error = "Couldn't copy to the clipboard";
		}
	}

	const show = (value: number | null | undefined, digits = 1) => (value === null || value === undefined ? "n/a" : value.toFixed(digits));

	async function exportNow() {
		busy = true;
		error = null;
		try {
			const json = await diagnostics.exportJson();
			const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
			const link = document.createElement("a");
			link.href = url;
			link.download = `magnet-watcher-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
			link.click();
			setTimeout(() => URL.revokeObjectURL(url), 10_000);
			diagnostics.count("diagnostics_exported");
		} catch (e) {
			error = e instanceof Error ? e.message : "Export failed";
		} finally {
			busy = false;
		}
	}

	// "Delete diagnostics" is a ConfirmDelete in menu form (docs/design.md §4.2,
	// §4.3): the item stays open on select and turns into a destructive
	// confirm item for CONFIRM_MS; same timings and guard (confirm-delete-state.ts).
	let deletePhase = $state<ConfirmPhase>("idle");
	let deleteItem: HTMLElement | null = $state(null);
	let confirmItem: HTMLElement | null = $state(null);
	let exportItem: HTMLElement | null = $state(null);
	const deletion = new ConfirmState((next, previous) => {
		const hadFocus = confirmItem !== null && confirmItem === document.activeElement;
		deletePhase = next;
		// Disarmed while the confirm item had focus: back to the first item.
		if (previous === "confirm" && next === "idle" && hadFocus) void tick().then(() => deleteItem?.focus());
	});
	const nothingToDelete = $derived(!visits);

	$effect(() => {
		if (nothingToDelete) deletion.disarm();
	});

	async function askDelete() {
		if (!deletion.ask(nothingToDelete)) return;
		await tick();
		confirmItem?.focus();
	}

	async function confirmDelete(event: MouseEvent) {
		if (!deletion.accepts(nothingToDelete, event.detail > 1)) return;
		error = null;
		await deletion.confirm(async () => {
			try {
				await diagnostics.clear();
				visits = 0;
			} catch {
				error = "Couldn't delete the diagnostics";
			}
		});
		await tick();
		(visits ? deleteItem : exportItem)?.focus();
	}

	/** A held key's repeat never reaches the confirm item. */
	function holdRepeat(event: KeyboardEvent) {
		if (event.repeat) event.preventDefault();
	}

	onDestroy(() => deletion.destroy());
</script>

<DropdownMenu.Root onOpenChange={refresh}>
	<DropdownMenu.Trigger>
		{#snippet child({ props })}
			<Button {...props} variant="outline" size="sm-collapse" disabled={busy} aria-label="Diagnostics">
				<ActivityIcon />
				<span class="max-sm:sr-only">Diagnostics</span>
			</Button>
		{/snippet}
	</DropdownMenu.Trigger>
	<DropdownMenu.Content align="start" class="w-72">
		<DropdownMenu.Label class="flex flex-col gap-1 font-normal">
			<span>
				Anonymous measurements of how each part of the app performs for you. They stay in this browser until you
				export them.
			</span>
			<span class="tabular-nums">
				{visits === null ? "…" : `${visits} visit${visits === 1 ? "" : "s"} recorded`}
			</span>
			{#if metrics && metrics.recoveries > 0}
				<span class="mt-1 font-medium">Phase measurements</span>
				<span class="grid grid-cols-[1fr_auto] gap-x-3 tabular-nums" data-testid="phase-metrics">
					<span>First verified piece</span>
					<span data-metric="first-piece-s">{show(metrics.firstPieceSeconds.median)} s</span>
					<span>Sustained speed</span>
					<span data-metric="mbps">{show(metrics.sustainedMBps)} MB/s</span>
					<span>Billed requests per GB</span>
					<span data-metric="requests-per-gb" class:text-destructive={metrics.withinBudget === false}>
						{show(metrics.billedRequestsPerGB)} / {metrics.budgetPerGB}
					</span>
				</span>
			{/if}
			{#if upload}
				<span class="mt-1 font-medium">Sharing with peers (last session)</span>
				<span class="grid grid-cols-[1fr_auto] gap-x-3 tabular-nums" data-testid="upload-metrics">
					<span>Uploaded</span>
					<span data-metric="upload-mb" data-bytes={upload.bytes}>{(upload.bytes / 1e6).toFixed(1)} MB</span>
					<span>Peers unchoked by us (most at once)</span>
					<span data-metric="upload-unchoked">{upload.unchoked}</span>
					<span>Messages sent only for the upload</span>
					<span data-metric="upload-messages">{upload.messages}</span>
					<span>Setting</span>
					<span data-metric="upload-enabled">{upload.enabled ? "on" : "off"}</span>
				</span>
			{/if}
			{#if paths}
				<span class="mt-1 font-medium">Data path (last session)</span>
				<span class="grid grid-cols-[1fr_auto] gap-x-3 tabular-nums" data-testid="path-metrics">
					<span>Received through Cloudflare</span>
					<span data-metric="path-cloudflare-mb" data-bytes={paths.cloudflare.downloaded}>{mb(paths.cloudflare.downloaded)} MB</span>
					<span>Received through the VPS</span>
					<span data-metric="path-vps-mb" data-bytes={paths.vps.downloaded}>{mb(paths.vps.downloaded)} MB</span>
					<span>Received from web seeds</span>
					<span data-metric="path-webseed-mb" data-bytes={paths.webseed.downloaded}>{mb(paths.webseed.downloaded)} MB</span>
					<span>Received from WebRTC peers</span>
					<span data-metric="path-webrtc-mb" data-bytes={paths.webrtc.downloaded}>{mb(paths.webrtc.downloaded)} MB</span>
				</span>
			{/if}
			{#if escalation}
				<span class="mt-1 font-medium">VPS relay (last escalated session)</span>
				<span class="grid grid-cols-[1fr_auto] gap-x-3 tabular-nums" data-testid="escalation-metrics" data-state={escalation.state}>
					<span>State</span>
					<span data-metric="escalation-state">{escalation.state}</span>
					<span>Connections opened to it</span>
					<span data-metric="escalation-upgrades">{escalation.upgrades}</span>
					<span>Never opened</span>
					<span data-metric="vps-not-opened" data-count={total(escalation.attempts.notOpened)} class:text-destructive={total(escalation.attempts.notOpened) > 0}>
						{total(escalation.attempts.notOpened) ? causes(escalation.attempts.notOpened) : "0"}
					</span>
					<span>Closed after opening</span>
					<span data-metric="vps-closed" data-count={total(escalation.attempts.closed)} class:text-destructive={total(escalation.attempts.closed) > 0}>
						{total(escalation.attempts.closed) ? causes(escalation.attempts.closed) : "0"}
					</span>
					<span>Announce refused</span>
					<span data-metric="vps-refused" data-count={total(escalation.attempts.refused)} class:text-destructive={total(escalation.attempts.refused) > 0}>
						{total(escalation.attempts.refused) ? causes(escalation.attempts.refused) : "0"}
					</span>
				</span>
			{/if}
			{#if casting && casting.started > 0}
				<!-- Counts only: no device names, no files (U4-05). -->
				<span class="mt-1 font-medium">Casting (all recorded)</span>
				<span class="grid grid-cols-[1fr_auto] gap-x-3 tabular-nums" data-testid="cast-metrics">
					<span>Casts started</span>
					<span data-metric="cast-started">{casting.started}</span>
					<span>Failed</span>
					<span data-metric="cast-failures" data-count={total(casting.failures)} class:text-destructive={total(casting.failures) > 0}>
						{total(casting.failures) ? causes(casting.failures) : "0"}
					</span>
					<span>Back to playing here after a failure</span>
					<span data-metric="cast-fallbacks">{casting.fallbacks}</span>
					<span>Ended from the TV or Chrome</span>
					<span data-metric="cast-ended-elsewhere">{casting.endedElsewhere}</span>
					<span>Lost receivers back / asked</span>
					<span data-metric="cast-rejoins" data-rejoined={casting.rejoined} data-rejoins={casting.rejoins}>{casting.rejoined} / {casting.rejoins}</span>
				</span>
			{/if}
			{#if error}
				<span class="text-destructive">{error}</span>
			{/if}
		</DropdownMenu.Label>
		<DropdownMenu.Separator />
		<DropdownMenu.Item bind:ref={exportItem} onclick={exportNow}>
			<DownloadIcon />
			Export as JSON
		</DropdownMenu.Item>
		<DropdownMenu.Item disabled={!lastRow} onclick={copyRow}>
			<CopyIcon />
			{copied ? "Copied" : "Copy measurement row (last video)"}
		</DropdownMenu.Item>
		{#if deletePhase === "working"}
			<DropdownMenu.Item disabled closeOnSelect={false}>
				<LoaderCircleIcon class="animate-spin" />
				Deleting…
			</DropdownMenu.Item>
		{:else if deletePhase === "confirm"}
			<DropdownMenu.Item
				bind:ref={confirmItem}
				variant="destructive"
				closeOnSelect={false}
				onclick={confirmDelete}
				onkeydown={holdRepeat}
			>
				Delete diagnostics
			</DropdownMenu.Item>
		{:else}
			<DropdownMenu.Item bind:ref={deleteItem} disabled={nothingToDelete} closeOnSelect={false} onclick={askDelete}>
				<TrashIcon />
				Delete diagnostics
			</DropdownMenu.Item>
		{/if}
	</DropdownMenu.Content>
</DropdownMenu.Root>
