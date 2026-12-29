/** What is typed in the page's bar: a magnet to open or, while a search plugin is on, words to search for. */
import { parseMagnet } from "@magnet-stream/engine/magnet";
import { MAX_QUERY_LENGTH, cleanQuery } from "@magnet-stream/search-plugin";

export type Typed = { magnet: string } | { query: string } | { refused: "not_a_magnet" | "too_long" };

export const REFUSED = {
	not_a_magnet: "Enter a valid magnet link.",
	too_long: `Search with at most ${MAX_QUERY_LENGTH} characters.`,
};

/** Undefined when there is nothing to do. */
export function readBar(text: string, searching: boolean): Typed | undefined {
	const typed = text.trim();
	if (typed === "") return undefined;
	if (!searching) return isMagnet(typed) ? { magnet: typed } : { refused: "not_a_magnet" };
	const query = cleanQuery(typed);
	if (query.ok) return { query: query.value };
	switch (query.failure) {
		case "empty":
			return undefined;
		case "too_long":
			return { refused: "too_long" };
		case "magnet":
			return isMagnet(typed) && parses(typed) ? { magnet: typed } : { refused: "not_a_magnet" };
	}
}

export function isMagnet(text: string): boolean {
	return /^\s*magnet:\?/i.test(text);
}

function parses(magnet: string): boolean {
	try {
		parseMagnet(magnet);
		return true;
	} catch {
		return false;
	}
}
