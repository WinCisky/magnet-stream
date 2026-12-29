// Search plugins spike (SP0-01), throw-away: is a torrent of the Internet Archive usable from our page?
// Contacts archive.org only (its search, trackers and file servers), never the peers of a swarm.
// Run: node tools/spike/search/archive.ts [--query "night of the living dead"]
import { reverse } from "node:dns/promises";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { decodeBencode, getBytes, getInt, type BencodeDict } from "@magnet-stream/engine/bencode";
import { parseMagnet } from "@magnet-stream/engine/magnet";
import { parseTorrentFile, torrentMagnet } from "@magnet-stream/engine/torrent-file";
import { makeCertificate, startSite } from "./servers.ts";

const { values: options } = parseArgs({ options: { query: { type: "string", default: "night of the living dead" } } });
const AGENT = "search-plugin-spec-check/1.0";
const OUR_PORT = 50_123; // announced by us, so our own entry is not counted as a peer
const dir = mkdtempSync(join(tmpdir(), "search-archive-"));

interface Result {
	title: string;
	magnet: string;
	size?: number;
}

/** The complete example of docs/search-plugins.md § 9, run as it is printed there. */
async function exampleResults(query: string): Promise<{ results: Result[]; next?: string }> {
	const spec = readFileSync(new URL("../../../docs/search-plugins.md", import.meta.url), "utf8");
	const code = /```js\n([\s\S]*?)```/.exec(spec)?.[1];
	if (!code) throw new Error("no js example in docs/search-plugins.md");
	const file = join(dir, "worker.mjs");
	writeFileSync(file, code);
	const worker = (await import(file)) as { default: { fetch(request: Request): Promise<Response> } };
	const response = await worker.default.fetch(new Request(`https://plugin.example/search?q=${encodeURIComponent(query)}`));
	if (response.status !== 200) throw new Error(`the example answered ${response.status}`);
	return (await response.json()) as { results: Result[]; next?: string };
}

/** By reverse DNS, or in the ranges its file servers answered from. */
async function isArchive(ip: string): Promise<boolean> {
	const [a, b, c] = ip.split(".").map(Number) as [number, number, number];
	if ((a === 207 && b === 241 && c >= 224 && c <= 239) || (a === 208 && b === 70 && c >= 24 && c <= 31) || (a === 204 && b === 62 && c >= 246 && c <= 249)) return true;
	return (await reverse(ip).catch(() => [])).some((name) => name.endsWith(".archive.org"));
}

/** One announce, then "stopped" so the tracker forgets us. */
async function swarm(tracker: string, hash: string): Promise<string> {
	const id = hash.replace(/../g, "%$&");
	const url = `${tracker}?info_hash=${id}&peer_id=-XX0001-000000000000&port=${OUR_PORT}&uploaded=0&downloaded=0&left=1&compact=1&numwant=50`;
	const answer = decodeBencode(new Uint8Array(await (await fetch(url, { headers: { "user-agent": AGENT }, signal: AbortSignal.timeout(15_000) })).arrayBuffer())) as BencodeDict;
	await fetch(`${url}&event=stopped`, { headers: { "user-agent": AGENT }, signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
	const bytes = getBytes(answer, "peers") ?? new Uint8Array();
	let archive = 0;
	let others = 0;
	for (let i = 0; i + 6 <= bytes.length; i += 6) {
		if (((bytes[i + 4]! << 8) | bytes[i + 5]!) === OUR_PORT) continue;
		if (await isArchive(bytes.subarray(i, i + 4).join("."))) archive++;
		else others++;
	}
	return `seeders ${getInt(answer, "complete")}, peers besides us ${archive + others}, of which on the Archive's network ${archive}`;
}

const tls = makeCertificate(dir, ["site.example"]);
const site = await startSite(tls);
const browser = await chromium.launch({ channel: "chromium", args: ["--host-resolver-rules=MAP *.example 127.0.0.1"] });
try {
	const { results, next } = await exampleResults(options.query);
	console.log(`example of § 9: ${results.length} results, next ${next}`);
	for (const r of results.slice(0, 10)) {
		const m = parseMagnet(r.magnet);
		console.log(`  ${m.infoHashHex.slice(0, 8)} ${await swarm(m.trackers[0]!, m.infoHashHex).catch((e: Error) => `tracker: ${e.message}`)}`);
		await sleep(500);
	}

	const id = "NightOfTheLivingDeadTrailer";
	const torrentUrl = `https://archive.org/download/${id}/${id}_archive.torrent`;
	const bytes = new Uint8Array(await (await fetch(torrentUrl, { headers: { "user-agent": AGENT } })).arrayBuffer());
	const torrent = await parseTorrentFile(bytes);
	const full = torrentMagnet(torrent);
	console.log(`\n.torrent of ${id}: ${bytes.length} bytes, ${torrent.meta.files.length} files, web seeds ${torrent.webSeeds.join(" ")}`);

	const context = await browser.newContext({ ignoreHTTPSErrors: true, userAgent: AGENT });
	const page = await context.newPage();
	await page.goto(`https://site.example:${site.port}/`);
	const seeds = torrent.webSeeds.filter((u) => u.startsWith("https:")).map((u) => `${u}${id}/NightLivingDeadTrailer_512kb.mp4`);
	for (const [what, url, range] of [["search API", `https://archive.org/advancedsearch.php?q=identifier%3A${id}&fl%5B%5D=btih&rows=1&output=json`, false], [".torrent", torrentUrl, false], ...seeds.map((u) => ["web seed, 1 KiB range", u, true] as const)] as const) {
		const seen = await page.evaluate(async ({ url, range }) => {
			try {
				const r = await fetch(url, { credentials: "omit", ...(range ? { headers: { range: "bytes=0-1023" } } : {}), signal: AbortSignal.timeout(20_000) });
				return `${r.status}, ${(await r.arrayBuffer()).byteLength} bytes, from ${new URL(r.url).host}`;
			} catch (e) {
				return String(e);
			}
		}, { url, range });
		console.log(`  read by the page: ${what.padEnd(24)} ${seen}`);
	}
	console.log(`  magnet built from the .torrent: ${full.length} characters, ${parseMagnet(full).webSeeds.length} web seeds`);
} finally {
	await browser.close();
	await site.close();
	rmSync(dir, { recursive: true, force: true });
}
