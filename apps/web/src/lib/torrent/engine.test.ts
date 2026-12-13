// The recovery engine and the library (OQ-13 revised): the file's record is
// written before the recovery may save anything, a scratch (ephemeral) open
// whose record couldn't be written keeps its pieces in memory, and a
// download of the file stops reading once the video closes.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Metainfo } from "@magnet-stream/engine/metainfo";
import { RecoveryEngine } from "./engine";
import type { PageSession } from "./page-session";
import { fakeTorrent } from "./test-helpers";

const library = vi.hoisted(() => ({
	rememberFile: vi.fn<(...args: unknown[]) => Promise<{ ephemeral: boolean }>>(),
	storedPieces: vi.fn<(infoHash: string) => Promise<number[]>>(),
	events: [] as string[],
}));

vi.mock("./library", () => ({
	libraryAvailable: () => true,
	rememberFile: library.rememberFile,
	storedPieces: library.storedPieces,
}));

/** Just enough of a tunnel session: what the engine asks of it, recorded. */
function fakeSession(data: Uint8Array, pieceLength: number) {
	const recoveries: { save?: boolean; have?: readonly number[] }[] = [];
	const reads: number[] = [];
	const session = {
		baseline: () => ({ upgrades: 0, messages: 0 }),
		acquire: () => () => {},
		setBitrate: () => {},
		recover: (_range: unknown, opts: { save?: boolean; have?: readonly number[] }) => {
			library.events.push("recover");
			recoveries.push(opts);
			return { seek() {}, setPosition() {}, lost() {}, stop() {} };
		},
		readPiece: async (piece: number) => {
			reads.push(piece);
			return data.slice(piece * pieceLength, (piece + 1) * pieceLength);
		},
		diag: undefined,
		health: undefined,
		peerStats: { known: 0, delivered: 0 },
		tunnelStats: { upgrades: 0, messages: 0 },
	};
	return { session: session as unknown as PageSession, recoveries, reads };
}

async function setup(pieces: number[] = []) {
	const { meta, data } = await fakeTorrent(16, 64);
	const fake = fakeSession(data, 16);
	library.storedPieces.mockImplementation(async () => {
		library.events.push("list");
		return pieces;
	});
	const engine = new RecoveryEngine({
		infoHash: meta.infoHash,
		magnet: `magnet:?xt=urn:btih:${meta.infoHash}`,
		file: { index: 0, path: "fake.mp4", offset: 0, size: 64 },
		session: fake.session,
		knownMeta: meta as Metainfo,
		onSnapshot: () => {},
	});
	return { engine, data, ...fake };
}

describe("recovery engine and the library", () => {
	beforeEach(() => {
		library.events.length = 0;
		library.rememberFile.mockReset();
		library.storedPieces.mockReset();
	});
	afterEach(() => vi.restoreAllMocks());

	it("writes the record before the recovery may save, and saves to OPFS", async () => {
		library.rememberFile.mockImplementation(async (...args: unknown[]) => {
			library.events.push("record");
			return { ephemeral: (args[3] as { ephemeral?: boolean }).ephemeral === true };
		});
		const { engine, recoveries } = await setup([1]);
		await engine.start({ ephemeral: true });
		expect(library.rememberFile.mock.calls[0][3]).toEqual({ ephemeral: true });
		expect(library.events.indexOf("record")).toBeLessThan(library.events.indexOf("recover"));
		expect(recoveries).toEqual([expect.objectContaining({ save: true, have: [1] })]);
		engine.stop();
	});

	it("a scratch open whose record couldn't be written keeps its pieces in memory (they'd read as saved forever)", async () => {
		library.rememberFile.mockRejectedValue(new Error("busy"));
		const snapshots: string[] = [];
		const { engine, recoveries } = await setup([1, 2]);
		(engine as unknown as { opts: { onSnapshot: (s: { storage: string | null }) => void } }).opts.onSnapshot = (s) => void snapshots.push(String(s.storage));
		await engine.start({ ephemeral: true });
		expect(recoveries).toEqual([expect.objectContaining({ save: false, have: [] })]);
		await vi.waitFor(() => expect(snapshots.at(-1)).toBe("memory"));
		engine.stop();
	});

	it("a saved open whose record couldn't be written still saves (pieces without a record read as saved)", async () => {
		library.rememberFile.mockRejectedValue(new Error("busy"));
		const { engine, recoveries } = await setup([]);
		await engine.start({ ephemeral: false });
		expect(recoveries).toEqual([expect.objectContaining({ save: true })]);
		engine.stop();
	});

	it("a download of the file stops reading once the video closes", async () => {
		library.rememberFile.mockResolvedValue({ ephemeral: true });
		const { engine, data, recoveries, reads } = await setup([0, 1, 2, 3]);
		await engine.start({ ephemeral: true });
		expect(recoveries).toEqual([]);
		const bytes = engine.fileBytes();
		expect(bytes).not.toBeNull();
		const reader = bytes!.getReader();
		expect((await reader.read()).value).toEqual(data.subarray(0, 16));
		const before = reads.length;
		engine.stop();
		await expect(reader.read()).rejects.toThrow(/closed/);
		expect(reads.length).toBe(before);
	});
});
