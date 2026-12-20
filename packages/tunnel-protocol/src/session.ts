export const SessionCloseCode = {
	NORMAL: 1000,
	PROTOCOL_ERROR: 1002,
	UNSUPPORTED_DATA: 1003,
	IDLE: 4000,
	SESSION_TIMEOUT: 4001,
	SHUTDOWN: 4002,
} as const;

export const DEFAULT_IDLE_TIMEOUT_MS = 90_000;
export const DEFAULT_SESSION_TIMEOUT_S = 7_200;
export const DEFAULT_MAX_PENDING_WRITE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_SOCKETS_PER_SESSION = 3;
export const FAILED_CONNECT_HOLD_MS = 20_000;
export const CLOSE_SLOT_GRACE_MS = 1_000;
export const PING_INTERVAL_MS = 30_000;

export interface SessionCounters {
	messagesIn: number;
	bytesUp: number;
	bytesDown: number;
}

export interface SessionEnd {
	reason: string;
	counters?: SessionCounters;
}

export const MAX_CLOSE_REASON = 123;

export function formatSessionEnd(end: SessionEnd): string {
	const reason = /^[a-z0-9_]{1,32}$/.test(end.reason) ? end.reason : "internal_error";
	if (!end.counters) return reason;
	const { messagesIn, bytesUp, bytesDown } = end.counters;
	return `${reason} in=${count(messagesIn)} up=${count(bytesUp)} down=${count(bytesDown)}`;
}

export function parseSessionEnd(text: string): SessionEnd | null {
	if (text.length > MAX_CLOSE_REASON) return null;
	const m = /^([a-z0-9_]{1,32})(?: in=(\d{1,16}) up=(\d{1,16}) down=(\d{1,16}))?$/.exec(text);
	if (!m) return null;
	if (m[2] === undefined) return { reason: m[1] };
	return { reason: m[1], counters: { messagesIn: Number(m[2]), bytesUp: Number(m[3]), bytesDown: Number(m[4]) } };
}

function count(n: number): number {
	return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}
