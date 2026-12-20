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
		}
	}
	return input;
}
