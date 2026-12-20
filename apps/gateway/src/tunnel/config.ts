import {
	DEFAULT_IDLE_TIMEOUT_MS,
	DEFAULT_MAX_PENDING_WRITE_BYTES,
	DEFAULT_SESSION_TIMEOUT_S,
	DEFAULT_SOCKETS_PER_SESSION,
	FAILED_CONNECT_HOLD_MS,
	MAX_CONNECTIONS_PER_SOCKET,
} from "@magnet-stream/tunnel-protocol";

export interface TunnelEnv {
	ALLOWED_ORIGINS?: string;
	ALLOW_PRIVATE_PEERS?: string;
	TUNNEL_CONNECT_TIMEOUT_MS?: string;
	TUNNEL_HANDSHAKE_TIMEOUT_MS?: string;
	TUNNEL_MAX_CONNECTIONS?: string;
	TUNNEL_IDLE_TIMEOUT_MS?: string;
	TUNNEL_SESSION_TIMEOUT_S?: string;
	TUNNEL_SOCKETS_PER_SESSION?: string;
	TUNNEL_FAILED_CONNECT_HOLD_MS?: string;
	TUNNEL_UPGRADES_PER_MINUTE?: string;
	TUNNEL_MAX_PENDING_WRITE_BYTES?: string;
}

export interface TunnelLimits {
	connectTimeoutMs: number;
	handshakeTimeoutMs: number;
	maxConnections: number;
	idleTimeoutMs: number;
	failedConnectHoldMs: number;
	maxPendingWriteBytes: number;
}

export interface TunnelConfig extends TunnelLimits {
	sessionTimeoutMs: number;
	socketsPerSession: number;
	upgradesPerMinute: number;
}

interface Rule {
	key: keyof TunnelEnv;
	min: number;
	max: number;
	fallback: number;
}

const RULES: Record<keyof Omit<TunnelConfig, "sessionTimeoutMs"> | "sessionTimeoutS", Rule> = {
	connectTimeoutMs: { key: "TUNNEL_CONNECT_TIMEOUT_MS", min: 100, max: 60_000, fallback: 5_000 },
	handshakeTimeoutMs: { key: "TUNNEL_HANDSHAKE_TIMEOUT_MS", min: 100, max: 60_000, fallback: 10_000 },
	maxConnections: { key: "TUNNEL_MAX_CONNECTIONS", min: 1, max: 16, fallback: MAX_CONNECTIONS_PER_SOCKET },
	idleTimeoutMs: { key: "TUNNEL_IDLE_TIMEOUT_MS", min: 1_000, max: 600_000, fallback: DEFAULT_IDLE_TIMEOUT_MS },
	failedConnectHoldMs: { key: "TUNNEL_FAILED_CONNECT_HOLD_MS", min: 0, max: 60_000, fallback: FAILED_CONNECT_HOLD_MS },
	sessionTimeoutS: { key: "TUNNEL_SESSION_TIMEOUT_S", min: 5, max: 86_400, fallback: DEFAULT_SESSION_TIMEOUT_S },
	socketsPerSession: { key: "TUNNEL_SOCKETS_PER_SESSION", min: 1, max: 8, fallback: DEFAULT_SOCKETS_PER_SESSION },
	upgradesPerMinute: { key: "TUNNEL_UPGRADES_PER_MINUTE", min: 1, max: 600, fallback: 30 },
	maxPendingWriteBytes: { key: "TUNNEL_MAX_PENDING_WRITE_BYTES", min: 64 * 1024, max: 256 * 1024 * 1024, fallback: DEFAULT_MAX_PENDING_WRITE_BYTES },
};

export type ConfigResult = { ok: true; config: TunnelConfig } | { ok: false; invalid: (keyof TunnelEnv)[] };

export function parseTunnelConfig(env: TunnelEnv): ConfigResult {
	const invalid: (keyof TunnelEnv)[] = [];
	const read = (rule: Rule): number => {
		const raw = env[rule.key];
		if (raw === undefined || raw.trim() === "") return rule.fallback;
		const text = raw.trim();
		const n = /^\d{1,9}$/.test(text) ? Number(text) : NaN;
		if (!(n >= rule.min && n <= rule.max)) {
			invalid.push(rule.key);
			return rule.fallback;
		}
		return n;
	};
	const config: TunnelConfig = {
		connectTimeoutMs: read(RULES.connectTimeoutMs),
		handshakeTimeoutMs: read(RULES.handshakeTimeoutMs),
		maxConnections: read(RULES.maxConnections),
		idleTimeoutMs: read(RULES.idleTimeoutMs),
		failedConnectHoldMs: read(RULES.failedConnectHoldMs),
		sessionTimeoutMs: read(RULES.sessionTimeoutS) * 1000,
		socketsPerSession: read(RULES.socketsPerSession),
		upgradesPerMinute: read(RULES.upgradesPerMinute),
		maxPendingWriteBytes: read(RULES.maxPendingWriteBytes),
	};
	return invalid.length > 0 ? { ok: false, invalid } : { ok: true, config };
}

export function allowedOrigins(env: TunnelEnv): string[] {
	return (env.ALLOWED_ORIGINS ?? "")
		.split(",")
		.map((o) => o.trim())
		.filter(Boolean);
}

export function originAllowed(origin: string | null, env: TunnelEnv): boolean {
	if (origin === null) return true;
	const allowed = allowedOrigins(env);
	return allowed.includes("*") || allowed.includes(origin);
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function allowPrivatePeers(env: TunnelEnv, url: URL): boolean {
	return env.ALLOW_PRIVATE_PEERS === "1" && LOOPBACK_HOSTS.has(url.hostname);
}

export function parseSessionName(raw: string | null): string | null | undefined {
	if (raw === null) return null;
	return /^[0-9a-f]{32}$/.test(raw) ? raw : undefined;
}
