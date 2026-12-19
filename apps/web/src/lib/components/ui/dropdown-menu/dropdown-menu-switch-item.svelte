<script lang="ts">
	import { DropdownMenu as DropdownMenuPrimitive } from "bits-ui";
	import { cn, type WithoutChildrenOrChild } from "$lib/utils.js";
	import { switchThumbClass, switchTrackClass } from "$lib/components/ui/switch/index.js";
	import type { Snippet } from "svelte";

	// A menu row that is an on/off preference: label (children) and an
	// optional sub-line on the left, a switch on the right, the whole row
	// clickable. It is a bits-ui CheckboxItem, so `role="menuitemcheckbox"`,
	// `aria-checked` and the keyboard behaviour stay; the menu stays open
	// while toggling unless `closeOnSelect` is set.
	let {
		ref = $bindable(null),
		checked = $bindable(false),
		closeOnSelect = false,
		description,
		class: className,
		children: childrenProp,
		...restProps
	}: WithoutChildrenOrChild<DropdownMenuPrimitive.CheckboxItemProps> & {
		/** The sub-line under the label (`text-xs text-muted-foreground`). */
		description?: string;
		children?: Snippet;
	} = $props();
</script>

<DropdownMenuPrimitive.CheckboxItem
	bind:ref
	bind:checked
	{closeOnSelect}
	data-slot="dropdown-menu-switch-item"
	class={cn(
		"focus:bg-accent focus:text-accent-foreground gap-3 rounded-sm pointer-coarse:min-h-11 px-2 py-1.5 text-sm relative flex cursor-default items-center justify-between outline-hidden select-none data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
		className
	)}
	{...restProps}
>
	{#snippet children({ checked })}
		<span class="flex min-w-0 flex-col gap-0.5">
			<span>{@render childrenProp?.()}</span>
			{#if description}
				<span class="text-muted-foreground text-xs" data-slot="dropdown-menu-switch-item-description">
					{description}
				</span>
			{/if}
		</span>
		<span
			aria-hidden="true"
			data-slot="dropdown-menu-switch-item-switch"
			data-size="default"
			data-state={checked ? "checked" : "unchecked"}
			class={switchTrackClass}
		>
			<span
				data-slot="dropdown-menu-switch-item-thumb"
				data-state={checked ? "checked" : "unchecked"}
				class={switchThumbClass}
			></span>
		</span>
	{/snippet}
</DropdownMenuPrimitive.CheckboxItem>
