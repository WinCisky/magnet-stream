// The user's preferences (UX round, U1-01): three on/off switches kept in
// localStorage as "on" / "off", all off by default.
//
// - `shareWithPeers` (OQ-04): the engine uploads verified pieces to peers
//   that upload to it. The key is the one of the former "Share with peers"
//   toggle, so a value it stored is honoured.
// - `savePieces` (OQ-13): keep the pieces of an opened video in OPFS after
//   it is closed. Off: OPFS is scratch space, emptied when the video closes.
// - `incognito` (UX-01): don't add what is opened to History.
//
// What is read back is untrusted: only the two exact strings count; anything
// else (missing, garbled, storage unavailable or throwing) is the default.

export type Preference = "shareWithPeers" | "savePieces" | "incognito";

export const PREFERENCES: Readonly<Record<Preference, { key: string; default: boolean }>> = {
	shareWithPeers: { key: "mw-share-with-peers", default: false },
	savePieces: { key: "mw-save-pieces", default: false },
	incognito: { key: "mw-incognito", default: false },
};

type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;

/** A stored value, validated: "on" / "off", else the preference's default. */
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

/** Keep the preference and tell its listeners (they run even if storage refuses). */
export function writePreference(name: Preference, on: boolean, store: Storage | undefined = storage()): void {
	try {
		store?.setItem(PREFERENCES[name].key, on ? "on" : "off");
	} catch {
		// Storage refused: the change holds for this page only.
	}
	for (const listener of [...listeners[name]]) {
		try {
			listener(on);
		} catch {
			// One listener failing doesn't stop the others.
		}
	}
}

/** Called on every change of `name`; returns the unsubscribe. */
export function onPreferenceChange(name: Preference, listener: (on: boolean) => void): () => void {
	listeners[name].add(listener);
	return () => {
		listeners[name].delete(listener);
	};
}

// "Share with peers", under the names its callers already use.
export const SHARE_KEY = PREFERENCES.shareWithPeers.key;
export const SHARE_DEFAULT = PREFERENCES.shareWithPeers.default;
export const parseShare = (raw: unknown): boolean => parsePreference("shareWithPeers", raw);
export const readShare = (store: Storage | undefined = storage()): boolean => readPreference("shareWithPeers", store);
export const writeShare = (on: boolean, store: Storage | undefined = storage()): void =>
	writePreference("shareWithPeers", on, store);
export const onShareChange = (listener: (on: boolean) => void): (() => void) =>
	onPreferenceChange("shareWithPeers", listener);
