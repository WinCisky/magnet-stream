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

const CUE_LINE = /^(?:.*-->|Dialogue:).*$/gm;
const CUE_TIME = /(?:(\d+):)?(\d{2}):(\d{2})([.,])(\d{2,3})/g;

/** Moves the start and end of every SRT, WebVTT or ASS cue later by `ms`. */
export function shiftSubtitle(bytes: Uint8Array, ms: number): Uint8Array {
	if (ms <= 0) return bytes;
	const text = new TextDecoder().decode(bytes).replace(CUE_LINE, (line) => {
		let times = 0;
		return line.replace(CUE_TIME, (time, h: string | undefined, m: string, s: string, dot: string, fraction: string) => {
			if (++times > 2) return time;
			const at = ((Number(h ?? 0) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(fraction.padEnd(3, "0")) + ms;
			const two = (n: number) => String(Math.floor(n)).padStart(2, "0");
			const hours = String(Math.floor(at / 3_600_000)).padStart(h?.length ?? 2, "0");
			const rest = String(Math.floor(at % 1000)).padStart(3, "0").slice(0, fraction.length);
			return `${hours}:${two((at / 60_000) % 60)}:${two((at / 1000) % 60)}${dot}${rest}`;
		});
	});
	return new TextEncoder().encode(text);
}
