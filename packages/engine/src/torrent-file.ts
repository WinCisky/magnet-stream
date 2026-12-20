import { BencodeError, decodeBencode, dictValueSpan, getDict, getInt, type Bencoded } from "./bencode.ts";
import { hexToBytes, isTrackerUrl, isWebSeedUrl, magnetUri, type Magnet } from "./magnet.ts";
import { DEFAULT_MAX_METADATA_SIZE } from "./metadata.ts";
import { MetainfoError, parseInfoDict, webSeedList, type ExpectedHashes, type Metainfo, type MetainfoLimits } from "./metainfo.ts";

export const MAX_TORRENT_FILE_SIZE = DEFAULT_MAX_METADATA_SIZE + 256 * 1024;
export const MAX_TORRENT_TRACKERS = 50;
const MAX_TIERS = 64;
const MAX_TIER_SIZE = 64;
const MAX_TRACKER_BYTES = 1024;

export interface ParsedTorrentFile {
	infoBytes: Uint8Array;
	meta: Metainfo;
	trackers: string[];
	webSeeds: string[];
}

export class TorrentFileError extends Error {}

export interface TorrentFileLimits extends MetainfoLimits {
	maxSize?: number;
}

const strict = new TextDecoder("utf-8", { fatal: true });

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

export function torrentMagnet(torrent: Pick<ParsedTorrentFile, "meta" | "trackers" | "webSeeds">): string {
	return magnetUri(magnetOf(torrent));
}
