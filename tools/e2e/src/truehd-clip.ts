import { readFileSync } from "node:fs";

/**
 * VP9 and two TrueHD tracks, which only the site's own decoder plays (apps/web/codecs):
 * ffmpeg -f lavfi -i testsrc2=s=192x108:r=12:d=6 -f lavfi -i sine=440:r=48000:d=6,volume=0.3 -map 0 -map 1 -map 1
 *   -c:v libvpx-vp9 -b:v 40k -g 24 -c:a truehd -sample_fmt s16 -strict -2
 *   -metadata:s:a:0 title=First -metadata:s:a:1 title=Second -fflags +bitexact clip-truehd.mkv
 */
const FIXTURE = new URL("../fixtures/clip-truehd.mkv", import.meta.url);
const CODEC = "A_TRUEHD";

/** The clip with its first `unknown` sound tracks in a codec nothing here decodes. */
export function trueHdClip(unknown: 0 | 1 | 2): Uint8Array {
	const clip = readFileSync(FIXTURE);
	for (let i = 0; i < unknown; i++) {
		const at = clip.indexOf(CODEC);
		if (at < 0) throw new Error(`clip-truehd.mkv has fewer than ${unknown} ${CODEC} tracks`);
		clip.write("A_ATRAC9", at, "latin1");
	}
	return new Uint8Array(clip);
}
