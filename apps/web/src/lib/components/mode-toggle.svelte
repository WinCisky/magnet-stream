<script lang="ts">
	import ContrastIcon from "@lucide/svelte/icons/contrast";
	import { setMode, userPrefersMode } from "mode-watcher";
	import { Button } from "$lib/components/ui/button/index.js";
	import * as DropdownMenu from "$lib/components/ui/dropdown-menu/index.js";

	const MODES = ["light", "dark", "system"] as const;
	const isMode = (v: string): v is (typeof MODES)[number] => (MODES as readonly string[]).includes(v);
</script>

<DropdownMenu.Root>
	<DropdownMenu.Trigger>
		{#snippet child({ props })}
			<Button {...props} variant="ghost" size="icon-sm" aria-label="Toggle theme" title="Toggle theme">
				<ContrastIcon />
			</Button>
		{/snippet}
	</DropdownMenu.Trigger>
	<DropdownMenu.Content align="end">
		<DropdownMenu.Label>Theme</DropdownMenu.Label>
		<DropdownMenu.RadioGroup bind:value={() => userPrefersMode.current, (v: string) => isMode(v) && setMode(v)}>
			<DropdownMenu.RadioItem value="light">Light</DropdownMenu.RadioItem>
			<DropdownMenu.RadioItem value="dark">Dark</DropdownMenu.RadioItem>
			<DropdownMenu.RadioItem value="system">System</DropdownMenu.RadioItem>
		</DropdownMenu.RadioGroup>
	</DropdownMenu.Content>
</DropdownMenu.Root>
