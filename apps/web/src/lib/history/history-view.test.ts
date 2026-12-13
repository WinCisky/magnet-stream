// The History tab's row helpers (U2-04): time since opened, the name shown,
// and the magnet re-validated before a row is opened.

import { describe, expect, it } from "vitest";
import { entryName, openedAgo, reopenTarget } from "./history-view";

const A = "a".repeat(40);
const B = "b".repeat(40);

describe("openedAgo", () => {
	const now = Date.UTC(2026, 0, 31, 12);
	it("counts minutes, hours and days, then gives the date", () => {
		expect(openedAgo(now, now)).toBe("just now");
		expect(openedAgo(now - 59_999, now)).toBe("just now");
		expect(openedAgo(now - 60_000, now)).toBe("1 min ago");
		expect(openedAgo(now - 59 * 60_000, now)).toBe("59 min ago");
		expect(openedAgo(now - 2 * 3_600_000 - 1, now)).toBe("2 h ago");
		expect(openedAgo(now - 3 * 86_400_000, now)).toBe("3 d ago");
		expect(openedAgo(now - 40 * 86_400_000, now)).toMatch(/^on /);
	});
	it("reads a time in the future (clock stepped back) as just now", () => {
		expect(openedAgo(now + 3_600_000, now)).toBe("just now");
		expect(openedAgo(Number.NaN, now)).toBe("just now");
	});
});

describe("entryName", () => {
	it("is the name, or the start of the info-hash", () => {
		expect(entryName({ name: "Show", infoHash: A })).toBe("Show");
		expect(entryName({ name: "  ", infoHash: A })).toBe(`${"a".repeat(12)}…`);
	});
});

describe("reopenTarget", () => {
	it("gives the magnet and the last file", () => {
		expect(reopenTarget({ magnet: `magnet:?xt=urn:btih:${A}&dn=x`, infoHash: A, lastFile: 3 })).toEqual({
			magnet: `magnet:?xt=urn:btih:${A}&dn=x`,
			file: 3,
		});
		expect(reopenTarget({ magnet: `magnet:?xt=urn:btih:${A}`, infoHash: A, lastFile: null })?.file).toBeNull();
	});
	it("refuses a magnet that doesn't parse, isn't a magnet, or names another torrent", () => {
		expect(reopenTarget({ magnet: "https://example.com/", infoHash: A, lastFile: null })).toBeNull();
		expect(reopenTarget({ magnet: "magnet:?dn=nothing", infoHash: A, lastFile: null })).toBeNull();
		expect(reopenTarget({ magnet: `magnet:?xt=urn:btih:${B}`, infoHash: A, lastFile: null })).toBeNull();
	});
	it("drops a file index that isn't one", () => {
		expect(reopenTarget({ magnet: `magnet:?xt=urn:btih:${A}`, infoHash: A, lastFile: -1 })?.file).toBeNull();
	});
});
