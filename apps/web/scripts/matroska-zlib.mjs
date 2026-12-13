// zlib decompression of Matroska blocks (ContentCompAlgo 0), which
// libmedia (1.3.1) lacks: it supports header stripping only and stops the
// demuxer on anything else ("not support compression stream, algo: 0",
// then "demux error, code: -2" or "analyze stream failed, ret: -2").
// mkvmerge compresses subtitle tracks (text, ASS, VobSub) with zlib by
// default, so many MKV releases have such a track.
//
// Injected into libmedia's Matroska demuxer as source (see
// vite-libmedia.mjs): it must stay self-contained, with no imports or
// outside references.

/**
 * The block's frame, inflated. zlib (the format the Matroska spec names),
 * else raw deflate; at most 16 MiB out (a hostile file can't exhaust the
 * worker's memory). Data that won't inflate is returned as is: that track
 * shows garbage at worst, and playback goes on.
 * @param {Uint8Array} bytes
 * @returns {Promise<Uint8Array>}
 */
export async function inflateBlock(bytes) {
	const MAX_BYTES = 16 * 1024 * 1024;
	const input = bytes.slice();
	for (const format of ["deflate", "deflate-raw"]) {
		try {
			const reader = new Blob([input]).stream().pipeThrough(new DecompressionStream(format)).getReader();
			const parts = [];
			let total = 0;
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				total += value.length;
				if (total > MAX_BYTES) {
					await reader.cancel();
					return input;
				}
				parts.push(value);
			}
			const out = new Uint8Array(total);
			let at = 0;
			for (const part of parts) {
				out.set(part, at);
				at += part.length;
			}
			return out;
		} catch {
			// Not this format: try the next.
		}
	}
	return input;
}
