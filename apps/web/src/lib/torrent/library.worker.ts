import * as core from "./library-core.ts";
import { sessionMemory } from "./memory-db.ts";
import { toStoreError } from "./piece-file.ts";

const scope = self as unknown as {
	onmessage: ((event: MessageEvent) => void) | null;
	postMessage(message: unknown, transfer?: Transferable[]): void;
};

let migrated: Promise<unknown> | undefined;

const webLocks = typeof navigator !== "undefined" && typeof navigator.locks?.request === "function" ? navigator.locks : undefined;
const locks: core.TorrentLocks | undefined = webLocks ? core.webTorrentLocks(webLocks) : undefined;
const recordLock: core.RecordLock = webLocks ? core.webRecordLock(webLocks) : core.noRecordLock;
const DISCARD_RETRIES_MS = [200, 500, 1_000, 2_000];
const SWEEP_RETRIES_MS = [300, 1_000];

async function savedMarks(): Promise<core.SavedMarks> {
	const memory = await sessionMemory();
	return {
		isSaved: async (infoHash) => {
			if (typeof indexedDB === "undefined") return false;
			if (!memory) throw new Error("the session memory can't be read");
			return memory.isSaved(infoHash);
		},
		markSaved: async (infoHash) => {
			await memory?.markSaved(infoHash);
		},
	};
}

async function isSaved(infoHash: string): Promise<boolean> {
	return (await savedMarks()).isSaved(infoHash);
}

async function root(): Promise<core.DirHandleLike> {
	const dir = (await navigator.storage.getDirectory()) as unknown as core.DirHandleLike;
	migrated ??= typeof caches === "undefined" ? Promise.resolve(0) : core.migrateLegacy(dir, caches).catch(() => 0);
	await migrated;
	return dir;
}

const hex = (v: unknown): string => {
	if (typeof v !== "string" || !/^[0-9a-f]{40}$/.test(v)) throw new Error("bad info-hash");
	return v;
};
const whole = (v: unknown): number => {
	if (!Number.isSafeInteger(v) || (v as number) < 0) throw new Error("bad number");
	return v as number;
};
const text = (v: unknown, max: number): string => {
	if (typeof v !== "string" || v.length > max) throw new Error("bad text");
	return v;
};

async function run(op: string, a: Record<string, unknown>): Promise<unknown> {
	const dir = await root();
	switch (op) {
		case "list":
			return core.listSaved(dir);
		case "progress":
			return core.savedProgress(dir, hex(a.infoHash));
		case "pieces":
			return [...(await core.storedPieces(dir, hex(a.infoHash)))];
		case "remember": {
			const t = a.torrent as Record<string, unknown>;
			const f = a.file as Record<string, unknown>;
			const infoHash = hex(a.infoHash);
			const torrent = { name: text(t.name, 4096), magnet: text(t.magnet, 8192), pieceLength: whole(t.pieceLength), totalLength: whole(t.totalLength) };
			const file = { index: whole(f.index), path: text(f.path, 4096), offset: whole(f.offset), size: whole(f.size) };
			return core.rememberOpened(dir, infoHash, torrent, file, {
				ephemeral: a.ephemeral === true && locks !== undefined,
				memory: await savedMarks(),
				recordLock,
			});
		}
		case "discard":
			return core.discardEphemeral(dir, hex(a.infoHash), { locks, isSaved, recordLock, retries: DISCARD_RETRIES_MS });
		case "sweep":
			return core.sweepEphemeral(dir, { locks, isSaved, recordLock, retries: SWEEP_RETRIES_MS });
		case "file":
			return core.savedFile(dir, hex(a.infoHash), whole(a.index));
		case "read":
			return core.readSaved(dir, hex(a.infoHash), whole(a.start), whole(a.end), whole(a.pieceLength));
		case "delete-file": {
			const infoHash = hex(a.infoHash);
			const index = whole(a.index);
			const removed = await recordLock(infoHash, () => core.deleteSavedFile(dir, infoHash, index));
			const memory = await sessionMemory();
			await (removed ? memory?.forgetTorrent(infoHash) : memory?.forgetFile(infoHash, index));
			return undefined;
		}
		case "delete-torrent": {
			const infoHash = hex(a.infoHash);
			await core.deleteSavedTorrent(dir, infoHash);
			await (await sessionMemory())?.forgetTorrent(infoHash);
			return undefined;
		}
		case "delete-all": {
			let error: unknown;
			try {
				await core.deleteAllSaved(dir, typeof caches === "undefined" ? undefined : caches);
			} catch (e) {
				error = e;
			}
			const kept = error ? await core.savedTorrents(dir).catch(() => new Set<string>()) : undefined;
			await (await sessionMemory())?.forgetAll(kept);
			if (error) throw error;
			return undefined;
		}
		default:
			throw new Error("unknown request");
	}
}

scope.onmessage = (event: MessageEvent) => {
	const msg = event.data as { req?: unknown; op?: unknown; args?: unknown } | null;
	if (!msg || !Number.isInteger(msg.req) || typeof msg.op !== "string") return;
	const req = msg.req as number;
	const args = msg.args && typeof msg.args === "object" ? (msg.args as Record<string, unknown>) : {};
	run(msg.op, args).then(
		(value) => scope.postMessage({ req, ok: true, value }, value instanceof Uint8Array ? [value.buffer] : []),
		(e: unknown) => {
			const err = toStoreError(e);
			scope.postMessage({ req, ok: false, code: err.code, message: err.message.slice(0, 200) });
		},
	);
};
