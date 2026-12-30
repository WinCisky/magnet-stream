import { MAX_ROWS, type Row } from "@magnet-stream/search-plugin";
import { LANGUAGE_NAMES, readTitle, type ReleaseInfo } from "./release-title";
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

/** A row with what its title says. */
export interface Listed {
	row: Row;
	info: ReleaseInfo;
}

export function listed(rows: readonly Row[]): Listed[] {
	return rows.map((row) => ({ row, info: readTitle(row.title) }));
}

/** For `ResultFilter.language`: several languages, named or not. */
export const SEVERAL = "several";

export interface ResultFilter {
	/** Lines of the picture at least; 0 for any, also unknown. */
	lines: number;
	/** The code of a language the title names for the sound, `SEVERAL`, or "" for any. */
	language: string;
}

export const NO_FILTER: ResultFilter = { lines: 0, language: "" };

export const QUALITY_LABELS: readonly [lines: number, label: string][] = [
	[0, "Any quality"],
	[2160, "2160p (4K)"],
	[1080, "1080p and up"],
	[720, "720p and up"],
];

export function filterRows(list: readonly Listed[], { lines, language }: ResultFilter): Listed[] {
	return list.filter(({ info }) => (info.resolution ?? 0) >= lines && (language === "" || (language === SEVERAL ? severalLanguages(info) : info.languages.some((l) => l.code === language))));
}

export function severalLanguages({ multi, languages }: ReleaseInfo): boolean {
	return multi || languages.length > 1;
}

/** The languages the titles name, most rows first, and the one chosen even when no row has it. */
export function languageChoices(list: readonly Listed[], chosen: string): { code: string; name: string; rows: number }[] {
	const rows = new Map<string, number>(chosen && chosen !== SEVERAL ? [[chosen, 0]] : []);
	for (const { info } of list) for (const { code } of info.languages) rows.set(code, (rows.get(code) ?? 0) + 1);
	const choices = [...rows].map(([code, n]) => ({ code, name: LANGUAGE_NAMES.get(code) ?? code, rows: n })).sort((a, b) => b.rows - a.rows || a.name.localeCompare(b.name));
	const several = list.filter(({ info }) => severalLanguages(info)).length;
	return several > 0 || chosen === SEVERAL ? [{ code: SEVERAL, name: "Several languages", rows: several }, ...choices] : choices;
}

/** "Filter", or what it lets through. */
export function filterLabel({ lines, language }: ResultFilter): string {
	const parts = [lines > 0 && QUALITY_LABELS.find(([l]) => l === lines)?.[1], language === SEVERAL ? "several languages" : LANGUAGE_NAMES.get(language)].filter(Boolean);
	return parts.length > 0 ? `Filter: ${parts.join(", ")}` : "Filter";
}

/** The end of a row's second line: when it was published, and by which plugins it was found. */
export function rowOrigin(row: Row): { date?: string; plugins: string } {
	const [first, ...others] = row.plugins;
	return {
		date: row.published === undefined ? undefined : formatDate(row.published),
		plugins: others.length > 1 ? `${first} and ${others.length} others` : row.plugins.join(", "),
	};
}

/** The line above the list. A failure makes it no longer, or it could wrap and move the rows. `shown`: the rows the filter lets through. */
export function searchStatus({ rows, plugins, searching }: SearchSnapshot, shown = rows.length): string {
	const count = (status: PluginState["status"]) => `${plugins.filter((p) => p.status === status).length} of ${counted(plugins.length, "plugin")} ${status}`;
	const failed = plugins.some((p) => p.status === "failed");
	const results = `${shown < rows.length ? `${shown.toLocaleString("en")} of ` : ""}${counted(rows.length, "result")}`;
	if (rows.length >= MAX_ROWS) return `${results}, the most one search shows`;
	if (searching) return rows.length === 0 ? `Searching… ${count("answered")}` : `${results} · ${count(failed ? "failed" : "answered")} · searching…`;
	if (rows.length === 0 && plugins.every((p) => p.status === "failed")) return "No plugin answered";
	return failed ? `${results} · ${count("failed")}` : `${results} from ${counted(plugins.length, "plugin")}`;
}

/** The button under the list, or null when there is nothing more to show. With a filter it gives no number: not all of them may pass. */
export function moreButton({ waiting, asking, more }: SearchSnapshot, filtered = false): { label: string; busy: boolean } | null {
	if (waiting > 0) return { label: filtered ? "Show more results" : `Show ${counted(waiting, "more result")}`, busy: false };
	if (asking) return { label: "Searching…", busy: true };
	return more ? { label: "Show more results", busy: false } : null;
}

export function counted(n: number, what: string): string {
	return `${n.toLocaleString("en")} ${what}${n === 1 ? "" : "s"}`;
}

const DAY: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric" };
const localDay = new Intl.DateTimeFormat(undefined, DAY);
const utcDay = new Intl.DateTimeFormat(undefined, { ...DAY, timeZone: "UTC" });

/** A date without a time is that day everywhere; one with a time is a day of the user's own. */
function formatDate(published: string): string {
	return (published.includes("T") ? localDay : utcDay).format(new Date(published));
}
