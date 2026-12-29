<script lang="ts">
	import { onMount, tick } from "svelte";
	import ArrowLeftIcon from "@lucide/svelte/icons/arrow-left";
	import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
	import { mergeProps } from "bits-ui";
	import { Button } from "$lib/components/ui/button/index.js";
	import { Input } from "$lib/components/ui/input/index.js";
	import { Switch } from "$lib/components/ui/switch/index.js";
	import * as Tooltip from "$lib/components/ui/tooltip/index.js";
	import { diagnostics } from "$lib/diagnostics/recorder";
	import { AddPlugin, foundRows, hostOf, type AddState } from "$lib/search/add-plugin";
	import { addressMessage, entryMessage, foundLine, installedSummary, unreadableLine } from "$lib/search/messages";
	import { pluginStore } from "$lib/search/plugin-store";
	import ConfirmDelete from "./confirm-delete.svelte";
	import EmptyState from "./empty-state.svelte";
	import FileName from "./file-name.svelte";
	import ListRow, { LIST_CLASS } from "./list-row.svelte";
	import PageShell from "./page-shell.svelte";

	let { onBack }: { onBack: () => void } = $props();

	let address = $state("");
	let field: HTMLInputElement | null = $state(null);
	let installedList: HTMLUListElement | null = $state(null);
	let installed = $state.raw(pluginStore.list());
	let current: AddState = $state.raw({ asked: false });
	/** The rows that don't show what is shown at first: a description among those added, none among those found. */
	let described = $state<string[]>([]);
	let folded = $state<number[]>([]);
	let announced = $state.raw({ count: 0, text: "" });
	let tipOpen = $state(false);

	const adder = new AddPlugin({ store: pluginStore, onChange: (state) => (current = state) });
	const empty = $derived(!address.trim());
	const blocked = $derived(empty || current.loading !== undefined);
	const rows = $derived(current.found ? foundRows(current.found, installed) : []);

	const toggle = <T,>(list: T[], item: T) => (list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);

	function announce(text: string) {
		announced = { count: announced.count + 1, text };
	}

	function find(event: SubmitEvent) {
		event.preventDefault();
		if (blocked) return;
		folded = [];
		void adder.find(address);
	}

	function pressFind(event: MouseEvent) {
		if (!blocked) return;
		event.preventDefault();
		event.stopPropagation();
		if (empty) tipOpen = true;
	}

	function close() {
		adder.close();
		field?.focus();
	}

	async function addFound() {
		const plugin = adder.addFound();
		if (!plugin) return;
		diagnostics.count("plugin_added");
		address = "";
		announce(`${plugin.name} added.`);
		await tick();
		const at = installed.findIndex((p) => p.address === plugin.address);
		installedList?.children[at]?.querySelector("button")?.focus();
	}

	async function add(index: number) {
		if (current.found?.kind === "plugin") return addFound();
		const { name } = rows[index];
		const outcome = await adder.addEntry(index);
		if (outcome?.ok) diagnostics.count("plugin_added");
		if (outcome) announce(outcome.ok ? `${outcome.value.name} added.` : `${name}: ${entryMessage(outcome.failure)}`);
	}

	async function remove(address: string) {
		if (!pluginStore.remove(address)) diagnostics.count("plugin_removed");
	}

	onMount(() => {
		const stop = pluginStore.onChange(() => (installed = pluginStore.list()));
		return () => {
			stop();
			adder.destroy();
		};
	});
</script>

