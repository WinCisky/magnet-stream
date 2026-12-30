import { createHash } from "node:crypto";
import { bencode, concat, type BValue } from "./bencode.ts";

export const BLOCK = 16 * 1024;

export interface FileSpec {
	path: readonly string[];
	length: number;
}

export interface TorrentOptions {
	seed?: number;
	size?: number;
	pieceLength?: number;
	name?: string;
	files?: readonly FileSpec[];
	version?: 1 | 2 | "hybrid";
	content?: Uint8Array;
	urlList?: string | readonly string[];
}

export interface TorrentFileInfo {
	path: string;
	length: number;
	offset: number;
	pad: boolean;
	piecesRoot?: Uint8Array;
}

export interface MerkleTree {
	layers: Uint8Array[][];
	pieceLayer: number;
	pieces: number;
}

export interface FakeTorrent {
	seed: number;
	name: string;
	version: 1 | 2 | "hybrid";
	data: Uint8Array;
	totalLength: number;
	pieceLength: number;
	pieceCount: number;
	pieceSize(p: number): number;
	hashes: Uint8Array[];
	pieceHashes: Uint8Array;
	files: TorrentFileInfo[];
	trees: Map<string, MerkleTree>;
	pieceLayers: Map<string, Uint8Array>;
	info: Uint8Array;
	infoHash: Uint8Array;
	infoHashHex: string;
	infoHashV1?: Uint8Array;
	infoHashV2?: Uint8Array;
	magnet: string;
}

export const MiB = 1024 * 1024;

function noise(seed: number, size: number): Uint8Array {
	const data = new Uint8Array(size);
	let x = (seed >>> 0) ^ 0x9e3779b9 || 1;
	const words = Math.floor(size / 4);
	const view = new DataView(data.buffer);
	for (let i = 0; i < words; i++) {
		x ^= x << 13;
		x ^= x >>> 17;
		x ^= x << 5;
		view.setUint32(i * 4, x >>> 0);
	}
	for (let i = words * 4; i < size; i++) {
		x ^= x << 13;
		x ^= x >>> 17;
		x ^= x << 5;
		data[i] = x & 0xff;
	}
	return data;
}

const sha1 = (b: Uint8Array) => new Uint8Array(createHash("sha1").update(b).digest());
const sha256 = (b: Uint8Array) => new Uint8Array(createHash("sha256").update(b).digest());
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

export function zeroSubtree(leaves: number): Uint8Array {
	let h: Uint8Array = new Uint8Array(32);
	for (let n = leaves; n > 1; n /= 2) h = sha256(concat([h, h]));
	return h;
}

function nextPow2(n: number): number {
	let p = 1;
	while (p < n) p *= 2;
	return p;
}

export function merkleTree(file: Uint8Array, pieceLength: number): MerkleTree {
	const blocks = Math.max(1, Math.ceil(file.length / BLOCK));
	const leaves: Uint8Array[] = [];
	for (let b = 0; b < blocks; b++) leaves.push(sha256(file.subarray(b * BLOCK, (b + 1) * BLOCK)));
	const width = nextPow2(blocks);
	while (leaves.length < width) leaves.push(new Uint8Array(32));
	const layers: Uint8Array[][] = [leaves];
	while (layers[layers.length - 1].length > 1) {
		const below = layers[layers.length - 1];
		const up: Uint8Array[] = [];
		for (let i = 0; i < below.length; i += 2) up.push(sha256(concat([below[i], below[i + 1]])));
		layers.push(up);
	}
	const blocksPerPiece = pieceLength / BLOCK;
	return { layers, pieceLayer: Math.log2(blocksPerPiece), pieces: Math.ceil(file.length / pieceLength) };
}

