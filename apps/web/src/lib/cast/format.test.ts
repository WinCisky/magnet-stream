import { describe, expect, it } from "vitest";
import { CAST_FORMATS, castFileName } from "./protocol";
import { canCast, castFormatOf } from "./format";

describe("canCast (every file is tried: the TV decides)", () => {
	it("names the container by the extension", () => {
		expect(canCast({ ext: "mp4" })).toEqual({ cast: true, format: "mp4" });
		expect(canCast({ ext: "M4V" })).toEqual({ cast: true, format: "mp4" });
		expect(canCast({ ext: "webm" })).toEqual({ cast: true, format: "webm" });
		expect(canCast({ ext: "mkv" })).toEqual({ cast: true, format: "mkv" });
		expect(canCast({ ext: "mov" })).toEqual({ cast: true, format: "mov" });
		expect(canCast({ ext: "avi" })).toEqual({ cast: true, format: "avi" });
		expect(canCast({ ext: "m2ts" })).toEqual({ cast: true, format: "ts" });
		expect(canCast({ ext: "mts" })).toEqual({ cast: true, format: "ts" });
		expect(canCast({ ext: "mpeg" })).toEqual({ cast: true, format: "mpg" });
		expect(canCast({ ext: "vob" })).toEqual({ cast: true, format: "mpg" });
		expect(canCast({ ext: "divx" })).toEqual({ cast: true, format: "avi" });
		expect(["asf", "ogm", "rmvb", "mxf"].map((ext) => canCast({ ext }))).toEqual(["wmv", "ogv", "other", "other"].map((format) => ({ cast: true, format })));
	});

	it("tries a file whatever it holds, with a generic type for an unknown extension", () => {
		for (const ext of ["", "xyz", "mp3", "iso", "toString", "__proto__", "MKV "]) {
			expect(canCast({ ext }), ext).toEqual({ cast: true, format: "other" });
		}
	});

	it("refuses only a file that has no bytes or a size that isn't one", () => {
		for (const size of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) expect(canCast({ ext: "mp4", size }), String(size)).toEqual({ cast: false, reason: "empty file" });
		expect(canCast({ ext: "mp4", size: 1 })).toEqual({ cast: true, format: "mp4" });
		expect(canCast({ ext: "mkv", size: Number.MAX_SAFE_INTEGER })).toEqual({ cast: true, format: "mkv" });
	});

	it("maps extensions to containers", () => {
		expect(castFormatOf("MKV")).toBe("mkv");
		expect(castFormatOf("mov")).toBe("mov");
		expect(castFormatOf("docx")).toBeNull();
	});

	it("every format it gives the protocol takes, with a name for the receiver", () => {
		for (const ext of ["mp4", "m4v", "webm", "mkv", "mov", "avi", "ts", "m2ts", "ogv", "mpg", "mpeg", "wmv", "flv", "zzz"]) {
			const v = canCast({ ext });
			expect(v.cast && (CAST_FORMATS as readonly string[]).includes(v.format), ext).toBe(true);
		}
		expect(castFileName("mkv")).toBe("video.mkv");
		expect(castFileName("other")).toBe("video");
	});
});
