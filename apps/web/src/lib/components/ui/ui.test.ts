// Render smoke tests of the UI primitives (server-side render, no DOM): each
// one renders, with the role and state bits-ui gives it.
import { render } from "svelte/server";
import { describe, expect, it } from "vitest";
import { Badge, badgeVariants } from "./badge/index.js";
import { Slider } from "./slider/index.js";
import { Switch, switchThumbClass, switchTrackClass } from "./switch/index.js";
import { Toggle, toggleVariants } from "./toggle/index.js";
import { ToggleGroup } from "./toggle-group/index.js";
import { Tabs } from "./tabs/index.js";
import { TooltipProvider } from "./tooltip/index.js";
import { DropdownMenuSwitchItem } from "./dropdown-menu/index.js";

describe("ui primitives", () => {
	it("Switch is a role=switch with its state", () => {
		const { body } = render(Switch, { props: { checked: true } });
		expect(body).toContain('role="switch"');
		expect(body).toContain('aria-checked="true"');
		expect(body).toContain('data-state="checked"');
	});

	it("Slider renders a single thumb", () => {
		const { body } = render(Slider, { props: { type: "single", value: 1.25, min: 1, max: 3, step: 0.05 } });
		expect(body).toContain('role="slider"');
		expect(body).toContain('aria-valuenow="1.25"');
	});

	it("Tabs and ToggleGroup render", () => {
		expect(render(Tabs, { props: { value: "saved" } }).body).toContain('data-slot="tabs"');
		expect(render(ToggleGroup, { props: { type: "single", value: "1" } }).body).toContain('data-slot="toggle-group"');
		expect(render(Toggle, { props: { pressed: true } }).body).toContain('aria-pressed="true"');
		expect(toggleVariants()).toContain("rounded-md");
	});

	it("Tooltip provider and menu switch item are exported", () => {
		expect(TooltipProvider).toBeTypeOf("function");
		expect(DropdownMenuSwitchItem).toBeTypeOf("function");
	});

	it("Badge variants, status takes its colour from --status-color", () => {
		for (const variant of ["default", "secondary", "outline", "dashed", "destructive", "status"] as const) {
			expect(render(Badge, { props: { variant } }).body).toContain('data-slot="badge"');
		}
		expect(badgeVariants({ variant: "dashed" })).toContain("border-dashed");
		const status = badgeVariants({ variant: "status" });
		expect(status).toContain("--status-color");
		expect(status).toContain("text-foreground");
	});

	it("the menu's switch rows share the Switch look", () => {
		expect(switchTrackClass).toContain("data-checked:bg-primary");
		expect(switchThumbClass).toContain("pointer-events-none");
	});
});
