import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImageSubtitles, dvdSetup, isImageSubtitle, openSubtitleDecoder, placement, screenOf } from "./image-subtitles";

const PGS = 94214;
const DVD = 94208;
const DVB = 94209;
const NONE = new Uint8Array();
const module = new WebAssembly.Module(readFileSync(new URL("../../../codecs/subtitle/subtitle.wasm", import.meta.url)));

const u16 = (...values: number[]) => values.flatMap((v) => [v >> 8, v & 255]);
const segment = (type: number, ...body: number[]) => [type, ...u16(body.length), ...body];

/** A Blu-ray display set: a box of 8×2 of one colour on 1920×1080, or nothing. */
function pgs(box: { x: number; y: number } | null, luma = 235): Uint8Array {
	const composition = (objects: number[]) => segment(0x16, ...u16(1920, 1080), 0x10, ...u16(1), 0x80, 0, 0, box ? 1 : 0, ...objects);
	const window = segment(0x17, 1, 0, ...u16(box?.x ?? 0, box?.y ?? 0, 8, 2));
	if (!box) return Uint8Array.from([...composition([]), ...window, ...segment(0x80)]);
	const pixels = [...u16(8, 2), ...[0, 0x88, 1, 0, 0], ...[0, 0x88, 1, 0, 0]];
	return Uint8Array.from([
		...composition([...u16(0), 0, 0, ...u16(box.x, box.y)]),
		...window,
		...segment(0x14, 0, 0, 1, luma, 128, 128, 255),
		...segment(0x15, ...u16(0), 0, 0xc0, 0, ...u16(pixels.length), ...pixels),
		...segment(0x80),
	]);
}

/** A DVD subtitle of 4×2 at (100, 50), in colour 1 of the palette, shown for 1024 × `ticks` / 90 ms. */
function dvd(ticks: number): Uint8Array {
	// Each line: a run of 4 of colour 1 (0x11), padded to a byte.
	const pixels = [0x11, 0x11];
	const first = 4 + pixels.length;
	const second = first + 4 + 3 + 3 + 7 + 5 + 1 + 1;
	const show = [...u16(0), ...u16(second), 0x03, 0x00, 0x10, 0x04, 0x00, 0xf0, 0x05, ...[0x06, 0x40, 0x67], ...[0x03, 0x20, 0x33], 0x06, ...u16(4, 5), 0x01, 0xff];
	const hide = [...u16(ticks), ...u16(second), 0x02, 0xff];
	return Uint8Array.from([...u16(first + show.length + hide.length), ...u16(first), ...pixels, ...show, ...hide]);
}

const palette = (second: string) => new TextEncoder().encode(`size: 720x480\npalette: 000000, ${second}, ${Array(14).fill("808080").join(", ")}\n`);

describe("openSubtitleDecoder", () => {
	it("decodes a Blu-ray subtitle, and the one that clears the screen", () => {
		const decoder = openSubtitleDecoder(module, PGS, NONE);
		const shown = decoder.decode(pgs({ x: 640, y: 900 }), 1000, 0)!;
		expect(shown).toMatchObject({ start: 1000, end: null, width: 1920, height: 1080 });
		expect(shown.pictures).toHaveLength(1);
		expect(shown.pictures[0]).toMatchObject({ x: 640, y: 900, width: 8, height: 2 });
		expect(shown.pictures[0].rgba).toHaveLength(8 * 2 * 4);
		const [r, g, b, a] = shown.pictures[0].rgba;
		expect([r, g, b].every((v) => v >= 250) && a === 255).toBe(true);
		expect(decoder.decode(pgs(null), 3000, 0)).toMatchObject({ start: 3000, pictures: [] });
		decoder.close();
	});

	it("puts a Blu-ray subtitle together from a TS's packets", () => {
		const decoder = openSubtitleDecoder(module, PGS, NONE);
		const whole = pgs({ x: 10, y: 20 });
		const cut = 3 + 19;
		expect(decoder.decode(whole.subarray(0, cut), 500, 0)).toBeNull();
		expect(decoder.decode(whole.subarray(cut), 400, 0)).toMatchObject({ start: 500, pictures: [{ x: 10, y: 20 }] });
		decoder.close();
	});

	it("decodes a DVD subtitle with the colours of its .idx, or of its MP4", () => {
		const text = openSubtitleDecoder(module, DVD, palette("ff8000"));
		const shown = text.decode(dvd(90), 2000, 0)!;
		expect(shown).toMatchObject({ start: 2000, width: 720, height: 480, pictures: [{ x: 100, y: 50, width: 4, height: 2 }] });
		expect(shown.end! - 2000).toBeCloseTo(1024, -1);
		expect([...shown.pictures[0].rgba.subarray(0, 4)]).toEqual([255, 128, 0, 255]);
		text.close();

		const mp4 = new Uint8Array(64);
		mp4.set([0, 235, 128, 128], 4);
		const colours = openSubtitleDecoder(module, DVD, mp4);
		expect([...colours.decode(dvd(90), 0, 0)!.pictures[0].rgba.subarray(0, 4)]).toEqual([235, 235, 235, 255]);
		colours.close();
	});

	it("takes damaged and foreign data", () => {
		for (const codec of [PGS, DVD, DVB]) {
			const decoder = openSubtitleDecoder(module, codec, NONE);
			const whole = codec === DVD ? dvd(90) : pgs({ x: 640, y: 900 });
			for (let i = 0; i < whole.length; i++) {
				const bad = whole.slice(0, i % 3 === 0 ? i : whole.length);
				if (i < bad.length) bad[i] ^= 0xff;
				expect(() => decoder.decode(bad, i, 0)).not.toThrow();
			}
			expect(decoder.decode(NONE, 0, 0)).toBeNull();
			decoder.flush();
			decoder.close();
		}
		expect(() => openSubtitleDecoder(module, 94225, NONE)).toThrow("can't be decoded");
	});
});

