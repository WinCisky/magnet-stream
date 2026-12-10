// A .torrent file the user picked or dropped (IMP-01): read in the page
// (its size checked before a byte is read), parsed and verified against
// its own hash, and turned into the magnet that names the session in the
// URL and the saved list. The bytes then go to the session worker, which
// parses them again (they are untrusted there too) and lists the files at
// once. Nothing about the file (its name, trackers, URLs) is logged.

import { MAX_TORRENT_BYTES } from "./session-protocol.ts";

export interface TorrentInput {
	/** The magnet of the file: info-hashes, name, its web seeds (`ws=`) and trackers that fit. */
	magnet: string;
	/** The file's bytes, to transfer to the session worker. */
	bytes: ArrayBuffer;
}

export class TorrentInputError extends Error {}

/** Read and check a .torrent file. */
export async function readTorrentFile(file: Pick<File, "size" | "arrayBuffer">): Promise<TorrentInput> {
	if (file.size === 0) throw new TorrentInputError("This .torrent file is empty.");
	if (file.size > MAX_TORRENT_BYTES) throw new TorrentInputError("This .torrent file is too large.");
	let bytes: ArrayBuffer;
	try {
		bytes = await file.arrayBuffer();
	} catch {
		throw new TorrentInputError("The file couldn't be read.");
	}
	if (bytes.byteLength === 0 || bytes.byteLength > MAX_TORRENT_BYTES) throw new TorrentInputError("This .torrent file is too large.");
	const { TorrentFileError, parseTorrentFile, torrentMagnet } = await import("@magnet-stream/engine/torrent-file");
	try {
		const parsed = await parseTorrentFile(new Uint8Array(bytes));
		return { magnet: torrentMagnet(parsed), bytes };
	} catch (e) {
		if (e instanceof TorrentFileError) throw new TorrentInputError("This is not a valid .torrent file.");
		throw e;
	}
}
