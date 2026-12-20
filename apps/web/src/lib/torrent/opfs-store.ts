import { PieceFile, STORE_DIR, storeNames, toStoreError, type PieceLayout, type SyncFile } from "./piece-file.ts";

interface Syncable {
	createSyncAccessHandle(): Promise<SyncFile>;
}

export async function openOpfsStore(infoHash: string, layout: PieceLayout, opts: { create?: boolean } = {}): Promise<PieceFile> {
	const names = storeNames(infoHash);
	const create = opts.create ?? true;
	let map: SyncFile | undefined;
	try {
		const root = await navigator.storage.getDirectory();
		const dir = await root.getDirectoryHandle(STORE_DIR, { create });
		const dataHandle = (await dir.getFileHandle(names.data, { create })) as unknown as Syncable;
		const mapHandle = (await dir.getFileHandle(names.map, { create })) as unknown as Syncable;
		const opened = await mapHandle.createSyncAccessHandle();
		map = opened;
		const data = await dataHandle.createSyncAccessHandle();
		return new PieceFile(data, opened, layout);
	} catch (e) {
		map?.close();
		throw toStoreError(e);
	}
}
