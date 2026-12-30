import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { libmediaDir } from "./libmedia-dir.mjs";

const manifestUrl = new URL("./codecs.json", import.meta.url);
const manifest = JSON.parse(await readFile(manifestUrl, "utf8"));
const update = process.argv.includes("--update");
const hashOwn = process.argv.includes("--own");
const installed = JSON.parse(
	await readFile(new URL("package.json", libmediaDir()), "utf8"),
).version;
if (installed !== manifest.version) {
	console.error(`codecs.json is for libmedia ${manifest.version}, but ${installed} is installed: update it (--update).`);
	process.exit(1);
}

const sources = [
	`https://cdn.jsdelivr.net/gh/zhaohappy/libmedia@${manifest.version}/dist`,
	`https://raw.githubusercontent.com/zhaohappy/libmedia/v${manifest.version}/dist`,
];
const outDir = new URL("../public/libmedia/", import.meta.url);
/** What libmedia doesn't publish: built by codecs/build.sh and kept in the repository. */
const ownDir = new URL("../codecs/", import.meta.url);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function existing(path) {
	try {
		return sha256(await readFile(new URL(path, outDir)));
	} catch {
		return null;
	}
}

async function download(path) {
	const failures = [];
	for (const base of sources) {
		for (let attempt = 1; attempt <= 3; attempt++) {
			try {
				const res = await fetch(`${base}/${path}`);
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				return new Uint8Array(await res.arrayBuffer());
			} catch (e) {
				if (attempt === 3) failures.push(`${new URL(base).host}: ${e.message}`);
				else await new Promise((r) => setTimeout(r, 1_000 * attempt));
			}
		}
	}
	throw new Error(`${path}: ${failures.join("; ")}`);
}

async function save(path, bytes) {
	const dest = fileURLToPath(new URL(path, outDir));
	await mkdir(dirname(dest), { recursive: true });
	await writeFile(dest, bytes);
}

if (hashOwn) {
	manifest.own = {};
	for (const dir of ["decode", "demux", "subtitle"]) {
		for (const name of (await readdir(new URL(`${dir}/`, ownDir))).sort()) {
			if (name.endsWith(".wasm")) manifest.own[`${dir}/${name}`] = sha256(await readFile(new URL(`${dir}/${name}`, ownDir)));
		}
	}
}
for (const [path, sum] of Object.entries(manifest.own)) {
	const bytes = await readFile(new URL(path, ownDir));
	if (sha256(bytes) !== sum) throw new Error(`codecs/${path}: checksum mismatch (after a new build: node scripts/fetch-codecs.mjs --own)`);
	if ((await existing(path)) !== sum) await save(path, bytes);
}

const paths = Object.keys(manifest.files);
let fetched = 0;
const queue = [...paths];
await Promise.all(
	Array.from({ length: 4 }, async () => {
		for (let path = queue.shift(); path; path = queue.shift()) {
			if (!update && (await existing(path)) === manifest.files[path]) continue;
			const bytes = await download(path);
			const sum = sha256(bytes);
			if (update) manifest.files[path] = sum;
			else if (sum !== manifest.files[path]) throw new Error(`${path}: checksum mismatch`);
			await save(path, bytes);
			fetched++;
		}
	}),
);
if (update || hashOwn) await writeFile(manifestUrl, JSON.stringify(manifest, null, "\t") + "\n");
console.log(`libmedia codecs: ${paths.length} files, ${fetched} fetched, ${Object.keys(manifest.own).length} of our own`);
