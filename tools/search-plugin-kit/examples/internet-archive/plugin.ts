/*
 * A search plugin for the Internet Archive. From tools/search-plugin-kit, run it with
 * `npx wrangler dev -c examples/internet-archive/wrangler.jsonc` and publish it with `deploy` in place of
 * `dev`. Most of the Archive's torrents have no seeders, so many results don't play.
 */
// Outside this repository: from "./search-plugin-kit.mjs".
import { definePlugin, indexFailed, magnetFor, rateLimited } from "../../src/index.ts";

const PAGE_SIZE = 50;
const TRACKERS = ["http://bt1.archive.org:6969/announce", "http://bt2.archive.org:6969/announce"];

interface Item {
	title?: unknown;
	btih?: string;
	item_size?: number;
	publicdate?: string;
}

export default definePlugin({
	id: "org.example.internet-archive",
	name: "Internet Archive",
	version: "1.0.0",
	description: "Public-domain and freely shared films from archive.org.",

	async search({ query, cursor, signal }) {
		const page = /^[1-9]\d{0,3}$/.test(cursor ?? "") ? Number(cursor) : 1;
		// Only words reach the index, in lower case: its query syntax has operators (AND, NOT, -, :) and brackets.
		const words = query.match(/[\p{L}\p{N}]+/gu);
		if (!words) return { results: [] };

		const api = new URL("https://archive.org/advancedsearch.php");
		api.searchParams.set("q", `title:(${words.join(" ").toLowerCase()}) AND mediatype:movies AND btih:*`);
		for (const field of ["title", "btih", "item_size", "publicdate"]) api.searchParams.append("fl[]", field);
		api.searchParams.append("sort[]", "downloads desc");
		api.searchParams.set("rows", String(PAGE_SIZE));
		api.searchParams.set("page", String(page));
		api.searchParams.set("output", "json");

		const answer = await fetch(api, { signal });
		if (answer.status === 429) throw rateLimited(Number(answer.headers.get("retry-after")) || undefined);
		if (!answer.ok) throw indexFailed();
		// The index answers 200 with an error inside when it can't run a query.
		const { response } = (await answer.json()) as { response?: { numFound: number; docs: Item[] } };
		if (!Array.isArray(response?.docs)) throw indexFailed();

		return {
			results: response.docs.flatMap((item) => {
				const title = String(item.title ?? "");
				const magnet = magnetFor(item.btih ?? "", title, TRACKERS);
				return title && magnet ? [{ title, magnet, size: item.item_size, published: item.publicdate }] : [];
			}),
			next: page * PAGE_SIZE < response.numFound ? String(page + 1) : undefined,
		};
	},
});
