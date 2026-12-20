import { parseMagnet } from "@magnet-stream/engine/magnet";
import type { HistoryEntry } from "./history-db";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function openedAgo(at: number, now: number): string {
	const ms = now - at;
	if (!(ms >= MINUTE)) return "just now";
	if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min ago`;
	if (ms < DAY) return `${Math.floor(ms / HOUR)} h ago`;
	if (ms < 30 * DAY) return `${Math.floor(ms / DAY)} d ago`;
	return `on ${new Date(at).toLocaleDateString()}`;
}

export const HASH_PREFIX = 12;

export function entryName(entry: Pick<HistoryEntry, "name" | "infoHash">): string {
	const name = entry.name.trim();
	return name !== "" ? name : `${entry.infoHash.slice(0, HASH_PREFIX)}…`;
}

export function reopenTarget(entry: Pick<HistoryEntry, "magnet" | "infoHash" | "lastFile">): { magnet: string; file: number | null } | null {
	const magnet = typeof entry.magnet === "string" ? entry.magnet.trim() : "";
	if (!/^magnet:\?/i.test(magnet)) return null;
	try {
		if (parseMagnet(magnet).infoHashHex !== entry.infoHash) return null;
	} catch {
		return null;
	}
	const file = entry.lastFile;
	return { magnet, file: typeof file === "number" && Number.isSafeInteger(file) && file >= 0 ? file : null };
}
