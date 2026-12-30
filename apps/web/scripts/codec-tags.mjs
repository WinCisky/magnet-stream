/** Injected into libmedia's demuxers by vite-libmedia.mjs: must be self-contained. */

/** The codec of a FourCC, whatever its case: encoders write `XVID`, `xvid` and `DivX` for the same thing. */
export function codecOfFourcc(table, tag) {
	const swapCase = (first, last) => {
		let out = 0;
		for (let shift = 0; shift < 32; shift += 8) {
			const char = (tag >>> shift) & 255;
			out |= (char >= first && char <= last ? char ^ 32 : char) << shift;
		}
		return out;
	};
	return table[tag] || table[swapCase(97, 122)] || table[swapCase(65, 90)] || 0;
}