export function makeTorrent(options: TorrentOptions = {}): FakeTorrent {
	const { seed = 1, pieceLength = 256 * 1024, version = 1 } = options;
	if (options.content && options.files && options.files.reduce((n, f) => n + f.length, 0) !== options.content.length) throw new RangeError("content must be as long as its files");
	const size = options.content?.length ?? options.size ?? 8 * MiB;
	if (!Number.isSafeInteger(pieceLength) || pieceLength <= 0) throw new RangeError("pieceLength must be a positive integer");
	if (!Number.isInteger(seed)) throw new RangeError("seed must be an integer");
	if (version !== 1 && (pieceLength < BLOCK || (pieceLength & (pieceLength - 1)) !== 0)) {
		throw new RangeError("v2 piece length must be a power of two >= 16 KiB");
	}
	const multi = options.files !== undefined;
	let specs: readonly FileSpec[] = options.files ?? [{ path: [], length: size }];
	if (version !== 1) specs = [...specs].sort((a, b) => comparePaths(a.path, b.path));
	for (const f of specs) if (!Number.isSafeInteger(f.length) || f.length < 0) throw new RangeError("file length must be >= 0");
	const realSize = specs.reduce((n, f) => n + f.length, 0);
	if (realSize <= 0) throw new RangeError("size must be a positive integer");
	const torrentName = options.name ?? (multi ? `fake-${seed}` : `fake-${seed}.bin`);
	const content = options.content ?? noise(seed, realSize);

	const aligned = version !== 1;
	const files: TorrentFileInfo[] = [];
	const contentAt: number[] = [];
	let offset = 0;
	let read = 0;
	specs.forEach((f, i) => {
		const path = multi ? f.path.join("/") : torrentName;
		files.push({ path, length: f.length, offset, pad: false });
		contentAt.push(read);
		read += f.length;
		offset += f.length;
		const last = specs.slice(i + 1).every((g) => g.length === 0);
		const gap = aligned && !last && f.length > 0 ? (pieceLength - (offset % pieceLength)) % pieceLength : 0;
		if (gap > 0) {
			if (version === "hybrid") files.push({ path: `.pad/${gap}`, length: gap, offset, pad: true });
			offset += gap;
		}
	});
	const totalLength = offset;
	const data = new Uint8Array(totalLength);
	files.forEach((f) => {
		if (f.pad) return;
		const i = files.filter((g) => !g.pad).indexOf(f);
		data.set(content.subarray(contentAt[i], contentAt[i] + f.length), f.offset);
	});
	const pieceCount = Math.ceil(totalLength / pieceLength);
	const realFiles = files.filter((f) => !f.pad);
	const pieceSize = (p: number): number => {
		const start = p * pieceLength;
		if (version !== 2) return Math.min(pieceLength, totalLength - start);
		const file = realFiles.find((f) => f.length > 0 && start >= f.offset && start < f.offset + f.length);
		return file ? Math.min(pieceLength, file.offset + file.length - start) : 0;
	};

	const hashes: Uint8Array[] = [];
	const pieceHashes = new Uint8Array(version === 2 ? 0 : pieceCount * 20);
	if (version !== 2) {
		for (let p = 0; p < pieceCount; p++) {
			const digest = sha1(data.subarray(p * pieceLength, p * pieceLength + pieceSize(p)));
			hashes.push(digest);
			pieceHashes.set(digest, p * 20);
		}
	}

	const trees = new Map<string, MerkleTree>();
	const pieceLayers = new Map<string, Uint8Array>();
	if (version !== 1) {
		for (const f of realFiles) {
			if (f.length === 0) continue;
			const tree = merkleTree(data.subarray(f.offset, f.offset + f.length), pieceLength);
			f.piecesRoot = tree.layers[tree.layers.length - 1][0];
			trees.set(hex(f.piecesRoot), tree);
			if (f.length > pieceLength) pieceLayers.set(hex(f.piecesRoot), concat(tree.layers[tree.pieceLayer].slice(0, tree.pieces)));
		}
	}

	const info: Record<string, BValue> = { name: torrentName, "piece length": pieceLength };
	if (version !== 2) {
		info.pieces = pieceHashes;
		if (multi) {
			info.files = files.map(
				(f): BValue =>
					f.pad ? { attr: "p", length: f.length, path: [".pad", String(f.length)] } : { length: f.length, path: f.path.split("/") },
			);
		} else info.length = realSize;
	}
	if (version !== 1) {
		info["meta version"] = 2;
		const tree: Record<string, BValue> = {};
		for (const f of realFiles) {
			const parts = multi ? f.path.split("/") : [torrentName];
			let node = tree;
			for (const part of parts.slice(0, -1)) node = (node[part] ??= {}) as Record<string, BValue>;
			node[parts[parts.length - 1]] = { "": f.length > 0 ? { length: f.length, "pieces root": f.piecesRoot! } : { length: 0 } };
		}
		info["file tree"] = tree;
	}
	if (options.urlList !== undefined) info["url-list"] = typeof options.urlList === "string" ? options.urlList : [...options.urlList];
	const infoBytes = bencode(info);
	const infoHashV1 = version !== 2 ? sha1(infoBytes) : undefined;
	const infoHashV2 = version !== 1 ? sha256(infoBytes) : undefined;
	const infoHash = infoHashV1 ?? infoHashV2!.slice(0, 20);
	const infoHashHex = hex(infoHash);
	let magnet: string;
	if (version === 1) magnet = magnetFor(infoHashHex, torrentName);
	else if (version === 2) magnet = `magnet:?xt=urn:btmh:1220${hex(infoHashV2!)}&dn=${encodeURIComponent(torrentName)}`;
	else magnet = `magnet:?xt=urn:btih:${infoHashHex}&xt=urn:btmh:1220${hex(infoHashV2!)}&dn=${encodeURIComponent(torrentName)}`;
	return {
		seed,
		name: torrentName,
		version,
		data,
		totalLength,
		pieceLength,
		pieceCount,
		pieceSize,
		hashes,
		pieceHashes,
		files,
		trees,
		pieceLayers,
		info: infoBytes,
		infoHash,
		infoHashHex,
		infoHashV1,
		infoHashV2,
		magnet,
	};
}

