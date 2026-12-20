export type GatewayKind = "cloudflare" | "vps";

export const GATEWAY_KINDS: readonly GatewayKind[] = ["cloudflare", "vps"];

export const DEFAULT_GATEWAY_KIND: GatewayKind = "cloudflare";

export interface GatewayEnv {
	readonly PUBLIC_DEFAULT_GATEWAY?: string;
	readonly PUBLIC_WORKER_URL?: string;
	readonly PUBLIC_VPS_GATEWAY_URL?: string;
	readonly PUBLIC_SEEDERS_URL?: string;
}

export interface GatewayDefaults {
	worker: string;
	seeders: string;
}

export const SERVICE_DEFAULTS: GatewayDefaults = {
	worker: "https://magnet-worker.opentrust.it",
	seeders: "https://magnet-seeders.opentrust.it",
};

export interface Gateways {
	kind: GatewayKind;
	primary: string;
	fallback: string | null;
	cloudflare: string;
	vps: string | null;
}

export const VPS_GATEWAY_OFF = "off";

export function parseGatewayKind(raw: string | undefined): GatewayKind {
	const value = (raw ?? "").trim();
	if (value === "") return DEFAULT_GATEWAY_KIND;
	if ((GATEWAY_KINDS as readonly string[]).includes(value)) return value as GatewayKind;
	throw new Error(
		`PUBLIC_DEFAULT_GATEWAY must be one of ${GATEWAY_KINDS.map((k) => `"${k}"`).join(", ")} (or unset for "${DEFAULT_GATEWAY_KIND}"), got ${JSON.stringify(value.slice(0, 64))}`,
	);
}

export function checkGatewayUrl(name: string, raw: string): string {
	const value = raw.trim();
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error(`${name} is not a URL: ${JSON.stringify(value.slice(0, 120))}`);
	}
	if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) throw new Error(`${name} must be an http(s) or ws(s) URL, got ${url.protocol}`);
	if (url.username || url.password) throw new Error(`${name} must not carry credentials (it is public: it ends up in the site's bundle)`);
	if (url.search || url.hash) throw new Error(`${name} must not carry a query or fragment`);
	return value;
}

export function resolveGateways(env: GatewayEnv, defaults: GatewayDefaults = SERVICE_DEFAULTS): Gateways {
	const kind = parseGatewayKind(env.PUBLIC_DEFAULT_GATEWAY);
	const set = (v: string | undefined) => (v !== undefined && v.trim() !== "" ? v : undefined);
	const cloudflare = checkGatewayUrl("PUBLIC_WORKER_URL", set(env.PUBLIC_WORKER_URL) ?? defaults.worker);
	const off = env.PUBLIC_VPS_GATEWAY_URL?.trim() === VPS_GATEWAY_OFF;
	if (off && kind === "vps") throw new Error(`PUBLIC_VPS_GATEWAY_URL=${VPS_GATEWAY_OFF} leaves no gateway for PUBLIC_DEFAULT_GATEWAY=vps`);
	const named = off ? undefined : (set(env.PUBLIC_VPS_GATEWAY_URL) ?? set(env.PUBLIC_SEEDERS_URL));
	if (named === undefined && !off && kind === "vps") {
		throw new Error("PUBLIC_DEFAULT_GATEWAY=vps needs the VPS gateway's address: set PUBLIC_VPS_GATEWAY_URL or PUBLIC_SEEDERS_URL");
	}
	const vps = named === undefined ? null : checkGatewayUrl(set(env.PUBLIC_VPS_GATEWAY_URL) ? "PUBLIC_VPS_GATEWAY_URL" : "PUBLIC_SEEDERS_URL", named);
	return kind === "vps" && vps !== null
		? { kind, primary: vps, fallback: cloudflare, cloudflare, vps }
		: { kind, primary: cloudflare, fallback: vps, cloudflare, vps };
}

export interface EscalationEnv extends GatewayEnv {
	readonly PUBLIC_ESCALATION_AFTER_SECONDS?: string;
	readonly PUBLIC_SLOW_NOTICE_SECONDS?: string;
	readonly PUBLIC_ESCALATION_MIN_PEERS?: string;
	readonly PUBLIC_ESCALATION_WITHDRAW_SECONDS?: string;
}

export interface EscalationSettings {
	gatewayUrl: string | null;
	minDelivering: number;
	escalateAfterMs: number;
	warnAfterMs: number;
	withdrawAfterMs: number;
}

export const ESCALATION_DEFAULTS = { minDelivering: 2, escalateAfterSeconds: 90, warnAfterSeconds: 30, withdrawAfterSeconds: 600 } as const;

function numberVar(name: string, raw: string | undefined, fallback: number, min: number, max: number, integer = false): number {
	const value = (raw ?? "").trim();
	if (value === "") return fallback;
	const n = Number(value);
	if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
		throw new Error(`${name} must be ${integer ? "an integer" : "a number"} from ${min} to ${max}, got ${JSON.stringify(value.slice(0, 32))}`);
	}
	return n;
}

export function resolveEscalation(env: EscalationEnv, defaults: GatewayDefaults = SERVICE_DEFAULTS): EscalationSettings {
	const gateways = resolveGateways(env, defaults);
	return {
		gatewayUrl: gateways.vps,
		minDelivering: numberVar("PUBLIC_ESCALATION_MIN_PEERS", env.PUBLIC_ESCALATION_MIN_PEERS, ESCALATION_DEFAULTS.minDelivering, 1, 64, true),
		escalateAfterMs: 1000 * numberVar("PUBLIC_ESCALATION_AFTER_SECONDS", env.PUBLIC_ESCALATION_AFTER_SECONDS, ESCALATION_DEFAULTS.escalateAfterSeconds, 1, 3600),
		warnAfterMs: 1000 * numberVar("PUBLIC_SLOW_NOTICE_SECONDS", env.PUBLIC_SLOW_NOTICE_SECONDS, ESCALATION_DEFAULTS.warnAfterSeconds, 1, 3600),
		withdrawAfterMs:
			1000 * numberVar("PUBLIC_ESCALATION_WITHDRAW_SECONDS", env.PUBLIC_ESCALATION_WITHDRAW_SECONDS, ESCALATION_DEFAULTS.withdrawAfterSeconds, 1, 3600),
	};
}
