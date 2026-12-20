export interface HeldLock {
	release(): Promise<void>;
}

export interface HoldDeps {
	lock(infoHash: string): Promise<HeldLock | null>;
	closed(infoHash: string, unloading: boolean): void | Promise<void>;
	graceMs: number;
}

export interface TorrentHold {
	readonly ready: Promise<{ ephemeral: boolean }>;
	release(opts?: { unloading?: boolean }): void;
}

interface Entry {
	count: number;
	ephemeral: boolean;
	lock: Promise<HeldLock | null>;
	granted: HeldLock | null | undefined;
	timer: ReturnType<typeof setTimeout> | undefined;
}

export class TorrentHolds {
	private readonly entries = new Map<string, Entry>();
	private readonly deps: HoldDeps;

	constructor(deps: HoldDeps) {
		this.deps = deps;
	}

	get size(): number {
		return this.entries.size;
	}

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