{#snippet notKept()}
	{#if !pluginStore.kept}
		<p class="text-muted-foreground text-xs">This browser doesn't keep data for this site: plugins are forgotten when you close the tab.</p>
	{/if}
{/snippet}

<PageShell>
	{#snippet actions()}
		<Button variant="outline" size="sm" onclick={onBack}>
			<ArrowLeftIcon />
			Back
		</Button>
	{/snippet}

	<h1 class="text-lg font-medium">Search plugins</h1>
	<p class="text-muted-foreground text-sm">Plugins are made and hosted by others. A plugin that is on sees what you search for and your IP address.</p>

	<div class="flex flex-col gap-2">
		<form onsubmit={find} class="flex items-center gap-2">
			<Input
				bind:ref={field}
				bind:value={address}
				oninput={() => adder.edited()}
				type="text"
				inputmode="url"
				autocomplete="off"
				autocorrect="off"
				autocapitalize="off"
				spellcheck={false}
				placeholder="Address of a plugin or a plugin list"
				aria-label="Address of a plugin or a plugin list"
				aria-invalid={current.failure ? "true" : undefined}
				aria-describedby={current.failure ? "plugin-address-error" : undefined}
			/>
			<Tooltip.Provider>
				<Tooltip.Root bind:open={tipOpen} disableCloseOnTriggerClick disabled={!empty}>
					<Tooltip.Trigger>
						{#snippet child({ props })}
							<Button {...mergeProps(props, { onclick: pressFind })} type="submit" size="sm" aria-disabled={blocked ? "true" : undefined}>Find</Button>
						{/snippet}
					</Tooltip.Trigger>
					<Tooltip.Content sideOffset={8} collisionPadding={8} role="tooltip">Type an address first</Tooltip.Content>
				</Tooltip.Root>
			</Tooltip.Provider>
		</form>

		<div aria-live="polite" class={current.asked ? "min-h-5 text-sm" : "sr-only"}>
			{#if current.loading}
				<p class="text-muted-foreground flex items-start gap-2">
					<LoaderCircleIcon class="mt-0.5 size-4 shrink-0 animate-spin" />
					<span>Looking…{#if current.loading.ownComputer}{" "}If your browser asks, let this site reach apps on this device.{/if}</span>
				</p>
			{:else if current.failure}
				<p id="plugin-address-error" class="text-destructive wrap-anywhere">{addressMessage(current.failure)}</p>
			{:else if current.found}
				<p class="sr-only">{foundLine(current.found)}</p>
			{/if}
		</div>
	</div>

	<p class="sr-only" role="status">{#key announced.count}<span>{announced.text}</span>{/key}</p>

	{#if current.found}
		<div class="flex flex-col gap-2" data-testid="found">
			<div class="flex items-center gap-2">
				<p class="min-w-0 flex-1 text-sm wrap-anywhere">{foundLine(current.found)}</p>
				<Button variant="ghost" size="sm" onclick={close}>Close</Button>
			</div>
			{#if rows.length > 0}
				<ul class={LIST_CLASS}>
					<!-- By place: a list may name an address twice. -->
					{#each rows as row, i (i)}
						<ListRow name={row.name} onclick={() => (folded = toggle(folded, i))} expanded={!folded.includes(i)} slots={2}>
							{#snippet meta()}
								{#if row.state === "refused" && row.failure}
									<span class="block">{entryMessage(row.failure)}</span>
								{:else if row.host}
									<span class="block"><FileName name={row.host} />{#if row.version}{" · "}<FileName name={row.version} />{/if}</span>
								{/if}
								{#if !folded.includes(i)}
									<span class="block wrap-anywhere">{row.description ?? "No description."}</span>
								{/if}
								{#if row.state !== "refused" && row.failure}
									<span class="text-destructive block wrap-anywhere">{entryMessage(row.failure)}</span>
								{/if}
							{/snippet}
							{#snippet actions()}
								{#if row.state !== "refused"}
									<Button
										variant="outline"
										size="sm"
										onclick={() => row.state === "add" && void add(i)}
										onkeydown={(event: KeyboardEvent) => event.repeat && event.preventDefault()}
										aria-disabled={row.state === "add" ? undefined : "true"}
										aria-label={row.state === "adding" ? `Adding ${row.name}…` : `${row.state === "added" ? "Added" : "Add"} ${row.name}`}
									>
										{#if row.state === "adding"}
											<LoaderCircleIcon class="animate-spin" />
										{:else}
											{row.state === "added" ? "Added" : "Add"}
										{/if}
									</Button>
								{/if}
							{/snippet}
						</ListRow>
					{/each}
				</ul>
			{/if}
			{#if current.found.kind === "list" && current.found.unreadable > 0}
				<p class="text-muted-foreground text-xs">{unreadableLine(current.found.unreadable)}</p>
			{/if}
		</div>
	{/if}

	{#if installed.length === 0}
		{@render notKept()}
		{#if !current.found}<EmptyState>No plugins yet. Add one by its address to search from the home page.</EmptyState>{/if}
	{:else}
		<div class="flex flex-col gap-2">
			<p class="text-muted-foreground text-xs tabular-nums" data-testid="plugins-summary">{installedSummary(installed)}</p>
			{@render notKept()}
			<ul class={LIST_CLASS} bind:this={installedList}>
				{#each installed as plugin (plugin.address)}
					<ListRow name={plugin.name} onclick={() => (described = toggle(described, plugin.address))} expanded={described.includes(plugin.address)} slots={2}>
						{#snippet meta()}
							<span class="block"><FileName name={hostOf(plugin.address)} />{" · "}<FileName name={plugin.version} /></span>
							{#if described.includes(plugin.address)}
								<span class="block wrap-anywhere">{plugin.description ?? "No description."}</span>
							{/if}
						{/snippet}
						{#snippet actions()}
							<Switch bind:checked={() => plugin.on, (on) => pluginStore.setOn(plugin.address, on)} aria-label={`Use ${plugin.name}`} />
							<ConfirmDelete label={`Remove ${plugin.name}`} onConfirm={() => remove(plugin.address)} fallbackFocus={() => field} />
						{/snippet}
					</ListRow>
				{/each}
			</ul>
		</div>
	{/if}
</PageShell>
