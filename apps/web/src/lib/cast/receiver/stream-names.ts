// Where the receiver serves each load (through the site's streaming
// service worker, `/stream/<40 hex>/<n>`): a URL never used before in this
// page. Chromium's media cache keys on the URL and keeps a URL's bytes and
// size for minutes, `no-store` or not; a reused URL plays the previous
// file's bytes (docs/decisions/cast.md › U4-04 findings, item 1).
//
// The first segment is a random token per receiver page (the worker's path
// wants 40 hex characters; it is not an info-hash: the receiver never knows
// one), the second a counter. When the counter reaches the path's limit
// (6 digits), a new token is drawn, so no (token, n) pair ever repeats.

/** The streaming worker's file index: at most 6 digits (stream/http.ts). */
export const MAX_FILE_INDEX = 999_999;

export type RandomBytes = (bytes: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>;

const browserRandom: RandomBytes = (bytes) => crypto.getRandomValues(bytes);

/** 40 hex characters from 20 random bytes. */
export function randomToken(random: RandomBytes = browserRandom): string {
	const bytes = random(new Uint8Array(20));
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface StreamName {
	token: string;
	n: number;
}

/** The next never-used (token, n) for this page (`limit`: the largest n, for tests). */
export function streamNames(random: RandomBytes = browserRandom, limit = MAX_FILE_INDEX): () => StreamName {
	const used = new Set<string>();
	let token = randomToken(random);
	let n = 0;
	return () => {
		n++;
		if (n > limit) {
			n = 1;
			used.add(token);
			// A fresh token; never one this page has used (a weak random source can't loop us back).
			do token = randomToken(random);
			while (used.has(token));
		}
		return { token, n };
	};
}
