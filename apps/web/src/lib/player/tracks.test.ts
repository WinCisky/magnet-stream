import { describe, expect, it } from "vitest";
import { MEDIA_AUDIO, MEDIA_SUBTITLE, audioTracks, initialSubtitle, languageName, shownAspect, startOf, subtitleTracks, undecodable, type StreamInfo } from "./tracks";

const stream = (over: Partial<StreamInfo>): StreamInfo => ({
	id: 0,
	type: MEDIA_AUDIO,
	codecId: 86019,
	height: 0,
	channels: 0,
	disposition: 0,
	language: null,
	title: null,
	...over,
});

describe("startOf", () => {
	const at = (codecType: number, startTime: bigint | undefined, den = 90_000) => ({ codecpar: { codecType }, startTime, timeBase: { num: 1, den } });

	it("is the first audio or video frame, in ms", () => {
		expect(startOf([at(0, 129_600n), at(1, 126_000n), at(3, 0n)])).toBe(1_400);
		expect(startOf([at(1, 48_000n, 48_000)])).toBe(1_000);
	});

	it("is 0 when no track says", () => {
		expect(startOf([])).toBe(0);
		expect(startOf([at(0, -1n), at(1, undefined)])).toBe(0);
		expect(startOf([{ codecpar: { codecType: 0 }, startTime: 5n }])).toBe(0);
	});
});

describe("languageName", () => {
	it("reads the codes files use, and skips undetermined", () => {
		expect(languageName("ita")).toBe("Italian");
		expect(languageName("ger")).toBe("German");
		expect(languageName("pt-BR")).toBe("Brazilian Portuguese");
		expect(languageName("und")).toBeNull();
		expect(languageName("qqq")).toBeNull();
		expect(languageName(null)).toBeNull();
	});
});

describe("audioTracks", () => {
	it("names tracks by language and title, with codec and channels", () => {
		const tracks = audioTracks([
			stream({ id: 1, language: "ita", channels: 6 }),
			stream({ id: 2, language: "eng", title: "Director's commentary", codecId: 86018, channels: 2 }),
			stream({ id: 3, language: "eng", title: "English", codecId: 86056, channels: 8 }),
			stream({ id: 4, codecId: 86020 }),
			stream({ id: 5, type: MEDIA_SUBTITLE, codecId: 94225 }),
		]);
		expect(tracks).toEqual([
			{ id: 1, label: "Italian", detail: "AC3 5.1", codec: "ac3", index: 0, language: "ita", supported: true },
			{ id: 2, label: "English · Director's commentary", detail: "AAC stereo", codec: "aac", index: 1, language: "eng", supported: true },
			{ id: 3, label: "English", detail: "EAC3 7.1", codec: "eac3", index: 2, language: "eng", supported: true },
			{ id: 4, label: "Track 4", detail: "DTS", codec: "dts", index: 3, language: null, supported: true },
		]);
	});
});

describe("tracks without a decoder", () => {
	const QDM2 = 86035;
	const DNXHD = 99;

	it("says so in the audio menu", () => {
		const [known, unknown] = audioTracks([stream({ codecId: QDM2, channels: 2 }), stream({ codecId: 0 })]);
		expect(known).toMatchObject({ detail: "QDM2 stereo, can't be played", supported: false });
		expect(unknown).toMatchObject({ detail: "can't be played", supported: false });
	});

	it("lists the playing video and audio that have none", () => {
		const h264 = stream({ type: 0, codecId: 27 });
		expect(undecodable(h264, stream({}))).toEqual([]);
		expect(undecodable(h264, null)).toEqual([]);
		expect(undecodable(h264, stream({ codecId: QDM2 }))).toEqual([{ kind: "audio", codec: "QDM2" }]);
		expect(undecodable(h264, stream({ codecId: 0 }))).toEqual([{ kind: "audio", codec: null }]);
		expect(undecodable(stream({ type: 0, codecId: DNXHD }), stream({}))).toEqual([{ kind: "video", codec: "DNxHD" }]);
	});
});

describe("shownAspect", () => {
	const video = (over: object) => ({ id: 0, codecpar: { codecType: 0, codecId: 27, width: 720, height: 576, ...over } });

	it("is the picture's as shown: DVD's pixels aren't square", () => {
		expect(shownAspect([video({ sampleAspectRatio: { num: 64, den: 45 } })], 0)).toBeCloseTo(16 / 9, 5);
		expect(shownAspect([{ id: 4, codecpar: { codecType: 1 } }, video({ sampleAspectRatio: { num: 0, den: 1 } })], 9)).toBe(1.25);
		expect(shownAspect([], 0)).toBe(16 / 9);
	});
});

describe("subtitleTracks", () => {
	const subs = subtitleTracks([
		stream({ id: 2, type: MEDIA_SUBTITLE, codecId: 94225, language: "eng" }),
		stream({ id: 3, type: MEDIA_SUBTITLE, codecId: 94230, language: "ita", title: "Forced", disposition: 0 }),
		stream({ id: 4, type: MEDIA_SUBTITLE, codecId: 94225, language: "eng", disposition: 128 }),
		stream({ id: 5, type: MEDIA_SUBTITLE, codecId: 94214, language: "fre" }),
		stream({ id: 6, type: MEDIA_SUBTITLE, codecId: 94211, disposition: 1 }),
	]);

	it("labels them, marks forced and SDH, and disables what can't be shown", () => {
		expect(subs.map((t) => [t.key, t.label, t.detail, t.supported])).toEqual([
			["s2", "English", "SRT", true],
			["s3", "Italian · Forced", "ASS", true],
			["s4", "English · SDH", "SRT", true],
			["s5", "French", "PGS", true],
			["s6", "Track 5", "can't be shown", false],
		]);
		expect(subs[1].forced).toBe(true);
	});

	it("start off, unless a shown track is flagged default, or titled forced", () => {
		expect(initialSubtitle(subs)).toBe("s3");
		expect(initialSubtitle(subs.filter((t) => t.key !== "s3"))).toBeNull();
		expect(initialSubtitle([{ ...subs[0], default: true }, subs[1]])).toBe("s2");
		expect(initialSubtitle([])).toBeNull();
	});
});
