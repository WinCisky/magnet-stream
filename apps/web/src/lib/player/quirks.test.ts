import { describe, expect, it } from "vitest";
import { normalizeSubtitle, shiftSubtitle, webGpuFlickers } from "./quirks";

describe("webGpuFlickers", () => {
	const chrome = (os: string) => `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36`;
	it("is true for Chromium-based browsers on desktop Linux", () => {
		expect(webGpuFlickers(chrome("X11; Linux x86_64"))).toBe(true);
		expect(webGpuFlickers(`${chrome("X11; Linux x86_64")} Edg/155.0.0.0`)).toBe(true);
	});
	it("is false elsewhere", () => {
		expect(webGpuFlickers(chrome("Windows NT 10.0; Win64; x64"))).toBe(false);
		expect(webGpuFlickers(chrome("Macintosh; Intel Mac OS X 10_15_7"))).toBe(false);
		expect(webGpuFlickers(chrome("Linux; Android 10; K"))).toBe(false);
		expect(webGpuFlickers(chrome("X11; CrOS x86_64 14541.0.0"))).toBe(false);
		expect(webGpuFlickers("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0")).toBe(false);
	});
});

describe("normalizeSubtitle", () => {
	const text = (b: Uint8Array) => new TextDecoder().decode(b);

	it("ends with a blank line and plain line ends", () => {
		const srt = new TextEncoder().encode("﻿1\r\n00:00:01,000 --> 00:00:02,000\r\nCiao");
		expect(text(normalizeSubtitle(srt))).toBe("1\n00:00:01,000 --> 00:00:02,000\nCiao\n\n");
	});

	it("reads Windows-1252 and UTF-16 files", () => {
		const latin1 = Uint8Array.from([0x50, 0x65, 0x72, 0x63, 0x68, 0xe9, 0x20, 0x70, 0x69, 0xf9]);
		expect(text(normalizeSubtitle(latin1))).toBe("Perché più\n\n");
		const utf16 = Uint8Array.from([0xff, 0xfe, 0x43, 0x00, 0xe0, 0x00]);
		expect(text(normalizeSubtitle(utf16))).toBe("Cà\n\n");
		expect(text(normalizeSubtitle(new TextEncoder().encode("già\n")))).toBe("già\n\n");
	});
});

describe("shiftSubtitle", () => {
	const shift = (text: string, ms: number) => new TextDecoder().decode(shiftSubtitle(new TextEncoder().encode(text), ms));

	it("moves SRT, WebVTT and ASS cues, keeping each format's way of writing times", () => {
		expect(shift("1\n00:59:59,900 --> 01:00:01,000\nCiao\n", 1_400)).toBe("1\n01:00:01,300 --> 01:00:02,400\nCiao\n");
		expect(shift("WEBVTT\n\n00:01.000 --> 00:02.500 align:left\nHi\n", 7_200_000)).toBe("WEBVTT\n\n02:00:01.000 --> 02:00:02.500 align:left\nHi\n");
		expect(shift("Dialogue: 0,0:00:01.50,0:00:02.00,Default,,0,0,0,,at 10:20:30.40", 1_000)).toBe(
			"Dialogue: 0,0:00:02.50,0:00:03.00,Default,,0,0,0,,at 10:20:30.40",
		);
	});

	it("leaves the text, and files that start at 0, alone", () => {
		expect(shift("1\n00:00:01,000 --> 00:00:02,000\nAt 00:00:05,000 sharp\n", 1_000)).toContain("At 00:00:05,000 sharp");
		const bytes = Uint8Array.of(1, 2, 3);
		expect(shiftSubtitle(bytes, 0)).toBe(bytes);
	});
});
