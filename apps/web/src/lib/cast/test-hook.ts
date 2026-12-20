import type { CastAdapter } from "./adapter.ts";
import { castConfig, deviceLabel, type CastConfig, type DeviceLabel } from "./machine.ts";

export interface CastTestHook {
	createAdapter(): CastAdapter;
	config: Partial<CastConfig> | undefined;
	soundPill(): boolean;
}

export interface CastTestTools {
	deviceLabel(name: unknown): DeviceLabel | null;
}

export function castTestHook(): CastTestHook | null {
	if (import.meta.env.PUBLIC_CAST_TEST_HOOK !== "1") return null;
	const page = globalThis as { __mwCastTestAdapter?: unknown; __mwCastTestConfig?: unknown; __mwCastTestSoundPill?: unknown };
	const make = page.__mwCastTestAdapter;
	if (typeof make !== "function") return null;
	const raw = page.__mwCastTestConfig;
	const tools: CastTestTools = { deviceLabel };
	return {
		createAdapter: () => make(tools) as CastAdapter,
		soundPill: () => page.__mwCastTestSoundPill === true,
		config: typeof raw === "object" && raw !== null ? castConfig(raw as Partial<CastConfig>) : undefined,
	};
}
