// .torrent files (BEP 3, BEP 12, BEP 19, BEP 52): untrusted input, parsed
// strictly. A file carries everything a magnet makes the session fetch
// first (the info dict: file list and piece hashes), plus its trackers
// (`announce`, `announce-list`) and its web seeds (the top-level
// `url-list`, where real torrents put them).
//
// The info-hash is computed from the exact bytes of the `info` value as
// they appear in the file (never re-encoded: an encoder could order keys
// differently and change the hash): SHA-1 for v1 and hybrid, SHA-256 for
// v2. Those bytes then go through parseInfoDict like any fetched metadata.
//
// Everything else (`comment`, `created by`, `creation date`, `nodes`,
// `httpseeds`, `piece layers`) is ignored. Trackers and web seeds are kept
// as raw strings, bounded; the session filters them as it filters a
// magnet's `tr=` and `ws=` (magnetOf, then webseed.ts for every URL).

import { BencodeError, decodeBencode, dictValueSpan, getDict, getInt, type Bencoded } from "./bencode.ts";
import { hexToBytes, isTrackerUrl, isWebSeedUrl, magnetUri, type Magnet } from "./magnet.ts";
import { DEFAULT_MAX_METADATA_SIZE } from "./metadata.ts";
import { MetainfoError, parseInfoDict, webSeedList, type ExpectedHashes, type Metainfo, type MetainfoLimits } from "./metainfo.ts";

/** Largest .torrent file read: the metadata cap plus room for the outer dict (trackers, web seeds, v2 piece layers are inside it). */
export const MAX_TORRENT_FILE_SIZE = DEFAULT_MAX_METADATA_SIZE + 256 * 1024;
/** Trackers kept from `announce` and `announce-list` (as many as a magnet's `tr=`). */
export const MAX_TORRENT_TRACKERS = 50;
/** `announce-list` tiers read, and trackers read in a tier (the rest is ignored). */
const MAX_TIERS = 64;
const MAX_TIER_SIZE = 64;
const MAX_TRACKER_BYTES = 1024;

export interface ParsedTorrentFile {
	/** The `info` value's exact bytes in the file (what the info-hash is computed from). */
	infoBytes: Uint8Array;
	/** The verified info dict. */
	meta: Metainfo;
	/** `announce` then `announce-list` (tiers flattened, in order): raw strings, deduplicated, at most 50. */
	trackers: string[];
	/** The top-level `url-list` (BEP 19): raw strings, at most 16 of at most 2048 bytes. */
	webSeeds: string[];
}

export class TorrentFileError extends Error {}

export interface TorrentFileLimits extends MetainfoLimits {
	/** Largest file accepted (default MAX_TORRENT_FILE_SIZE). */
	maxSize?: number;
}

const strict = new TextDecoder("utf-8", { fatal: true });

/** Parse a .torrent file and verify its info dict against its own hash. */
export async function parseTorrentFile(bytes: Uint8Array, limits: TorrentFileLimits = {}): Promise<ParsedTorrentFile> {
	const maxSize = limits.maxSize ?? MAX_TORRENT_FILE_SIZE;
	if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new TorrentFileError("The .torrent file is empty");
	if (bytes.length > maxSize) throw new TorrentFileError("The .torrent file is too large");
	let top: Bencoded;
	let span: { start: number; end: number } | undefined;
	try {
		top = decodeBencode(bytes);
		span = top instanceof Map ? dictValueSpan(bytes, "info") : undefined;
	} catch (e) {
		if (e instanceof BencodeError) throw new TorrentFileError("Not a valid .torrent file");
		throw e;
	}
	if (!(top instanceof Map)) throw new TorrentFileError("Not a valid .torrent file");
	const info = getDict(top, "info");
	if (!info || !span) throw new TorrentFileError("The .torrent file has no info dictionary");
	const infoBytes = bytes.slice(span.start, span.end);

	// Which hashes name this torrent follows from what the dict holds (parseInfoDict checks it again).
	const hasV1 = info.has("pieces");
	const hasV2 = getInt(info, "meta version") === 2 && info.get("file tree") instanceof Map;
	if (!hasV1 && !hasV2) throw new TorrentFileError("The .torrent file has no piece hashes");
	const expected: ExpectedHashes = {};
	if (hasV1) expected.v1 = await digestHex("SHA-1", infoBytes);
	if (hasV2) expected.v2 = await digestHex("SHA-256", infoBytes);
	let meta: Metainfo;
	try {
		meta = await parseInfoDict(infoBytes, expected, limits);
	} catch (e) {
		if (e instanceof MetainfoError) throw new TorrentFileError(`The .torrent file's info dictionary is invalid: ${e.message}`);
		throw e;
	}
	return { infoBytes, meta, trackers: trackersOf(top), webSeeds: webSeedList(top.get("url-list")) };
}

/**
 * The magnet a .torrent file stands for: its info-hashes (v1 and/or v2, the
 * wire hash as parseMagnet picks it), its name, and its trackers and web
 * seeds filtered as a magnet's `tr=` and `ws=` are.
 */
export function magnetOf(torrent: Pick<ParsedTorrentFile, "meta" | "trackers" | "webSeeds">): Magnet {
	const { meta } = torrent;
	return {
		infoHash: hexToBytes(meta.infoHash),
		infoHashHex: meta.infoHash,
		...(meta.infoHashV1 ? { v1: meta.infoHashV1 } : {}),
		...(meta.infoHashV2 ? { v2: meta.infoHashV2 } : {}),
		name: meta.name,
		trackers: torrent.trackers.filter(isTrackerUrl).slice(0, MAX_TORRENT_TRACKERS),
		peers: [],
		webSeeds: torrent.webSeeds.filter(isWebSeedUrl),
	};
}

/** `announce` (a string) and `announce-list` (a list of lists of strings); anything of another shape is ignored. */
function trackersOf(top: Map<string, Bencoded>): string[] {
	const out: string[] = [];
	const add = (value: Bencoded | undefined) => {
		if (out.length >= MAX_TORRENT_TRACKERS || !(value instanceof Uint8Array) || value.length === 0 || value.length > MAX_TRACKER_BYTES) return;
		let url: string;
		try {
			url = strict.decode(value).trim();
		} catch {
			return;
		}
		if (url !== "" && !out.includes(url)) out.push(url);
	};
	add(top.get("announce"));
	const tiers = top.get("announce-list");
	if (Array.isArray(tiers)) {
		for (const tier of tiers.slice(0, MAX_TIERS)) {
			if (Array.isArray(tier)) for (const url of tier.slice(0, MAX_TIER_SIZE)) add(url);
		}
	}
	return out;
}

async function digestHex(algorithm: "SHA-1" | "SHA-256", data: Uint8Array): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest(algorithm, data as Uint8Array<ArrayBuffer>));
	return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The magnet link of a .torrent file (magnetOf, within the magnet size cap): what the page keeps in its URL and saved list. */
export function torrentMagnet(torrent: Pick<ParsedTorrentFile, "meta" | "trackers" | "webSeeds">): string {
	return magnetUri(magnetOf(torrent));
}
