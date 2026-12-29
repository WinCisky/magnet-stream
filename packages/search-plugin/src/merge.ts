import { MAX_MAGNET_LENGTH, magnetUri, parseMagnet, type Magnet } from "@magnet-stream/engine/magnet";
import type { Plugin } from "./document.ts";
import type { ResultFacts, SearchResult } from "./results.ts";

/** One result of one plugin. */
export interface Copy {
	/** Same key, same torrent, so same row. */
	key: string;
	/** The plugin's place in the list given to `mergeCopies`. */
	plugin: number;
	/** The result's place among all those of its plugin. */
	rank: number;
	result: SearchResult;
	magnet?: Magnet;
}

export interface Row extends ResultFacts {
	/** Stays the same when more copies are merged into the row. */
	key: string;
	/** Names of the plugins that found it, in their own order. */
	plugins: string[];
	open: { magnet: string } | { plugin: Plugin; ref: string };
}

export function toCopy(result: SearchResult, plugin: number, rank: number): Copy {
	if (result.ref !== undefined) return { key: `ref:${plugin}:${result.ref}`, plugin, rank, result };
	const magnet = parseMagnet(result.magnet);
	// The whole v2 hash: cut to 20 bytes it could also be claimed as a v1 hash.
	return { key: (magnet.v1 ?? magnet.v2)!, plugin, rank, result, magnet };
}

/**
 * One row per torrent, whatever the order of `copies`. Title, size and date are those of the
 * first copy that has them, by plugin and then by rank. Rows come best rank first.
 */
export function mergeCopies(copies: readonly Copy[], plugins: readonly Plugin[]): Row[] {
	const groups = new Map<string, Copy[]>();
	for (const copy of [...copies].sort((a, b) => a.rank - b.rank || a.plugin - b.plugin)) {
		const group = groups.get(copy.key);
		if (group) group.push(copy);
		else groups.set(copy.key, [copy]);
	}
	return [...groups.values()].map((group) => mergeGroup(group, plugins));
}

function mergeGroup(group: Copy[], plugins: readonly Plugin[]): Row {
	const copies = group.sort((a, b) => a.plugin - b.plugin || a.rank - b.rank);
	const [first] = copies;
	const size = copies.find((c) => c.result.size !== undefined)?.result.size;
	const published = copies.find((c) => c.result.published !== undefined)?.result.published;
	const seeders = highest(copies.map((c) => c.result.seeders));
	const leechers = highest(copies.map((c) => c.result.leechers));
	return {
		key: first.key,
		title: first.result.title,
		...(size === undefined ? {} : { size }),
		...(seeders === undefined ? {} : { seeders }),
		...(leechers === undefined ? {} : { leechers }),
		...(published === undefined ? {} : { published }),
		plugins: [...new Set(copies.map((c) => c.plugin))].map((i) => plugins[i].name),
		open: first.result.ref !== undefined ? { plugin: plugins[first.plugin], ref: first.result.ref } : { magnet: mergeMagnets(copies) },
	};
}

function mergeMagnets(copies: readonly Copy[]): string {
	const magnets = copies.map((c) => c.magnet!);
	const [first] = magnets;
	const bare = {
		infoHashHex: first.infoHashHex,
		v1: first.v1,
		// The v1 hash is enough to open a hybrid torrent, and a wrong v2 beside it would prevent that.
		v2: magnets.every((m) => m.v2 === first.v2) ? first.v2 : undefined,
		name: copies[0].result.title,
		trackers: [],
		webSeeds: [],
	};
	const trackers = interleave(magnets.map((m) => m.trackers));
	// Web seeds are written first: half of the room is the trackers', or what they need of it.
	const room = MAX_MAGNET_LENGTH - magnetUri(bare).length;
	let left = room - Math.min(room / 2, trackers.reduce((sum, t) => sum + written(t), 0));
	const webSeeds = interleave(magnets.map((m) => m.webSeeds)).filter((w) => {
		const fits = written(w) <= left;
		if (fits) left -= written(w);
		return fits;
	});
	return magnetUri({ ...bare, trackers, webSeeds });
}

/** The length of a tracker or a web seed in a magnet, with its "&tr=". */
function written(url: string): number {
	return encodeURIComponent(url).length + 4;
}

/** One from each in turn: a magnet has room for some only, and no plugin may take it all. */
function interleave(lists: readonly string[][]): string[] {
	const longest = Math.max(...lists.map((l) => l.length));
	const out = new Set<string>();
	for (let i = 0; i < longest; i++) for (const list of lists) if (i < list.length) out.add(list[i]);
	return [...out];
}

function highest(values: readonly (number | undefined)[]): number | undefined {
	const known = values.filter((v) => v !== undefined);
	return known.length > 0 ? Math.max(...known) : undefined;
}
