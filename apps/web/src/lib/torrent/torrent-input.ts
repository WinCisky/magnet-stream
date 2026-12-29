import { MAX_TORRENT_BYTES } from "./session-protocol.ts";

export interface TorrentInput {
	magnet: string;
	bytes: ArrayBuffer;
}

export class TorrentInputError extends Error {}

export async function readTorrentFile(source: Pick<File, "size" | "arrayBuffer"> | ArrayBuffer): Promise<TorrentInput> {
	const size = source instanceof ArrayBuffer ? source.byteLength : source.size;
	if (size === 0) throw new TorrentInputError("This .torrent file is empty.");
	if (size > MAX_TORRENT_BYTES) throw new TorrentInputError("This .torrent file is too large.");
	let bytes: ArrayBuffer;
	try {
		bytes = source instanceof ArrayBuffer ? source : await source.arrayBuffer();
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
