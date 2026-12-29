import { vi } from "vitest";
import type { Metainfo } from "@magnet-stream/engine/metainfo";
import type { LookupResult } from "$lib/torrent/page-session";
import { Lookup, type LookupSession } from "./lookup";

/** One call to `lookup()` or `retry()`, answered by the test. */
export interface Ask {
	what: "lookup" | "retry";
	magnet?: string;
	torrent?: ArrayBuffer;
	lists(...paths: string[]): Promise<void>;
	fails(error: Error): Promise<void>;
}

export class FakeSession implements LookupSession {
	asks: Ask[] = [];
	closed = false;
	broken = false;
	onDiag: LookupSession["onDiag"];
	onLookupProgress: LookupSession["onLookupProgress"];

	get retryable(): boolean {
		return !this.closed && !this.broken;
	}

	lookup(magnet: string, opts: { torrent?: ArrayBuffer } = {}): Promise<LookupResult> {
		return this.ask({ what: "lookup", magnet, ...(opts.torrent ? { torrent: opts.torrent } : {}) });
	}

	retry(): Promise<LookupResult> {
		return this.ask({ what: "retry" });
	}

	/** Unlike a real one, it doesn't reject what is pending: an answer can always come too late. */
	close(): void {
		this.closed = true;
	}

	private ask(what: Pick<Ask, "what" | "magnet" | "torrent">): Promise<LookupResult> {
		return new Promise((resolve, reject) => {
			const settled = () => vi.advanceTimersByTimeAsync(0).then(() => undefined);
			this.asks.push({
				...what,
				lists: (...paths) => {
					const files = paths.map((path, i) => ({ path, size: 10, offset: i * 10 }));
					resolve({ metadata: { info_hash: "a".repeat(40), name: "A torrent", size: 10, files }, meta: {} as Metainfo, seeders: 3, source: "peer" });
					return settled();
				},
				fails: (error) => {
					reject(error);
					return settled();
				},
			});
		});
	}
}

/** A Lookup on fake sessions, and what it told the diagnostics and the page. For fake timers. */
export function startLookup() {
	const sessions: FakeSession[] = [];
	const noted: string[] = [];
	const recorder = (n: number) => ({
		listed: (source: string) => noted.push(`${n} listed ${source}`),
		failed: (reason: string) => noted.push(`${n} failed ${reason}`),
		retried: () => noted.push(`${n} retried`),
		update: () => {},
		end: () => noted.push(`${n} end`),
	});
	const states: string[] = [];
	const lookup = new Lookup<FakeSession>({
		open: () => {
			const session = new FakeSession();
			sessions.push(session);
			return session;
		},
		diagnostics: {
			session: () => recorder(sessions.length) as never,
			metadataApi: (_ms, error) => void noted.push(`api ${error ?? "ok"}`),
			count: (event) => void noted.push(event),
		},
		onChange: (s) => states.push(s.looking ? `looking ${s.progress?.found ?? "-"}` : s.failed ? "failed" : "idle"),
	});
	const ask = () => sessions.at(-1)!.asks.at(-1)!;
	const open = () => sessions.filter((s) => !s.closed).length;
	return { lookup, sessions, noted, states, ask, open };
}
