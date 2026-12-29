import { MAX_QUERY_LENGTH } from "./limits.ts";

export type Outcome<T, F> = { ok: true; value: T } | { ok: false; failure: F };

const UNSAFE = /[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu;
/** Marks pile up over the lines around: a letter keeps the first six. A flag emoji has as many invisible characters. */
const PILED_UP = /([\p{Mn}\p{Me}\p{Default_Ignorable_Code_Point}]{6})[\p{Mn}\p{Me}\p{Default_Ignorable_Code_Point}]+/gu;
/** Not in it: the blank Braille pattern and the interlinear and object characters, which no property tells from visible ones. */
const VISIBLE = /[^\s\p{Default_Ignorable_Code_Point}\u2800\ufff9-\ufffc]/u;

/** One line of plain text: no control, bidi control or lone surrogate characters, single spaces. "" when nothing of it can be seen. */
export function cleanText(text: string): string {
	const clean = text
		.replace(UNSAFE, (c) => (/\s/.test(c) ? " " : ""))
		.replace(PILED_UP, "$1")
		.replace(/\s+/g, " ")
		.trim();
	return VISIBLE.test(clean) ? clean : "";
}

export function length(text: string): number {
	return [...text].length;
}

export type QueryRefusal = "empty" | "too_long" | "magnet";

/** What may be sent to plugins as `q`. Text with a magnet link in it never is. */
export function cleanQuery(typed: string): Outcome<string, QueryRefusal> {
	const query = cleanText(typed);
	if (query === "") return { ok: false, failure: "empty" };
	if (/magnet:\?/i.test(query)) return { ok: false, failure: "magnet" };
	if (length(query) > MAX_QUERY_LENGTH) return { ok: false, failure: "too_long" };
	return { ok: true, value: query };
}

/** A field shown to the user: its cleaned text, or undefined when it breaks its rule. */
export function label(value: unknown, max: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = cleanText(value);
	return text !== "" && length(text) <= max ? text : undefined;
}

/** Text handed back to the plugin unchanged. A lone surrogate wouldn't survive the URL. */
export function opaque(value: unknown, max: number): string | undefined {
	return typeof value === "string" && value !== "" && !/\p{Cs}/u.test(value) && length(value) <= max ? value : undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
