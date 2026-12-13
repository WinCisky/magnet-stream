// The page's handle on the saved-videos library (library-core.ts, run in
// library.worker.ts). Pieces live in OPFS, one torrent per sparse file
// (decision OQ-13, revised in the UX round):
//
// - With "Save partial video chunks" on when a video opens, it stays saved,
//   even partly, until the user deletes it.
// - Off, its torrent is ephemeral (unless saved already): OPFS is scratch
//   space while the page has videos of it open (holdTorrent). The page
//   holds the torrent's Web Lock (shared) meanwhile, and when its last
//   video closes (the view unmounted, the page left for good) it lets go
//   and asks the library to discard the files, which happens only if no
//   other tab holds the lock. What a closing page couldn't delete (a killed
//   tab, files still in use) is swept at the next start (sweepEphemeral).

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

/**
 * Deletes fail while a session holds the torrent's files open: ask the
 * sessions to let go of the files they aren't writing, then try again once.
 */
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

/**
 * Record that a file of this torrent is being recovered (and when).
 * `ephemeral`: opened with "Save partial video chunks" off (and its lock
 * held, see holdTorrent). Resolves with what the torrent is now: a torrent
 * saved already stays saved.
 */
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

/** How much of each recorded file of one torrent is saved, by file index. */
export async function savedProgress(infoHash: string): Promise<Map<number, SavedProgress>> {
	if (!libraryAvailable()) return new Map();
	return call("progress", { infoHash });
}

/** Verified pieces saved for this torrent (from any session). */
export async function storedPieces(infoHash: string): Promise<number[]> {
	if (!libraryAvailable()) return [];
	return call("pieces", { infoHash });
}

/** A saved file's bytes, for a download (every piece must be saved), read a piece at a time. */
export async function savedFileBytes(infoHash: string, index: number): Promise<ReadableStream<Uint8Array>> {
	const { file, pieceLength } = await call<{ file: SavedFileRecord; pieceLength: number }>("file", { infoHash, index });
	const load = (piece: number) => call<Uint8Array>("read", { infoHash, start: piece * pieceLength, end: (piece + 1) * pieceLength, pieceLength }).then((b) => (b.length > 0 ? b : undefined));
	return fileBytes(load, file, pieceLength);
}

/** Delete one file's pieces, keeping those another saved file still covers. */
export function deleteSavedFile(infoHash: string, index: number): Promise<void> {
	return deleting(() => call("delete-file", { infoHash, index }));
}

export function deleteSavedTorrent(infoHash: string): Promise<void> {
	return deleting(() => call("delete-torrent", { infoHash }));
}

/** Everything saved in this browser, in one action. */
export function deleteAllSaved(): Promise<void> {
	if (!libraryAvailable()) return Promise.resolve();
	return deleting(() => call("delete-all"));
}

// --- ephemeral torrents: the page's holds, the discard, the sweep ---------------

/** How long a hold waits for the start sweep before taking its lock anyway. */
const SWEEP_WAIT_MS = 3_000;
/**
 * A torrent's last video closed: its lock goes after this, unless another
 * video of it opens meanwhile (another file of the torrent, back and forth:
 * the new view may mount after the old one unmounted).
 */
export const CLOSE_GRACE_MS = 500;

let swept: Promise<{ deleted: number; kept: number } | null> | undefined;
const ignore = (): void => {};

/**
 * Once per page, at start: discard the ephemeral torrents no tab holds
 * (left by a killed tab, or by a page that left before its delete ended).
 * Resolves with how many went and how many stayed (held by another tab,
 * in use, or the session memory unreadable); null when there is no
 * library or it failed. Never rejects.
 */
export function sweepEphemeral(): Promise<{ deleted: number; kept: number } | null> {
	swept ??= libraryAvailable() ? call<{ deleted: number; kept: number }>("sweep").catch(() => null) : Promise.resolve(null);
	return swept;
}

/** Whether this page can hold torrent locks (the Web Locks API, OPFS and workers). */
function locksAvailable(): boolean {
	return libraryAvailable() && typeof navigator.locks?.request === "function";
}

/** This page's shared lock on a torrent (null: no Web Locks, or refused). */
async function lockTorrent(infoHash: string): Promise<HeldLock | null> {
	if (!locksAvailable()) return null;
	// Leftovers go before any video takes its lock: a reloaded video starts afresh.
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
	// The last video of an ephemeral torrent closed (its lock let go): the
	// sessions close the store files they don't write to, then the library
	// discards the torrent if no tab holds it (and tries again for a few
	// seconds while the files are in use; the next start sweeps the rest).
	// Leaving, both are sent in this task: the page may not get another.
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

/**
 * Hold a torrent while one of its videos is open in this page (see
 * torrent-holds.ts). `ephemeral`: "Save partial video chunks" is off as the
 * video opens (the choice holds until it closes). When the last hold goes,
 * an ephemeral torrent's files are discarded: the library checks the
 * record, the session memory and the other tabs' locks first.
 */
export function holdTorrent(infoHash: string, opts: { ephemeral: boolean }): TorrentHold {
	if (!listening && typeof window !== "undefined") {
		listening = true;
		// Leaving for good: torrents in their grace go now.
		window.addEventListener("pagehide", (event) => {
			if (!event.persisted) holds.leave();
		});
	}
	return holds.hold(infoHash, opts);
}

function discard(infoHash: string): Promise<DiscardResult | undefined> {
	return call<DiscardResult>("discard", { infoHash }).catch(() => undefined);
}
