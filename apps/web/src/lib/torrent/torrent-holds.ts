// The torrents this page has videos of open (decision OQ-13, revised in the
// UX round), apart from the browser APIs so it can be tested: library.ts
// gives it the Web Lock and what to do once a torrent's last video closed.
//
// - Holds of one torrent share one lock (shared mode: other tabs may hold
//   it too); a video opened with "Save partial video chunks" off marks the
//   torrent ephemeral for this page.
// - When the last hold goes, the lock is let go after a grace: the view of
//   another file of the torrent (the "Other videos" picker, back and
//   forward) may mount after the old one unmounted, and must not see the
//   pieces deleted in between. A hold taken during the grace keeps the lock.
// - A page leaving for good (pagehide, not into the back/forward cache)
//   lets go at once and sends the delete in the same task: it may not run
//   another one. Whatever it misses, the next start sweeps.
//
// Info-hashes are kept in memory only, never logged.

/** A torrent's lock as this page holds it. */
export interface HeldLock {
	/** Let go of it (resolves once it is released). */
	release(): Promise<void>;
}

export interface HoldDeps {
	/** Take the torrent's lock (shared); null when it can't be (no Web Locks): nothing is ephemeral then. */
	lock(infoHash: string): Promise<HeldLock | null>;
	/**
	 * The last video of a torrent opened as ephemeral in this page closed and
	 * its lock was let go: have the store files closed and the torrent
	 * discarded. `unloading`: the page is leaving, send everything at once.
	 */
	closed(infoHash: string, unloading: boolean): void | Promise<void>;
	/** How long the lock outlives the last hold (ms). */
	graceMs: number;
}

export interface TorrentHold {
	/**
	 * Resolves once the torrent's lock is held: whether this video's pieces
	 * are scratch space (asked, and the lock is held; otherwise they are
	 * kept). Start the recovery only then.
	 */
	readonly ready: Promise<{ ephemeral: boolean }>;
	/**
	 * The video closed (a second call does nothing). `unloading`: the page
	 * is leaving for good: no grace.
	 */
	release(opts?: { unloading?: boolean }): void;
}

interface Entry {
	/** Videos of the torrent open in this page. */
	count: number;
	/** One of them was opened with the option off. */
	ephemeral: boolean;
	lock: Promise<HeldLock | null>;
	/** The lock once granted (a page leaving lets go of it in the same task). */
	granted: HeldLock | null | undefined;
	/** The grace after the last video closed. */
	timer: ReturnType<typeof setTimeout> | undefined;
}

export class TorrentHolds {
	private readonly entries = new Map<string, Entry>();
	private readonly deps: HoldDeps;

	constructor(deps: HoldDeps) {
		this.deps = deps;
	}

	/** Torrents held (in their grace included). */
	get size(): number {
		return this.entries.size;
	}

	/** Hold a torrent while one of its videos is open. `ephemeral`: the option is off as it opens. */
	hold(infoHash: string, opts: { ephemeral: boolean }): TorrentHold {
		let entry = this.entries.get(infoHash);
		if (entry) {
			clearTimeout(entry.timer);
			entry.timer = undefined;
		} else {
			const created: Entry = { count: 0, ephemeral: false, lock: this.deps.lock(infoHash).catch(() => null), granted: undefined, timer: undefined };
			void created.lock.then((lock) => (created.granted = lock));
			this.entries.set(infoHash, created);
			entry = created;
		}
		const own = entry;
		own.count++;
		if (opts.ephemeral) own.ephemeral = true;
		let released = false;
		return {
			ready: own.lock.then((lock) => ({ ephemeral: opts.ephemeral && lock !== null })),
			release: ({ unloading = false } = {}) => {
				if (released) return;
				released = true;
				own.count--;
				if (own.count > 0 || this.entries.get(infoHash) !== own) return;
				clearTimeout(own.timer);
				own.timer = undefined;
				if (unloading) this.close(infoHash, own, true);
				else own.timer = setTimeout(() => this.close(infoHash, own, false), this.deps.graceMs);
			},
		};
	}

	/** The page leaves for good: torrents in their grace close now. */
	leave(): void {
		for (const [infoHash, entry] of [...this.entries]) {
			if (entry.count > 0 || entry.timer === undefined) continue;
			clearTimeout(entry.timer);
			entry.timer = undefined;
			this.close(infoHash, entry, true);
		}
	}

	private close(infoHash: string, entry: Entry, unloading: boolean): void {
		this.entries.delete(infoHash);
		if (unloading) {
			void entry.granted?.release();
			// Not granted yet: its recovery never started, nothing was written.
			if (entry.ephemeral && entry.granted) void this.deps.closed(infoHash, true);
			return;
		}
		void entry.lock
			.then(async (lock) => {
				await lock?.release();
				if (entry.ephemeral && lock) await this.deps.closed(infoHash, false);
			})
			.catch(() => {});
	}
}
