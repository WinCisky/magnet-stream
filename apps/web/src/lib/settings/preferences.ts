export type Preference = "shareWithPeers" | "savePieces" | "incognito";

export const PREFERENCES: Readonly<Record<Preference, { key: string; default: boolean }>> = {
	shareWithPeers: { key: "mw-share-with-peers", default: false },
	savePieces: { key: "mw-save-pieces", default: false },
	incognito: { key: "mw-incognito", default: false },
};

type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;

export function parsePreference(name: Preference, raw: unknown): boolean {
	if (raw === "on") return true;
	if (raw === "off") return false;
	return PREFERENCES[name].default;
}

function storage(): Storage | undefined {
	try {
		return typeof localStorage === "undefined" ? undefined : localStorage;
	} catch {
		return undefined;
	}
}

const listeners: Record<Preference, Set<(on: boolean) => void>> = {
	shareWithPeers: new Set(),
	savePieces: new Set(),
	incognito: new Set(),
};

export function readPreference(name: Preference, store: Storage | undefined = storage()): boolean {
	try {
		return parsePreference(name, store?.getItem(PREFERENCES[name].key));
	} catch {
		return PREFERENCES[name].default;
	}
}

export function writePreference(name: Preference, on: boolean, store: Storage | undefined = storage()): void {
	try {
		store?.setItem(PREFERENCES[name].key, on ? "on" : "off");
	} catch {
	}
	for (const listener of [...listeners[name]]) {
		try {
			listener(on);
		} catch {
		}
	}
}

export function onPreferenceChange(name: Preference, listener: (on: boolean) => void): () => void {
	listeners[name].add(listener);
	return () => {
		listeners[name].delete(listener);
	};
}

export const readShare = (store: Storage | undefined = storage()): boolean => readPreference("shareWithPeers", store);
export const onShareChange = (listener: (on: boolean) => void): (() => void) =>
	onPreferenceChange("shareWithPeers", listener);
