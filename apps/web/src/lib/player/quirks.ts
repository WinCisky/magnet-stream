const AVI_FOURCCS = new Set(["xvid", "divx", "dx50", "fmp4"]);
export const AVI_HEADER_BYTES = 1024 * 1024;

export function fixAviFourcc(bytes: Uint8Array, offset: number, length = bytes.length): void {
	const end = Math.min(length, AVI_HEADER_BYTES - offset);
	for (let i = 0; i + 28 <= end; i++) {
		if (bytes[i] !== 0x73 || bytes[i + 1] !== 0x74 || bytes[i + 2] !== 0x72 || bytes[i + 3] !== 0x66) continue;
		if (bytes[i + 8] !== 40 || bytes[i + 9] !== 0 || bytes[i + 10] !== 0 || bytes[i + 11] !== 0) continue;
		const tag = String.fromCharCode(bytes[i + 24], bytes[i + 25], bytes[i + 26], bytes[i + 27]);
		if (!AVI_FOURCCS.has(tag)) continue;
		for (let k = i + 24; k < i + 28; k++) if (bytes[k] >= 0x61 && bytes[k] <= 0x7a) bytes[k] -= 0x20;
	}
}

export function webGpuFlickers(ua: string): boolean {
	return /Linux/.test(ua) && !/Android/.test(ua) && /Chrom(?:e|ium)\//.test(ua);
}

export function normalizeSubtitle(bytes: Uint8Array): Uint8Array {
	let text: string;
	if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder("utf-16le").decode(bytes);
	else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = new TextDecoder("utf-16be").decode(bytes);
	else {
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} catch {
			text = new TextDecoder("windows-1252").decode(bytes);
		}
	}
	text = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/\s*$/, "\n\n");
	return new TextEncoder().encode(text);
}