describe("dvdSetup", () => {
	it("leaves the text of an .idx as it is, and writes an MP4's 16 colours as one", () => {
		expect(dvdSetup(palette("ffffff"))).toEqual(palette("ffffff"));
		const mp4 = new Uint8Array(64);
		for (let i = 0; i < 64; i += 4) mp4.set([0, 16, 128, 128], i);
		mp4.set([0, 81, 240, 90], 0);
		const text = new TextDecoder().decode(dvdSetup(mp4));
		expect(text).toMatch(/^palette: (?:[0-9a-f]{6}, ){15}[0-9a-f]{6}\n$/);
		expect(text.slice(9, 15)).toBe("ee0e0e");
	});
});

describe("screenOf", () => {
	it("is 4:3 or 16:9 for DVD and DVB, whose pixels aren't square, and as large as said for the others", () => {
		expect(screenOf({ width: 1920, height: 1080 }, 2.4)).toEqual({ width: 1920, height: 1080, aspect: 16 / 9 });
		expect(screenOf({ width: 720, height: 480 }, 2.35).aspect).toBe(16 / 9);
		expect(screenOf({ width: 720, height: 576 }, 1.33).aspect).toBe(4 / 3);
		expect(screenOf({ width: 0, height: 0 }, 1.78)).toEqual({ width: 720, height: 576, aspect: 16 / 9 });
	});
});