function comparePaths(a: readonly string[], b: readonly string[]): number {
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		const x = Buffer.from(a[i]);
		const y = Buffer.from(b[i]);
		const c = Buffer.compare(x, y);
		if (c !== 0) return c;
	}
	return a.length - b.length;
}

export function magnetFor(infoHashHex: string, name: string, peer?: string): string {
	let magnet = `magnet:?xt=urn:btih:${infoHashHex}&dn=${encodeURIComponent(name)}`;
	if (peer) magnet += `&x.pe=${encodeURIComponent(peer)}`;
	return magnet;
}

export function parseSize(text: string): number {
	const m = /^(\d+(?:\.\d+)?)\s*(B|KiB|MiB|GiB|KB|MB|GB)?$/i.exec(text.trim());
	if (!m) throw new RangeError(`bad size "${text}"`);
	const unit = (m[2] ?? "B").toLowerCase();
	const scale: Record<string, number> = { b: 1, kib: 1024, mib: MiB, gib: 1024 * MiB, kb: 1e3, mb: 1e6, gb: 1e9 };
	const n = Math.round(Number(m[1]) * scale[unit]);
	if (!Number.isSafeInteger(n) || n <= 0) throw new RangeError(`bad size "${text}"`);
	return n;
}

export interface TorrentFileOptions {
	announce?: string;
	announceList?: readonly (readonly string[])[];
	urlList?: string | readonly string[];
	comment?: string;
	pieceLayers?: boolean;
	extra?: Record<string, BValue>;
}

export function torrentFile(torrent: FakeTorrent, options: TorrentFileOptions = {}): Uint8Array {
	const outer: Record<string, BValue> = { ...(options.extra ?? {}) };
	if (options.announce !== undefined) outer.announce = options.announce;
	if (options.announceList !== undefined) outer["announce-list"] = options.announceList.map((tier) => [...tier]);
	if (options.urlList !== undefined) outer["url-list"] = typeof options.urlList === "string" ? options.urlList : [...options.urlList];
	if (options.comment !== undefined) outer.comment = options.comment;
	outer["created by"] = "fake-peer";
	outer["creation date"] = 1_700_000_000;
	const text = new TextEncoder();
	const raw = new Map<string, Uint8Array>();
	if (options.pieceLayers !== false && torrent.pieceLayers.size > 0) {
		const roots = [...torrent.pieceLayers.keys()].sort();
		const layer: Uint8Array[] = [text.encode("d")];
		for (const root of roots) {
			const hashes = torrent.pieceLayers.get(root)!;
			layer.push(text.encode("32:"), Buffer.from(root, "hex"), text.encode(`${hashes.length}:`), hashes);
		}
		layer.push(text.encode("e"));
		raw.set("piece layers", concat(layer));
	}
	raw.set("info", torrent.info);
	const parts: Uint8Array[] = [text.encode("d")];
	const keys = [...Object.keys(outer), ...raw.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
	for (const key of keys) {
		const name = Buffer.from(key);
		parts.push(text.encode(`${name.length}:`), name);
		parts.push(raw.get(key) ?? bencode(outer[key]));
	}
	parts.push(text.encode("e"));
	return concat(parts);
}
