// The page's holds on torrents (OQ-13 revised): one lock per torrent for
// all its open videos, the grace that lets another file of the torrent take
// over without the pieces being deleted in between, and a page leaving.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TorrentHolds, type HeldLock } from "./torrent-holds";

const A = "a".repeat(40);
const B = "b".repeat(40);
const GRACE = 500;

function setup(opts: { locks?: boolean } = {}) {
	const events: string[] = [];
	const holds = new TorrentHolds({
		lock: async (infoHash) => {
			if (opts.locks === false) return null;
			events.push(`lock ${infoHash[0]}`);
			return {
				release: async () => {
					events.push(`unlock ${infoHash[0]}`);
				},
			} satisfies HeldLock;
		},
		closed: (infoHash, unloading) => {
			events.push(`closed ${infoHash[0]}${unloading ? " leaving" : ""}`);
		},
		graceMs: GRACE,
	});
	return { holds, events };
}

describe("torrent holds", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("an ephemeral video: ready once the lock is held, discarded after the grace once it closes", async () => {
		const { holds, events } = setup();
		const hold = holds.hold(A, { ephemeral: true });
		expect(await hold.ready).toEqual({ ephemeral: true });
		expect(events).toEqual(["lock a"]);
		hold.release();
		hold.release();
		await vi.advanceTimersByTimeAsync(GRACE - 1);
		expect(events).toEqual(["lock a"]);
		await vi.advanceTimersByTimeAsync(1);
		// The lock goes first: the library may take it exclusively to delete.
		expect(events).toEqual(["lock a", "unlock a", "closed a"]);
		expect(holds.size).toBe(0);
	});

	it("another file of the torrent opened right after (the picker, back/forward) keeps the lock and the pieces", async () => {
		const { holds, events } = setup();
		const first = holds.hold(A, { ephemeral: true });
		await first.ready;
		// The old view unmounts, the new one mounts a moment later.
		first.release();
		await vi.advanceTimersByTimeAsync(GRACE / 2);
		const second = holds.hold(A, { ephemeral: true });
		expect(await second.ready).toEqual({ ephemeral: true });
		await vi.advanceTimersByTimeAsync(GRACE * 4);
		expect(events).toEqual(["lock a"]);
		// The new view mounting first works the same.
		const third = holds.hold(A, { ephemeral: true });
		second.release();
		await vi.advanceTimersByTimeAsync(GRACE * 4);
		expect(events).toEqual(["lock a"]);
		third.release();
		await vi.advanceTimersByTimeAsync(GRACE);
		expect(events).toEqual(["lock a", "unlock a", "closed a"]);
	});

	it("a torrent opened with the option on is never discarded; one video with it off makes it a candidate (the library decides)", async () => {
		const { holds, events } = setup();
		const kept = holds.hold(A, { ephemeral: false });
		expect(await kept.ready).toEqual({ ephemeral: false });
		kept.release();
		await vi.advanceTimersByTimeAsync(GRACE);
		expect(events).toEqual(["lock a", "unlock a"]);
		events.length = 0;
		const on = holds.hold(B, { ephemeral: false });
		const off = holds.hold(B, { ephemeral: true });
		expect(await on.ready).toEqual({ ephemeral: false });
		expect(await off.ready).toEqual({ ephemeral: true });
		on.release();
		off.release();
		await vi.advanceTimersByTimeAsync(GRACE);
		expect(events).toEqual(["lock b", "unlock b", "closed b"]);
	});

	it("without Web Locks nothing is ephemeral, and nothing is discarded", async () => {
		const { holds, events } = setup({ locks: false });
		const hold = holds.hold(A, { ephemeral: true });
		expect(await hold.ready).toEqual({ ephemeral: false });
		hold.release();
		await vi.advanceTimersByTimeAsync(GRACE);
		expect(events).toEqual([]);
	});

	it("a page leaving for good lets go at once: an open video, and one in its grace", async () => {
		const { holds, events } = setup();
		const a = holds.hold(A, { ephemeral: true });
		const b = holds.hold(B, { ephemeral: true });
		await a.ready;
		await b.ready;
		b.release();
		// pagehide: the library's listener first (torrents in their grace), then the view's own.
		holds.leave();
		a.release({ unloading: true });
		// Sent in the same task: no timer, no await.
		expect(events).toEqual(["lock a", "lock b", "unlock b", "closed b leaving", "unlock a", "closed a leaving"]);
		expect(holds.size).toBe(0);
		await vi.advanceTimersByTimeAsync(GRACE * 2);
		expect(events).toHaveLength(6);
	});

	it("a page leaving before the lock was granted discards nothing (its recovery never started)", async () => {
		const events: string[] = [];
		let grant: (lock: HeldLock) => void = () => {};
		const holds = new TorrentHolds({
			lock: () => new Promise((resolve) => (grant = resolve)),
			closed: (infoHash) => void events.push(`closed ${infoHash[0]}`),
			graceMs: GRACE,
		});
		const hold = holds.hold(A, { ephemeral: true });
		hold.release({ unloading: true });
		grant({ release: async () => void events.push("unlock") });
		await vi.advanceTimersByTimeAsync(GRACE);
		expect(events).toEqual([]);
	});
});
