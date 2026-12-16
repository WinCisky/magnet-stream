import { describe, expect, it } from "vitest";
import { MAX_FILE_INDEX, randomToken, streamNames } from "./stream-names";
import { parseStreamPath, streamPath } from "../../stream/http";

describe("stream names (a URL never used before for each load)", () => {
	it("draws a 40-hex token per page, a valid stream path", () => {
		const token = randomToken();
		expect(token).toMatch(/^[0-9a-f]{40}$/);
		expect(randomToken()).not.toBe(token);
		const next = streamNames();
		const { token: t, n } = next();
		expect(parseStreamPath(streamPath(t, n))).toEqual({ infoHash: t, file: n });
	});

	it("counts loads, and two pages never share a token", () => {
		const a = streamNames();
		const b = streamNames();
		const first = a();
		expect(a()).toEqual({ token: first.token, n: 2 });
		expect(a()).toEqual({ token: first.token, n: 3 });
		expect(b().token).not.toBe(first.token);
	});

	it("draws a new token at the path's limit: no (token, n) ever repeats, even with a poor random source", () => {
		// A source that repeats itself: 1, 2, 1 (again), 3, 3 (again), 4.
		const values = [1, 2, 1, 3, 3, 4];
		let calls = 0;
		const random = (bytes: Uint8Array<ArrayBuffer>) => bytes.fill(values[calls++] ?? 9);
		const LIMIT = 50;
		const next = streamNames(random, LIMIT);
		const seen = new Set<string>();
		for (let i = 0; i < 3 * LIMIT + 5; i++) {
			const { token, n } = next();
			expect(n).toBeGreaterThanOrEqual(1);
			expect(n).toBeLessThanOrEqual(LIMIT);
			const key = `${token}/${n}`;
			if (seen.has(key)) throw new Error(`reused ${key}`);
			seen.add(key);
		}
		expect(new Set([...seen].map((k) => k.split("/")[0])).size).toBe(4);
		expect(MAX_FILE_INDEX).toBe(999_999); // the worker's 6-digit file index
	});
});