describe("placement", () => {
	/** What the browser makes of it on a player of this size. */
	function on(width: number, height: number, picture: Parameters<typeof placement>[0], video: number) {
		const css = placement(picture, screenOf({ width: 1920, height: 1080 }, video), video);
		return Object.values(css).map((value) => {
			const tokens = value.replace(/([\d.]+)cqw/g, (_, n) => String((n * width) / 100)).replace(/([\d.]+)cqh/g, (_, n) => String((n * height) / 100)).match(/[a-z]+\(|[\d.]+|[-+*/(),]/g)!;
			let at = 0;
			const product = (): number => {
				let v = atom();
				while (tokens[at] === "*" || tokens[at] === "/") v = tokens[at++] === "*" ? v * atom() : v / atom();
				return v;
			};
			const sum = (): number => {
				let v = product();
				while (tokens[at] === "+" || tokens[at] === "-") v = tokens[at++] === "+" ? v + product() : v - product();
				return v;
			};
			const atom = (): number => {
				const token = tokens[at++];
				if (token === "-") return -atom();
				if (!token.endsWith("(")) return Number(token);
				const args = [sum()];
				while (tokens[at] === ",") {
					at++;
					args.push(sum());
				}
				at++;
				if (token === "clamp(") return Math.max(args[0], Math.min(args[1], args[2]));
				return token === "min(" ? Math.min(...args) : token === "max(" ? Math.max(...args) : args[0];
			};
			return Math.round(sum());
		});
	}
	const low = { x: 640, y: 900, width: 640, height: 90 };

	it("follows the video on a player of any shape", () => {
		expect(on(960, 540, low, 16 / 9)).toEqual([320, 450, 320, 45]);
		expect(on(960, 800, low, 16 / 9)).toEqual([320, 130 + 450, 320, 45]);
		expect(on(1200, 540, low, 16 / 9)).toEqual([120 + 320, 450, 320, 45]);
	});

	it("is centred on a cropped film, in the black bar when there is one, and inside the player when there isn't", () => {
		expect(on(960, 540, low, 2.4)).toEqual([320, 450, 320, 45]);
		expect(on(960, 400, low, 2.4)).toEqual([320, 400 - 45, 320, 45]);
		expect(on(720, 540, low, 4 / 3)).toEqual([360 - 160, 450, 320, 45]);
	});
});

describe("ImageSubtitles", () => {
	interface Box {
		style: Record<string, string>;
		dataset: Record<string, string>;
		children: Box[];
		append(...boxes: Box[]): void;
		replaceChildren(...boxes: Box[]): void;
		remove(): void;
		getContext(): { putImageData(): void };
	}
	const element = (): Box => {
		const box: Box = {
			style: {},
			dataset: {},
			children: [],
			append: (...boxes) => void box.children.push(...boxes),
			replaceChildren: (...boxes) => void (box.children = boxes),
			remove: () => {},
			getContext: () => ({ putImageData() {} }),
		};
		return box;
	};
	let now = 0;

	beforeEach(() => {
		now = 1000;
		vi.stubGlobal("document", { createElement: element });
		vi.stubGlobal("ImageData", class {});
		vi.spyOn(performance, "now").mockImplementation(() => now);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	function track(over: Partial<ConstructorParameters<typeof ImageSubtitles>[0]> = {}) {
		const container = element();
		const load = vi.fn(async () => module);
		const onError = vi.fn();
		const subtitles = new ImageSubtitles({ container: container as unknown as HTMLElement, codecId: PGS, extradata: NONE, videoAspect: () => 16 / 9, wanted: () => true, load, onError, ...over });
		return { subtitles, load, onError, shown: () => container.children[0].children.length };
	}
	const loaded = () => new Promise((r) => setTimeout(r, 0));

	it("shows each subtitle when it's due, and clears it", async () => {
		const { subtitles, shown } = track();
		subtitles.push(pgs({ x: 0, y: 0 }), 1000, 0);
		subtitles.push(pgs(null), 3000, 0);
		subtitles.draw(0);
		await loaded();
		const at = (ms: number) => (subtitles.draw(ms), shown());
		expect([900, 1000, 2950, 3000, 9000].map(at)).toEqual([0, 1, 1, 0, 0]);
		expect(subtitles.pending).toBe(0);
	});

	it("fetches the decoder once, and only when subtitles are on; off, it keeps up with the film", async () => {
		let on = false;
		const { subtitles, load, shown } = track({ wanted: () => on });
		subtitles.push(pgs({ x: 0, y: 0 }), 1000, 0);
		subtitles.push(pgs({ x: 0, y: 0 }), 5000, 0);
		subtitles.draw(2000);
		expect([load.mock.calls.length, subtitles.pending]).toEqual([0, 1]);
		on = true;
		subtitles.draw(2050, true);
		expect(load).not.toHaveBeenCalled();
		subtitles.draw(2100);
		subtitles.draw(2150);
		await loaded();
		expect(load).toHaveBeenCalledTimes(1);
		subtitles.draw(5000, true);
		expect(shown()).toBe(0);
		subtitles.draw(5050);
		expect(shown()).toBe(1);
	});

	it("after a seek, shows nothing old while the packets of before come", async () => {
		const { subtitles, shown } = track();
		subtitles.draw(0);
		await loaded();
		subtitles.push(pgs({ x: 0, y: 0 }), 50, 0);
		subtitles.push(pgs({ x: 0, y: 0 }), 90_000, 0);
		subtitles.draw(100);
		expect(shown()).toBe(1);
		subtitles.reset();
		expect([shown(), subtitles.pending]).toEqual([0, 0]);
		now += 5000;
		subtitles.push(pgs({ x: 0, y: 0 }), 58_000, 0);
		subtitles.draw(60_000);
		expect(shown()).toBe(0);
		subtitles.push(pgs({ x: 0, y: 0 }), 59_000, 0);
		subtitles.push(pgs(null), 62_000, 0);
		subtitles.draw(60_050);
		expect(shown()).toBe(1);

		subtitles.reset();
		subtitles.push(pgs({ x: 0, y: 0 }), 70_000, 0);
		subtitles.draw(70_000);
		expect(shown()).toBe(0);
		now += 600;
		subtitles.draw(70_600);
		expect(shown()).toBe(1);
	});

	it("gives a subtitle in several packets the time of the first", async () => {
		const { subtitles, shown } = track({ codecId: DVD, extradata: palette("ffffff") });
		subtitles.draw(0);
		await loaded();
		const whole = dvd(900);
		subtitles.push(whole.subarray(0, 10), 2000, 0);
		subtitles.push(whole.subarray(10), -1, 0);
		subtitles.push(dvd(900), 90_000, 0);
		subtitles.draw(1950);
		expect(shown()).toBe(0);
		subtitles.draw(2000);
		expect(shown()).toBe(1);
	});

	it("says when the decoder can't be had, unless the track is gone", async () => {
		const fails = { load: () => Promise.reject(new Error("offline")) };
		const one = track(fails);
		one.subtitles.draw(0);
		await loaded();
		expect(one.onError).toHaveBeenCalledTimes(1);
		const two = track(fails);
		two.subtitles.draw(0);
		two.subtitles.close();
		await loaded();
		expect(two.onError).not.toHaveBeenCalled();
	});
});

it("isImageSubtitle", () => {
	expect([PGS, DVD, DVB, 94225, 94211].map(isImageSubtitle)).toEqual([true, true, true, false, false]);
});
