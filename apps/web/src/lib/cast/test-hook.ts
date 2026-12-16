// The e2e's way in (U4-05, `npm run e2e:cast -w tools/e2e`): a build made
// with PUBLIC_CAST_TEST_HOOK=1 takes its Cast adapter from the page
// (`window.__mwCastTestAdapter`, a factory the test installs before the
// site's scripts run) instead of the Cast SDK, and the machine's timeouts
// from `window.__mwCastTestConfig`. Any other build has neither: the
// variable is unset at build time, so the branch below is dropped from the
// bundle (check-dist fails a build that still names the hook).

import type { CastAdapter } from "./adapter.ts";
import { castConfig, deviceLabel, type CastConfig, type DeviceLabel } from "./machine.ts";

export interface CastTestHook {
	createAdapter(): CastAdapter;
	config: Partial<CastConfig> | undefined;
}

/** What the page's factory gets: the machine's label maker (the fake's device names must be real labels). */
export interface CastTestTools {
	deviceLabel(name: unknown): DeviceLabel | null;
}

export function castTestHook(): CastTestHook | null {
	if (import.meta.env.PUBLIC_CAST_TEST_HOOK !== "1") return null;
	const page = globalThis as { __mwCastTestAdapter?: unknown; __mwCastTestConfig?: unknown };
	const make = page.__mwCastTestAdapter;
	if (typeof make !== "function") return null;
	const raw = page.__mwCastTestConfig;
	const tools: CastTestTools = { deviceLabel };
	return {
		createAdapter: () => make(tools) as CastAdapter,
		// Clamped as any configuration is (1 ms … 1 h).
		config: typeof raw === "object" && raw !== null ? castConfig(raw as Partial<CastConfig>) : undefined,
	};
}
