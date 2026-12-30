// Shortens a decoder's one data segment by the zeros it ends with: tables FFmpeg computes on first use, megabytes of
// them in some. libmedia's loader clears what a segment doesn't fill. (Its own tool for this, cheap/build/wasm-opt.cjs,
// exits without a word: it reads its options by names they don't have.)
import { readFileSync, writeFileSync } from "node:fs";

const DATA = 11;
const END = 0x0b;

function trim(wasm) {
	let at = 8;
	const readSize = () => {
		let value = 0;
		for (let scale = 1; ; scale *= 128) {
			const byte = wasm[at++];
			value += (byte & 127) * scale;
			if (byte < 128) return value;
		}
	};
	const size = (value) => {
		const bytes = [];
		for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) | 128);
		return Buffer.from([...bytes, value]);
	};
	const parts = [wasm.subarray(0, at)];
	while (at < wasm.length) {
		const start = at;
		const id = wasm[at++];
		const length = readSize();
		const body = at;
		if (id === DATA) {
			if (readSize() !== 1 || wasm[at++] !== 0) throw new Error("not one data segment");
			at = wasm.indexOf(END, at) + 1;
			const head = wasm.subarray(body, at);
			let filled = readSize();
			while (filled > 1 && wasm[at + filled - 1] === 0) filled--;
			const kept = Buffer.concat([head, size(filled), wasm.subarray(at, at + filled)]);
			parts.push(Buffer.from([DATA]), size(kept.length), kept);
		} else parts.push(wasm.subarray(start, body + length));
		at = body + length;
	}
	return Buffer.concat(parts);
}

const [from, to] = process.argv.slice(2);
writeFileSync(to, trim(readFileSync(from)));
