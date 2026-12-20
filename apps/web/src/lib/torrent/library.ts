import { fileBytes } from "./download";
import type { DiscardResult, SavedFile, SavedFileRecord, SavedLibrary, SavedProgress, UnnamedTorrent } from "./library-core.ts";
import { torrentLockName } from "./library-core.ts";
import { PageSession } from "./page-session";
import { StoreError, type StoreErrorCode } from "./piece-file.ts";
import { TorrentHolds, type HeldLock, type TorrentHold } from "./torrent-holds.ts";
import LibraryWorker from "./library.worker.ts?worker&inline";

export { exclusivePieces, fileProgress, pieceSpan } from "./library-core.ts";
export type { DiscardResult, SavedFile, SavedFileRecord, SavedLibrary, SavedProgress, TorrentHold, UnnamedTorrent };

let worker: Worker | undefined;
let nextReq = 1;
const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();

export function libraryAvailable(): boolean {
	return typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function" && typeof Worker !== "undefined";
}

function call<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
	if (!libraryAvailable()) return Promise.reject(new StoreError("unavailable", "This browser doesn't let the page save anything"));
	if (!worker) {
		worker = new LibraryWorker();
		worker.onmessage = (event: MessageEvent) => {
			const msg = event.data as { req: number; ok: boolean; value?: unknown; code?: StoreErrorCode; message?: string };
			const p = pending.get(msg.req);
			if (!p) return;
			pending.delete(msg.req);
			if (msg.ok) p.resolve(msg.value);
			else p.reject(new StoreError(msg.code ?? "io", msg.message ?? "storage error"));
		};
	}
	const req = nextReq++;
	return new Promise<T>((resolve, reject) => {
		pending.set(req, { resolve: resolve as (value: unknown) => void, reject });
		worker!.postMessage({ req, op, args });
	});
}

async function deleting(run: () => Promise<void>): Promise<void> {
	try {
		await run();
	} catch (e) {
		if (!(e instanceof StoreError) || e.code !== "busy") throw e;
		await PageSession.releaseStores();
		try {
			await run();
		} catch (again) {
			if (again instanceof StoreError && again.code === "busy") throw new Error("This video is being recovered right now: close it, then delete it.", { cause: again });
			throw again;
		}
	}
}

export function rememberFile(
	infoHash: string,
	torrent: { name: string; magnet: string; pieceLength: number; totalLength: number },
	file: Omit<SavedFileRecord, "openedAt">,
	opts: { ephemeral?: boolean } = {},
): Promise<{ ephemeral: boolean }> {
	return call("remember", { infoHash, torrent, file, ephemeral: opts.ephemeral === true });
}

export async function listSaved(): Promise<SavedLibrary> {
	if (!libraryAvailable()) return { files: [], unnamed: [] };
	return call("list");
}

export async function savedProgress(infoHash: string): Promise<Map<number, SavedProgress>> {
	if (!libraryAvailable()) return new Map();
	return call("progress", { infoHash });
}

export async function storedPieces(infoHash: string): Promise<number[]> {
	if (!libraryAvailable()) return [];
	return call("pieces", { infoHash });
}

export async function savedFileBytes(infoHash: string, index: number): Promise<ReadableStream<Uint8Array>> {
	const { file, pieceLength } = await call<{ file: SavedFileRecord; pieceLength: number }>("file", { infoHash, index });
	const load = (piece: number) => call<Uint8Array>("read", { infoHash, start: piece * pieceLength, end: (piece + 1) * pieceLength, pieceLength }).then((b) => (b.length > 0 ? b : undefined));
	return fileBytes(load, file, pieceLength);
}

export function deleteSavedFile(infoHash: string, index: number): Promise<void> {
	return deleting(() => call("delete-file", { infoHash, index }));
}

export function deleteSavedTorrent(infoHash: string): Promise<void> {
	return deleting(() => call("delete-torrent", { infoHash }));
}

export function deleteAllSaved(): Promise<void> {
	if (!libraryAvailable()) return Promise.resolve();
	return deleting(() => call("delete-all"));
}

const SWEEP_WAIT_MS = 3_000;
export const CLOSE_GRACE_MS = 500;

let swept: Promise<{ deleted: number; kept: number } | null> | undefined;
const ignore = (): void => {};

export function sweepEphemeral(): Promise<{ deleted: number; kept: number } | null> {
	swept ??= libraryAvailable() ? call<{ deleted: number; kept: number }>("sweep").catch(() => null) : Promise.resolve(null);
	return swept;
}

function locksAvailable(): boolean {
	return libraryAvailable() && typeof navigator.locks?.request === "function";
}

async function lockTorrent(infoHash: string): Promise<HeldLock | null> {
	if (!locksAvailable()) return null;
	await Promise.race([sweepEphemeral(), new Promise((resolve) => setTimeout(resolve, SWEEP_WAIT_MS))]);
	try {
		const name = await torrentLockName(infoHash);
		return await new Promise<HeldLock | null>((resolve) => {
			let unlock: () => void = ignore;
			const request = navigator.locks.request(name, { mode: "shared" }, () => {
				const until = new Promise<void>((done) => (unlock = done));
				resolve({
					release: () => {
						unlock();
						return request.then(ignore, ignore);
					},
				});
				return until;
			});
			request.catch(() => resolve(null));
		});
	} catch {
		return null;
	}
}

const holds = new TorrentHolds({
	lock: lockTorrent,
	closed: async (infoHash, unloading) => {
		if (unloading) {
			void PageSession.releaseStores();
			void discard(infoHash);
			return;
		}
		await PageSession.releaseStores();
		await discard(infoHash);
	},
	graceMs: CLOSE_GRACE_MS,
});
let listening = false;

export function holdTorrent(infoHash: string, opts: { ephemeral: boolean }): TorrentHold {
	if (!listening && typeof window !== "undefined") {
		listening = true;
		window.addEventListener("pagehide", (event) => {
			if (!event.persisted) holds.leave();
		});
	}
	return holds.hold(infoHash, opts);
}

function discard(infoHash: string): Promise<DiscardResult | undefined> {
	return call<DiscardResult>("discard", { infoHash }).catch(() => undefined);
}
