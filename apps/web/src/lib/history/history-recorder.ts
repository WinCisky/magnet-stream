import { readPreference } from "../settings/preferences";
import { historyStore, type HistoryInput, type HistoryStore } from "./history-db";

export interface HistoryRecorderDeps {
	incognito?: () => boolean;
	store?: () => Promise<Pick<HistoryStore, "record"> | null>;
}

export interface HistoryRecorder {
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

export const historyRecorder: HistoryRecorder = createHistoryRecorder();
