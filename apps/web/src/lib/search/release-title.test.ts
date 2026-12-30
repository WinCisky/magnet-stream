import { describe, expect, it } from "vitest";
import { readTitle } from "./release-title";

/** "1080 | HDR10 | WEB | HEVC | AAC 5.1 | ITA,ENG | multi", without what the title doesn't say. */
function read(title: string): string {
	const { resolution, hdr, source, codec, audio, languages, multi } = readTitle(title);
	return [resolution, hdr.join("+"), source, codec, audio, languages.map((l) => l.code).join(","), multi && "multi"].filter(Boolean).join(" | ");
}

describe("readTitle", () => {
	it.each([
		["Dune - Part Two (2024) AC3 5.1 ITA.ENG 2160p H265 HDR10 Dolby Vision sub ita.eng Group.mkv", "2160 | DV+HDR10 | HEVC | AC3 5.1 | ITA,ENG"],
		["Severance S02E03 Who Is Alive 1080p ATVP WEB-DL DDP5 1 H 264-NTb", "1080 | WEB | H.264 | E-AC3 5.1"],
		["Oppenheimer 2023 BluRay 1080p DTS-HD MA 5 1 AVC REMUX-FraMeSToR", "1080 | Remux | H.264 | DTS-HD 5.1"],
		["Dune Part Two 2024 1080p Bluray REMUX Multi Audio AVC TrueHD Atmos 7 1-VARR0A", "1080 | Remux | H.264 | Atmos 7.1 | multi"],
		["RRR (2022) 1080p Telugu HQ BluRay - HEVC - x265 - (DD+5.1 - 224Kbps & AAC) - 2GB - ESub.mkv", "1080 | BluRay | HEVC | E-AC3 5.1 | TEL"],
		["La Vita E Bella 1997 iTALiAN AC3 BRRip XviD-T4P3", "BluRay | XviD | AC3 | ITA"],
		["The Italian Job (2003) 2160p H265 10 bit Dolby Vision HDR10 Plus ita eng", "2160 | DV+HDR10+ | HEVC | ITA,ENG"],
		["The French Dispatch 2021 4K SDR WEBDL Ita Eng x265", "2160 | WEB | HEVC | ITA,ENG"],
		["The Italian Job 2003 1080p 10bit BluRay 6CH x265 HEVC", "1080 | BluRay | HEVC | 5.1"],
		["Film.2001.1920x804.x264", "1080 | H.264"],
		["Nosferatu (1922)", ""],
	])("%s", (title, expected) => expect(read(title)).toBe(expected));

	it.each([
		["The Italian Job 1969 720p", "720"],
		["The English Patient", ""],
		["Johnny English Strikes Again 2018 720p", "720"],
		["The French Dispatch 2021 720p", "720"],
		["Cam.2018.1080p.WEBRip.x264", "1080 | WEB | H.264"],
		["Blade Runner 2049 German Cut 2017 1080p", "1080"],
		["The Italian Job S01E02 1080p", "1080"],
		["The Office S01E05 The Italian Job 1080p WEB", "1080 | WEB"],
		["Web of Lies 2010 720p", "720"],
		["Dark Matter S01 2160p MP4 BEN THE MEN", "2160"],
		["Match of the day.1080i.ts", "1080"],
	])("doesn't take a name for a tag: %s", (title, expected) => expect(read(title)).toBe(expected));

	it.each([
		["The.Office.S01E05.iTALiAN.1080p.WEB", "1080 | WEB | ITA"],
		["Film 2018 720p HDCAM", "720 | CAM"],
		["Film 2018 CAM", "CAM"],
		["Film.2018.DVDScr", "Screener"],
		["[ITA] Film", "ITA"],
		["[ITA, POL] Film 1997", "ITA,POL"],
		["Film 2018 720p PT-BR", "720 | PTB"],
		["Film (2017) 1080p Dublado", "1080 | PTB"],
	])("takes a tag for a tag: %s", (title, expected) => expect(read(title)).toBe(expected));

	it.each([
		["Film 2020 1080p ITA ENG SUB ITA ENG FRE", "1080 | ITA,ENG"],
		["Film 2020 1080p ITA ENG SUBS", "1080 | ITA"],
		["Film 2020 1080p ENG AC3 Eng Subs", "1080 | AC3 | ENG"],
		["Film (2001) [ENG Subs] - 480p", "480"],
		["Film (1996) ITA 1080p sub NUita.eng", "1080 | ITA"],
		["Film.2024.FRENCH.FANSUB.1080p", "1080"],
		["Film 2024 1080p Multi Subs", "1080"],
		["Film 2024 1080p Dual Audio Multi Subs", "1080 | multi"],
		["Film.2024.MULTi.FRENCH.1080p", "1080 | FRA | multi"],
	])("tells the sound from the subtitles: %s", (title, expected) => expect(read(title)).toBe(expected));

	it("reads any text, quickly", () => {
		for (const title of ["", " ", "1080p", "2012", "ليلة الموتى الأحياء (1968) 1080p", "W".repeat(512), "1 ".repeat(256), "(((((((((((".repeat(40), "sub ".repeat(128), "\u202e<b>"]) {
			const start = performance.now();
			readTitle(title);
			expect(performance.now() - start).toBeLessThan(50);
		}
		expect(read("ليلة الموتى الأحياء (1968) 1080p")).toBe("1080");
	});
});
