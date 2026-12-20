export const MAX_MAGNET_LENGTH = 8 * 1024;
const MAX_TRACKERS = 50;
const MAX_PEER_HINTS = 50;
const MAX_MAGNET_WEB_SEEDS = 16;
const MAX_URL = 2048;
const MAX_TRACKER_URL = 1024;
const MAX_NAME = 1024;

export interface Magnet {
	infoHash: Uint8Array;
	infoHashHex: string;
	v1?: string;
	v2?: string;
	name?: string;
	trackers: string[];
	peers: string[];
	webSeeds: string[];
}

export class MagnetError extends Error {}

export function parseMagnet(input: string): Magnet {
	const text = input.trim();
	if (text.length === 0) throw new MagnetError("Empty magnet link");
	if (text.length > MAX_MAGNET_LENGTH) throw new MagnetError("Magnet link too long");
	if (!/^magnet:\?/i.test(text)) throw new MagnetError("Not a magnet link");
	let params: URLSearchParams;
	try {
		params = new URLSearchParams(text.slice(text.indexOf("?") + 1));
	} catch {
		throw new MagnetError("Malformed magnet link");
	}
	let v1: string | undefined;
	let v2: string | undefined;
	for (const xt of params.getAll("xt")) {
		const lower = xt.trim();
		if (/^urn:btih:/i.test(lower)) v1 ??= decodeBtih(lower.slice(9));
		else if (/^urn:btmh:/i.test(lower)) v2 ??= decodeBtmh(lower.slice(9));
	}
	if (!v1 && !v2) throw new MagnetError("The magnet link has no BitTorrent info-hash (urn:btih or urn:btmh)");
	const wire = v1 ?? v2!.slice(0, 40);
	const trackers = params
		.getAll("tr")
		.map((t) => t.trim())
		.filter(isTrackerUrl)
		.slice(0, MAX_TRACKERS);
	const peers = params
		.getAll("x.pe")
		.map((p) => p.trim())
		.filter((p) => p.length <= 64)
		.slice(0, MAX_PEER_HINTS);
	const webSeeds = params
		.getAll("ws")
		.map((w) => w.trim())
		.filter(isWebSeedUrl)
		.slice(0, MAX_MAGNET_WEB_SEEDS);
	const dn = params.get("dn");
	return {
		infoHash: hexToBytes(wire),
		infoHashHex: wire,
		...(v1 ? { v1 } : {}),
		...(v2 ? { v2 } : {}),
		...(dn ? { name: dn.slice(0, MAX_NAME) } : {}),
		trackers: [...new Set(trackers)],
		peers: [...new Set(peers)],
		webSeeds: [...new Set(webSeeds)],
	};
}

export function isTrackerUrl(url: string): boolean {
	return /^(udp|https?|wss?):\/\/[^\s]+$/i.test(url) && url.length <= MAX_TRACKER_URL;
}

export function isWebSeedUrl(url: string): boolean {
	return /^https?:\/\/[^\s]+$/i.test(url) && url.length <= MAX_URL;
}

export function magnetUri(m: Pick<Magnet, "infoHashHex" | "v1" | "v2" | "name" | "trackers" | "webSeeds">): string {
	let out = "magnet:?";
	const xt: string[] = [];
	if (m.v1) xt.push(`xt=urn:btih:${m.v1}`);
	if (m.v2) xt.push(`xt=urn:btmh:1220${m.v2}`);
	if (xt.length === 0) xt.push(`xt=urn:btih:${m.infoHashHex}`);
	out += xt.join("&");
	const add = (key: string, value: string) => {
		const part = `&${key}=${encodeURIComponent(value)}`;
		if (out.length + part.length <= MAX_MAGNET_LENGTH) out += part;
	};
	if (m.name) add("dn", wellFormed(m.name.slice(0, MAX_NAME)));
	for (const w of m.webSeeds) add("ws", w);
	for (const t of m.trackers) add("tr", t);
	return out;
}

export function decodeBtih(text: string): string | undefined {
	if (/^[0-9a-f]{40}$/i.test(text)) return text.toLowerCase();
	if (/^[a-z2-7]{32}$/i.test(text)) return bytesToHex(base32(text.toUpperCase()));
	return undefined;
}

export function decodeBtmh(text: string): string | undefined {
	const m = /^1220([0-9a-f]{64})$/i.exec(text);
	return m ? m[1].toLowerCase() : undefined;
}

function base32(text: string): Uint8Array {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
	const out: number[] = [];
	let bits = 0;
	let value = 0;
	for (const c of text) {
		value = (value << 5) | alphabet.indexOf(c);
		bits += 5;
		if (bits >= 8) {
			out.push((value >>> (bits - 8)) & 0xff);
			bits -= 8;
		}
	}
	return Uint8Array.from(out);
}

export function hexToBytes(hex: string): Uint8Array {
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return out;
}

export function bytesToHex(bytes: Uint8Array): string {
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function wellFormed(s: string): string {
	return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}
