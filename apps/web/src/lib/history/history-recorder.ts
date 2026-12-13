// Where the page adds to the history (UX-01): after a successful lookup and
// when a file is picked, unless Incognito is on. Incognito is read at every
// call, so a switch takes effect at once, and when it is on nothing is
// written or updated, and the database isn't even opened. A failure (no
// IndexedDB, a full disk, a bad entry) is swallowed: the history is never
// worth breaking a lookup for, and nothing about the entry (name, magnet,
// info-hash) is logged.

import { readPreference } from "../settings/preferences";
import { historyStore, type HistoryInput, type HistoryStore } from "./history-db";

export interface HistoryRecorderDeps {
	/** Whether Incognito is on (default: the saved preference). */
	incognito?: () => boolean;
	/** The store to write to (default: the page's history database). */
	store?: () => Promise<Pick<HistoryStore, "record"> | null>;
}

export interface HistoryRecorder {
	/** Record an opened torrent. Resolves true if it was written; never rejects. */
	record(input: HistoryInput): Promise<boolean>;
}

export function createHistoryRecorder(deps: HistoryRecorderDeps = {}): HistoryRecorder {
	const incognito = deps.incognito ?? (() => readPreference("incognito"));
	const store = deps.store ?? historyStore;
	return {
		async record(input) {
			try {
				if (incognito()) return false;
				const history = await store();
				if (!history) return false;
				await history.record(input);
				return true;
			} catch {
				return false;
			}
		},
	};
}

/** The page's recorder. */
export const historyRecorder: HistoryRecorder = createHistoryRecorder();
