import { resolveEscalation, resolveGateways, SERVICE_DEFAULTS, type EscalationSettings, type Gateways } from "./gateway-config";

export interface TorrentFile {
	path: string;
	size: number;
	offset: number;
}

export interface TorrentMetadata {
	info_hash: string;
	name: string;
	size: number;
	files: TorrentFile[];
}

export const SEEDERS_API_URL: string = import.meta.env.PUBLIC_SEEDERS_URL || SERVICE_DEFAULTS.seeders;

export const GATEWAYS: Gateways = resolveGateways(
	{
		PUBLIC_DEFAULT_GATEWAY: import.meta.env.PUBLIC_DEFAULT_GATEWAY,
		PUBLIC_WORKER_URL: import.meta.env.PUBLIC_WORKER_URL,
		PUBLIC_VPS_GATEWAY_URL: import.meta.env.PUBLIC_VPS_GATEWAY_URL,
		PUBLIC_SEEDERS_URL: import.meta.env.PUBLIC_SEEDERS_URL,
	},
	SERVICE_DEFAULTS,
);

export const GATEWAY_URL: string = GATEWAYS.primary;

export const ESCALATION: EscalationSettings = resolveEscalation(
	{
		PUBLIC_DEFAULT_GATEWAY: import.meta.env.PUBLIC_DEFAULT_GATEWAY,
		PUBLIC_WORKER_URL: import.meta.env.PUBLIC_WORKER_URL,
		PUBLIC_VPS_GATEWAY_URL: import.meta.env.PUBLIC_VPS_GATEWAY_URL,
		PUBLIC_SEEDERS_URL: import.meta.env.PUBLIC_SEEDERS_URL,
		PUBLIC_ESCALATION_AFTER_SECONDS: import.meta.env.PUBLIC_ESCALATION_AFTER_SECONDS,
		PUBLIC_SLOW_NOTICE_SECONDS: import.meta.env.PUBLIC_SLOW_NOTICE_SECONDS,
		PUBLIC_ESCALATION_MIN_PEERS: import.meta.env.PUBLIC_ESCALATION_MIN_PEERS,
		PUBLIC_ESCALATION_WITHDRAW_SECONDS: import.meta.env.PUBLIC_ESCALATION_WITHDRAW_SECONDS,
	},
	SERVICE_DEFAULTS,
);

export const LOOKUP_CAP_MS: number | undefined = (() => {
	const raw = Number(import.meta.env.PUBLIC_LOOKUP_CAP_SECONDS);
	return Number.isFinite(raw) && raw > 0 ? Math.round(raw * 1000) : undefined;
})();

