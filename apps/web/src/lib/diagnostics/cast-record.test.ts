// Cast counters in the diagnostics (U4-05): counts and error codes only,
// checked when read back from IndexedDB, added up over the visits.

import { describe, expect, it } from "vitest";
import { castTotals, newCastRecord, parseCastRecord, type VisitRecord } from "./records";

describe("cast records", () => {
	it("keeps only counts and the machine's error codes", () => {
		expect(parseCastRecord(null)).toBeNull();
		expect(parseCastRecord("x")).toBeNull();
		expect(
			parseCastRecord({ started: 3, failures: { receiver_lost: 2, "Living Room TV": 4, connect_timeout: -1 }, fallbacks: 2.5, endedElsewhere: 1, stopped: "1", rejoins: 1, rejoined: 1, device: "TV" }),
		).toEqual({ started: 3, failures: { receiver_lost: 2 }, fallbacks: 0, endedElsewhere: 1, stopped: 0, cancelled: 0, rejoins: 1, rejoined: 1 });
	});

	it("adds up the visits that cast", () => {
		const visit = (cast: unknown) => ({ cast }) as unknown as VisitRecord;
		expect(castTotals([visit(undefined)])).toBeNull();
		const a = { ...newCastRecord(), started: 2, fallbacks: 1, failures: { load_failed: 1 } };
		const b = { ...newCastRecord(), started: 1, stopped: 1, rejoins: 1, rejoined: 1, endedElsewhere: 1, failures: { load_failed: 1, unsupported: 1 } };
		expect(castTotals([visit(a), visit(undefined), visit(b)])).toEqual({
			started: 3,
			failures: { load_failed: 2, unsupported: 1 },
			fallbacks: 1,
			endedElsewhere: 1,
			stopped: 1,
			cancelled: 0,
			rejoins: 1,
			rejoined: 1,
		});
	});
});
