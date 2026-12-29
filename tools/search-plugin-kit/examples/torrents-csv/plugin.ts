/*
 * A test plugin that works like qBittorrent's `torrentscsv` engine, for the index of torrents-csv.com.
 * Written from the index's API. README.md says how to run and publish it. The index is generic: what is
 * in it isn't necessarily licensed.
 */
// Outside this repository: from "./search-plugin-kit.mjs".
import { definePlugin, errorResponse, indexFailed, magnetFor, notFound, rateLimited } from "../../src/index.ts";

const INDEX = "https://torrents-csv.com/service/search";
// The index ignores `size` today and serves 25 a page. Asking for as many keeps "a short page is the
// last one" true if it starts to honour it.
const PAGE_SIZE = 25;
// From the defaults of the site's discovery service, which asks them anyway: they matter to a service set
// up otherwise, and to a magnet taken elsewhere.
const TRACKERS = ["udp://tracker.opentrackr.org:1337/announce", "udp://tracker.torrent.eu.org:451/announce", "udp://open.stealth.si:80/announce"];
// BitTorrent is from 2001: an earlier date stands for none.
const FIRST_DATE = Date.UTC(2001, 0, 1) / 1000;
const MAX_PEERS = 10_000_000;
const MAX_SIZE = 1e15;

const plugin = definePlugin({
	id: "org.example.torrents-csv",
	name: "Torrents-CSV (test)",
	version: "1.0.0",
	description: "A test plugin for the generic index of torrents-csv.com.",

	async search({ query, cursor, signal }) {
		// The index gives the words to its database as a query: a bracket, a quote or two spaces break it.
		const words = query.match(/[\p{L}\p{M}\p{N}]+/gu)?.join(" ") ?? "";
		// And it refuses fewer than 3 bytes.
		if (new TextEncoder().encode(words).length < 3) return { results: [] };
		const after = /^[1-9]\d{0,9}$/.test(cursor ?? "") && Number(cursor) < 2 ** 31 ? Number(cursor) : 0;

		const url = new URL(INDEX);
		url.searchParams.set("q", words);
		url.searchParams.set("size", String(PAGE_SIZE));
		if (after) url.searchParams.set("after", String(after));

		const answer = await fetch(url, { signal });
		if (answer.status === 429) throw rateLimited(Number(answer.headers.get("retry-after")) || undefined);
		if (!answer.ok) throw indexFailed();
		const data = (await answer.json().catch(() => undefined)) as { torrents?: unknown; next?: unknown } | null | undefined;
		if (!Array.isArray(data?.torrents)) throw indexFailed();

		const { torrents, next } = data;
		return {
			results: torrents.flatMap(toResult),
			// The index sends a `next` on its last page too.
			next: torrents.length >= PAGE_SIZE && Number.isSafeInteger(next) && (next as number) > after ? String(next) : undefined,
		};
	},
});

function toResult(item: unknown) {
	const { infohash, name, size_bytes, created_unix, seeders, leechers } = (item ?? {}) as Record<string, unknown>;
	const title = typeof name === "string" ? name.trim() : "";
	const magnet = typeof infohash === "string" ? magnetFor(infohash, title, TRACKERS) : undefined;
	if (!title || !magnet) return [];
	return [{ title, magnet, size: count(size_bytes, MAX_SIZE) || undefined, seeders: count(seeders, MAX_PEERS), leechers: count(leechers, MAX_PEERS), published: date(created_unix) }];
}

function count(value: unknown, max: number): number | undefined {
	return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= max ? (value as number) : undefined;
}

function date(seconds: unknown): string | undefined {
	const sane = typeof seconds === "number" && seconds >= FIRST_DATE && seconds <= Date.now() / 1000 + 86_400;
	return sane ? new Date(seconds * 1000).toISOString() : undefined;
}

interface Env {
	ACCESS_TOKEN?: string;
	LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

export default {
	async fetch(request: Request, env?: Env): Promise<Response> {
		// Before the token, so that guesses at it are limited too.
		const key = request.headers.get("cf-connecting-ip") ?? "";
		if (env?.LIMITER && !(await env.LIMITER.limit({ key })).success) return errorResponse(rateLimited(60));
		const token = env?.ACCESS_TOKEN;
		if (token !== undefined && !underToken(new URL(request.url).pathname, token.trim())) return errorResponse(notFound());
		return plugin.fetch(request);
	},
};

/**
 * Whether the path is `/<token>/<something>`. Every character is compared, so that the time taken doesn't
 * say how much of a guess was right. An empty token, a mistake, opens nothing.
 */
function underToken(path: string, token: string): boolean {
	const [, given, ...rest] = path.split("/");
	let differs = token === "" ? 1 : given.length ^ token.length;
	for (let i = 0; i < token.length; i++) differs |= token.charCodeAt(i) ^ given.charCodeAt(i);
	return differs === 0 && rest.length === 1;
}
