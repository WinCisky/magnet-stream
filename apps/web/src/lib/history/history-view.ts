// How the Library's History tab shows and reopens an entry (U2-04,
// docs/design.md §5.2): the time since it was last opened, the row's name,
// and the magnet re-validated like a pasted one before it is used. Pure
// functions: nothing here reads storage or logs anything.

import { parseMagnet } from "@magnet-stream/engine/magnet";
import type { HistoryEntry } from "./history-db";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "just now", "5 min ago", "2 h ago", "3 d ago", then the date (a clock behind the entry reads "just now"). */
export function openedAgo(at: number, now: number): string {
	const ms = now - at;
	if (!(ms >= MINUTE)) return "just now";
	if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min ago`;
	if (ms < DAY) return `${Math.floor(ms / HOUR)} h ago`;
	if (ms < 30 * DAY) return `${Math.floor(ms / DAY)} d ago`;
	return `on ${new Date(at).toLocaleDateString()}`;
}

/** Characters of the info-hash shown when the torrent has no name. */
export const HASH_PREFIX = 12;

/** The row's name: the torrent's, or the start of its info-hash when it has none. */
export function entryName(entry: Pick<HistoryEntry, "name" | "infoHash">): string {
	const name = entry.name.trim();
	return name !== "" ? name : `${entry.infoHash.slice(0, HASH_PREFIX)}…`;
}

/**
 * What a click on a History row opens: the entry's magnet, checked again as
 * a pasted one is (a `magnet:?` link that parses and still names the
 * entry's info-hash), and the file last opened. Null when the magnet doesn't
 * pass.
 */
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
