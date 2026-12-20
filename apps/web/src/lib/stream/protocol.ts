export interface OpenRequest {
	type: "magnet-stream:open";
	infoHash: string;
	file: number;
}

export type OpenReply = { type: "head"; size: number; name: string } | { type: "none" };

export type PortRequest =
	| { type: "read"; id: number; offset: number; length: number }
	| { type: "close" };

export type ReadReply = { type: "data"; id: number; bytes: ArrayBuffer } | { type: "error"; id: number };

export const KEEPALIVE = "magnet-stream:keepalive";

export const MAX_READ = 1024 * 1024;
const MAX_NAME = 4096;
const HEX40 = /^[0-9a-f]{40}$/;

function record(data: unknown): Record<string, unknown> | null {
	return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
}

const count = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max;

export function parseOpenRequest(data: unknown): OpenRequest | null {
	const m = record(data);
	if (!m || m.type !== "magnet-stream:open" || typeof m.infoHash !== "string" || !HEX40.test(m.infoHash) || !count(m.file, 999_999)) return null;
	return { type: m.type, infoHash: m.infoHash, file: m.file };
}

export function parseOpenReply(data: unknown): OpenReply | null {
	const m = record(data);
	if (!m) return null;
	if (m.type === "none") return { type: "none" };
	if (m.type !== "head" || !count(m.size) || typeof m.name !== "string" || m.name.length > MAX_NAME) return null;
	return { type: "head", size: m.size, name: m.name };
}

export function parsePortRequest(data: unknown): PortRequest | null {
	const m = record(data);
	if (!m) return null;
	if (m.type === "close") return { type: "close" };
	if (m.type !== "read" || !count(m.id) || !count(m.offset) || !count(m.length, MAX_READ) || m.length === 0) return null;
	return { type: "read", id: m.id, offset: m.offset, length: m.length };
}

export function parseReadReply(data: unknown): ReadReply | null {
	const m = record(data);
	if (!m || !count(m.id)) return null;
	if (m.type === "error") return { type: "error", id: m.id };
	if (m.type !== "data" || !(m.bytes instanceof ArrayBuffer) || m.bytes.byteLength > MAX_READ) return null;
	return { type: "data", id: m.id, bytes: m.bytes };
}
