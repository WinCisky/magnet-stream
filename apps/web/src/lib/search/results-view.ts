import { MAX_ROWS, type Row } from "@magnet-stream/search-plugin";
import { formatBytes } from "$lib/magnet/files";
import type { PluginState, SearchSnapshot } from "./search-run";

export type SortOrder = "seeders" | "size" | "newest";

export const SORT_LABELS: Record<SortOrder, string> = { seeders: "Seeders", size: "Size", newest: "Newest" };

const VALUE: Record<SortOrder, (row: Row) => number | undefined> = {
	seeders: (row) => row.seeders,
	size: (row) => row.size,
	newest: (row) => (row.published === undefined ? undefined : Date.parse(row.published)),
};

/** Highest first, unknown last. Rows that are equal keep the order they came in. */
export function sortRows(rows: readonly Row[], order: SortOrder): Row[] {
	const value = VALUE[order];
	return rows
		.map((row) => ({ row, value: value(row) ?? -Infinity }))
		.sort((a, b) => (a.value === b.value ? 0 : b.value - a.value))
		.map(({ row }) => row);
}

export interface MetaPart {
	kind: "size" | "seeders" | "leechers" | "date" | "plugins";
	text: string;
}

/** The known values of a row's second line, in order; the page joins them with " · ". */
export function rowMeta(row: Row): MetaPart[] {
	const parts: MetaPart[] = [];
	if (row.size !== undefined) parts.push({ kind: "size", text: formatBytes(row.size) });
	if (row.seeders !== undefined) parts.push({ kind: "seeders", text: counted(row.seeders, "seeder") });
	if (row.leechers !== undefined) parts.push({ kind: "leechers", text: counted(row.leechers, "leecher") });
	if (row.published !== undefined) parts.push({ kind: "date", text: formatDate(row.published) });
	const [first, ...others] = row.plugins;
	parts.push({ kind: "plugins", text: others.length > 1 ? `${first} and ${others.length} others` : row.plugins.join(", ") });
	return parts;
}

/** The line above the list. A failure makes it no longer, or it could wrap and move the rows. */
export function searchStatus({ rows, plugins, searching }: SearchSnapshot): string {
	const count = (status: PluginState["status"]) => `${plugins.filter((p) => p.status === status).length} of ${counted(plugins.length, "plugin")} ${status}`;
	const failed = plugins.some((p) => p.status === "failed");
	const results = counted(rows.length, "result");
	if (rows.length >= MAX_ROWS) return `${results}, the most one search shows`;
	if (searching) return rows.length === 0 ? `Searching… ${count("answered")}` : `${results} · ${count(failed ? "failed" : "answered")} · searching…`;
	if (rows.length === 0 && plugins.every((p) => p.status === "failed")) return "No plugin answered";
	return failed ? `${results} · ${count("failed")}` : `${results} from ${counted(plugins.length, "plugin")}`;
}

/** The button under the list, or null when there is nothing more to show. */
export function moreButton({ waiting, asking, more }: SearchSnapshot): { label: string; busy: boolean } | null {
	if (waiting > 0) return { label: `Show ${counted(waiting, "more result")}`, busy: false };
	if (asking) return { label: "Searching…", busy: true };
	return more ? { label: "Show more results", busy: false } : null;
}

function counted(n: number, what: string): string {
	return `${n.toLocaleString("en")} ${what}${n === 1 ? "" : "s"}`;
}

const DAY: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric" };
const localDay = new Intl.DateTimeFormat(undefined, DAY);
const utcDay = new Intl.DateTimeFormat(undefined, { ...DAY, timeZone: "UTC" });

/** A date without a time is that day everywhere; one with a time is a day of the user's own. */
function formatDate(published: string): string {
	return (published.includes("T") ? localDay : utcDay).format(new Date(published));
}
