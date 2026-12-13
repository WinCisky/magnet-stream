<script lang="ts">
	import { onMount } from "svelte";
	import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
	import SettingsIcon from "@lucide/svelte/icons/settings";
	import { Button } from "$lib/components/ui/button/index.js";
	import * as DropdownMenu from "$lib/components/ui/dropdown-menu/index.js";
	import { onPreferenceChange, readPreference, writePreference, type Preference } from "$lib/settings/preferences";

	// The three preferences (docs/design.md §5.1), all off by default. Changes
	// are kept at once; the menu stays open while switches are toggled.
	const ROWS: { name: Preference; label: string; description: string }[] = [
		{ name: "shareWithPeers", label: "Share with peers", description: "Upload pieces you have to peers that send you pieces." },
		{
			name: "savePieces",
			label: "Save partial video chunks",
			description: "Keep what you watched on this device to resume later. Off: deleted when you close the video.",
		},
		{ name: "incognito", label: "Incognito", description: "Don't add what you open to History." },
	];

	let values: Record<Preference, boolean> = $state({ shareWithPeers: false, savePieces: false, incognito: false });

	// localStorage is the browser's: read once mounted, then follow changes.
	onMount(() => {
		for (const { name } of ROWS) values[name] = readPreference(name);
		const stops = ROWS.map(({ name }) => onPreferenceChange(name, (on) => (values[name] = on)));
		return () => stops.forEach((stop) => stop());
	});
</script>

<DropdownMenu.Root>
	<DropdownMenu.Trigger>
		{#snippet child({ props })}
			<Button {...props} variant="ghost" size="sm" class="self-start">
				<SettingsIcon />
				Preferences
				<ChevronDownIcon />
			</Button>
		{/snippet}
	</DropdownMenu.Trigger>
	<DropdownMenu.Content align="start" class="w-[calc(100vw-2rem)] sm:w-80">
		{#each ROWS as row (row.name)}
			<DropdownMenu.SwitchItem
				checked={values[row.name]}
				onCheckedChange={(on) => writePreference(row.name, on)}
				description={row.description}
			>
				{row.label}
			</DropdownMenu.SwitchItem>
		{/each}
	</DropdownMenu.Content>
</DropdownMenu.Root>
