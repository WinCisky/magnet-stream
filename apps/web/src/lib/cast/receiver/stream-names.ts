export const MAX_FILE_INDEX = 999_999;

export type RandomBytes = (bytes: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>;

const browserRandom: RandomBytes = (bytes) => crypto.getRandomValues(bytes);

export function randomToken(random: RandomBytes = browserRandom): string {
	const bytes = random(new Uint8Array(20));
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface StreamName {
	token: string;
	n: number;
}

export function streamNames(random: RandomBytes = browserRandom, limit = MAX_FILE_INDEX): () => StreamName {
	const used = new Set<string>();
	let token = randomToken(random);
	let n = 0;
	return () => {
		n++;
		if (n > limit) {
			n = 1;
			used.add(token);
			do token = randomToken(random);
			while (used.has(token));
		}
		return { token, n };
	};
}
