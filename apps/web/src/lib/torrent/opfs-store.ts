// The engine worker's piece store: a torrent's data and map files in OPFS
// (piece-file.ts) opened with FileSystemSyncAccessHandle, which only a
// dedicated worker can do. Only one handle per file may be open at a time,
// so the worker closes them when it has nothing to write (see
// session.worker.ts); the library reads with getFile() meanwhile.

import { PieceFile, STORE_DIR, storeNames, toStoreError, type PieceLayout, type SyncFile } from "./piece-file.ts";

interface Syncable {
	createSyncAccessHandle(): Promise<SyncFile>;
}

/**
 * Open a torrent's store. `create: false` (reads only) opens only files
 * that are there: a read never brings back the files of a torrent deleted
 * meanwhile (an empty data file under an old map would read as verified
 * zeros); missing files fail with a StoreError.
 */
export async function openOpfsStore(infoHash: string, layout: PieceLayout, opts: { create?: boolean } = {}): Promise<PieceFile> {
	const names = storeNames(infoHash);
	const create = opts.create ?? true;
	let map: SyncFile | undefined;
	try {
		const root = await navigator.storage.getDirectory();
		const dir = await root.getDirectoryHandle(STORE_DIR, { create });
		// Worker-only API, absent from the DOM typings.
		const dataHandle = (await dir.getFileHandle(names.data, { create })) as unknown as Syncable;
		const mapHandle = (await dir.getFileHandle(names.map, { create })) as unknown as Syncable;
		// The map is held whenever the data file is (opened first, closed last):
		// a delete, which removes the map first, then finds both in use or neither.
		const opened = await mapHandle.createSyncAccessHandle();
		map = opened;
		const data = await dataHandle.createSyncAccessHandle();
		return new PieceFile(data, opened, layout);
	} catch (e) {
		map?.close();
		throw toStoreError(e);
	}
}
