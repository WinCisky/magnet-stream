import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * VP9 with a Blu-ray subtitle track (pictures: one white box from 1 s to 14 s) and a text one (a line every 2 s: "line 0", "line 2"…).
 * ffmpeg writes no Blu-ray subtitles, so this file makes them: node src/pgs-clip.ts box.sup lines.srt, then
 * ffmpeg -f lavfi -i testsrc2=s=320x180:r=10:d=24 -i box.sup -i lines.srt -map 0 -map 1 -map 2 -c:v libvpx-vp9 -b:v 40k -g 20 -c:s copy
 *   -disposition:s:0 default -metadata:s:s:0 language=ita -metadata:s:s:1 language=eng -t 24 -fflags +bitexact clip-pgs.mkv
 */
export const PGS_CLIP = new Uint8Array(readFileSync(new URL("../fixtures/clip-pgs.mkv", import.meta.url)));

/** On a screen of 1920×1080. */
export const PGS_BOX = { x: 640, y: 900, width: 640, height: 90 };
const LINES_S = 24;

const u8 = (...bytes: number[]) => Buffer.from(bytes);
const u16 = (...values: number[]) => Buffer.concat(values.map((v) => u8(v >> 8, v & 255)));

function segment(ms: number, type: number, body: Buffer): Buffer {
	const head = Buffer.alloc(13);
	head.write("PG", 0, "latin1");
	head.writeUInt32BE(ms * 90, 2);
	head[10] = type;
	head.writeUInt16BE(body.length, 11);
	return Buffer.concat([head, body]);
}

function screen(ms: number, shown: boolean): Buffer {
	const { x, y, width, height } = PGS_BOX;
	const composition = Buffer.concat([u16(1920, 1080), u8(0x10), u16(ms), u8(0x80, 0, 0, shown ? 1 : 0), shown ? Buffer.concat([u16(0), u8(0, 0), u16(x, y)]) : u8()]);
	const window = Buffer.concat([u8(1, 0), u16(x, y, width, height)]);
	if (!shown) return Buffer.concat([segment(ms, 0x16, composition), segment(ms, 0x17, window), segment(ms, 0x80, u8())]);
	const line = u8(0, 0xc0 | (width >> 8), width & 255, 1, 0, 0);
	const pixels = Buffer.concat([u16(width, height), ...Array.from({ length: height }, () => line)]);
	return Buffer.concat([
		segment(ms, 0x16, composition),
		segment(ms, 0x17, window),
		segment(ms, 0x14, u8(0, 0, 1, 235, 128, 128, 255)),
		segment(ms, 0x15, Buffer.concat([u16(0), u8(0, 0xc0, 0), u16(pixels.length), pixels])),
		segment(ms, 0x80, u8()),
	]);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const [sup, srt] = process.argv.slice(2);
	writeFileSync(sup, Buffer.concat([screen(1000, true), screen(14_000, false)]));
	const time = (s: number) => `00:00:${String(s).padStart(2, "0")}`;
	const lines = Array.from({ length: LINES_S / 2 }, (_, i) => `${i + 1}\n${time(2 * i)},000 --> ${time(2 * i + 1)},900\nline ${2 * i}\n`);
	writeFileSync(srt, lines.join("\n"));
}
