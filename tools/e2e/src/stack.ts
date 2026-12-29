import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTorrent, startFakePeer, torrentFile, type FakePeer } from "@magnet-stream/fake-peer";
import { closedPort, freePort, startFakePlugin, startFakeTracker, startPeersStub, startVpsGateway, startWranglerDev } from "@magnet-stream/harness";
import { spreadSamples } from "./mp4-spread.ts";
import { ROOT, buildSite, serveSite } from "./site.ts";

const nat = process.argv.includes("--nat");
const stops: (() => Promise<void>)[] = [];

if (process.argv.includes("--search")) {
	await searchStack();
} else if (!nat) {
	const torrent = makeTorrent({ seed: 1, name: "clip.mkv", size: 8 * 1024 * 1024, pieceLength: 256 * 1024 });
	const peer = await startFakePeer({ torrent });
	const stub = await startPeersStub([peer.addr]);
	const dev = await startWranglerDev({ vars: { ALLOW_PRIVATE_PEERS: "1" } });
	stops.push(() => peer.close(), () => stub.close(), () => dev.stop());
	console.log(JSON.stringify({ magnet: peer.magnet, peers: stub.url, gateway: dev.url, peer: peer.addr }, null, 2));
} else {
	const origin = "http://localhost:4321";
	const tracker = await startFakeTracker();
	const content = spreadSamples(new Uint8Array(readFileSync(new URL("../fixtures/clip-vp9.mp4", import.meta.url))), 16 * 1024);
	const torrent = makeTorrent({ content, name: "clip.mp4", pieceLength: 256 * 1024 });
	const seed = await startFakePeer({ torrent, listen: false, tracker: tracker.url, announceIntervalMs: 1_000, blockGapMs: 60 });
	const stub = await startPeersStub([{ info: torrent.info }]);
	const dev = await startWranglerDev({ vars: { ALLOW_PRIVATE_PEERS: "1", ALLOWED_ORIGINS: origin } });
	const inbound = await freePort();
	const vps = await startVpsGateway({
		vars: { ALLOW_PRIVATE_PEERS: "1", ALLOWED_ORIGINS: origin, TUNNEL_INBOUND_ADDR: `127.0.0.1:${inbound}`, TUNNEL_ANNOUNCE_DHT: "0", DEFAULT_TRACKERS: "" },
	});
	stops.push(() => seed.close(), () => stub.close(), () => tracker.close(), () => dev.stop(), () => vps.stop());
	const magnet = `magnet:?xt=urn:btih:${torrent.infoHashHex}&dn=clip.mp4&tr=${encodeURIComponent(tracker.url)}`;
	console.log(JSON.stringify({ scenario: "only NATed peers", magnet, peers: stub.url, gateway: dev.url, vpsGateway: vps.url, tracker: tracker.url }, null, 2));
	console.log(
		`\nPUBLIC_SEEDERS_URL=${stub.url} PUBLIC_WORKER_URL=${dev.url} PUBLIC_VPS_GATEWAY_URL=${vps.url} ` +
			"PUBLIC_ESCALATION_AFTER_SECONDS=10 npm run dev -w apps/web",
	);
}
console.log("stack up; Ctrl-C to stop");
const stop = async () => {
	for (const s of stops) await s().catch(() => {});
	process.exit(0);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());

/** The built site with three fake search plugins to add, and films that play. Fixed ports, so that a phone can be given them over USB. */
async function searchStack(): Promise<void> {
	const [site, gateway, stub, archive, slow, broken] = [4321, 4322, 4323, 4324, 4325, 4326];
	const clip = spreadSamples(new Uint8Array(readFileSync(new URL("../fixtures/clip-vp9.mp4", import.meta.url))), 16 * 1024);
	const films = ["Night of the Living Dead (1968).mp4", "The General (1926).mp4", "Big Buck Bunny (2008).mp4"].map((name) => makeTorrent({ content: clip, name, pieceLength: 256 * 1024 }));
	const several = makeTorrent({ seed: 7, name: "Two files of noise", pieceLength: 256 * 1024, files: [1, 2].map((n) => ({ path: [`noise ${n}.mkv`], length: 1024 * 1024 })) });
	const peers = new Map<string, FakePeer>();
	for (const torrent of [...films, several]) peers.set(torrent.infoHashHex, await startFakePeer({ torrent }));
	const dead = `127.0.0.1:${await closedPort()}`;
	const peersStub = await startPeersStub(({ ih }) => [peers.get(ih)?.addr ?? dead], { port: stub });

	const magnet = (t: { infoHashHex: string }) => `magnet:?xt=urn:btih:${t.infoHashHex}`;
	const nobody = (n: number) => `magnet:?xt=urn:btih:${n.toString(16).padStart(40, "0")}`;
	const plugins = [
		await startFakePlugin({
			port: archive,
			manifest: { name: "Fake Archive", description: "Three films that play, for any words but 'nothing'." },
			pages: (q) =>
				q === "nothing"
					? [[]]
					: [
							[
								{ title: "Night of the Living Dead (1968) 1080p", magnet: magnet(films[0]), size: clip.length, seeders: 120, leechers: 4, published: "2008-05-30" },
								{ title: "The General (1926), by a .torrent file", ref: "/general", size: clip.length, seeders: 60 },
								{ title: "Two files of noise: a file list, nothing to play", magnet: magnet(several), seeders: 50 },
								{ title: "Nobody.Has.This.One.And.Its.Title.Is.Long.2160p.With.Every.Subtitle.And.The.Making.Of", magnet: nobody(1), seeders: 40 },
								...Array.from({ length: 45 }, (_, i) => ({ title: `Film ${i + 1} that nobody has`, magnet: nobody(100 + i), seeders: 30 })),
								{ title: "Big Buck Bunny (2008), at the end of the list", ref: "/bunny", size: clip.length, seeders: 1 },
							],
							[{ title: "From the second page", magnet: nobody(2), seeders: 70 }],
						],
			resolve: { "/general": torrentFile(films[1]), "/bunny": magnet(films[2]) },
		}),
		await startFakePlugin({
			port: slow,
			manifest: { name: "Slow Index", description: "Answers after 6 seconds." },
			pages: (q) => (q === "nothing" ? [[]] : [[{ title: "night of the living dead", magnet: magnet(films[0]), seeders: 150, leechers: 9 }, { title: "Late, with the most seeders", magnet: nobody(3), seeders: 999 }]]),
			faults: { search: { delayMs: 6_000 } },
		}),
		await startFakePlugin({ port: broken, manifest: { name: "Broken Index", description: "Always answers with an error." }, faults: { search: { status: 503 } } }),
	];

	const page = `http://localhost:${site}`;
	const dev = await startWranglerDev({ port: gateway, vars: { ALLOW_PRIVATE_PEERS: "1", ALLOWED_ORIGINS: page } });
	mkdirSync(join(ROOT, "tools/e2e/results"), { recursive: true });
	const dir = mkdtempSync(join(ROOT, "tools/e2e/results", "stack-"));
	stops.push(async () => rmSync(dir, { recursive: true, force: true }), () => dev.stop(), () => peersStub.close(), ...[...peers.values(), ...plugins].map((p) => () => p.close()));
	buildSite(peersStub.url, { env: { PUBLIC_DEFAULT_GATEWAY: "cloudflare", PUBLIC_WORKER_URL: dev.url } }, dir);
	await serveSite(dir, site);
	console.log(`\nOpen ${page}, then "Search plugins", and add these addresses one at a time:`);
	for (const p of plugins) console.log(`  ${p.manifestUrl}`);
	console.log(`\nA magnet to paste: ${films[0].magnet}`);
	console.log(`\nAn Android phone on USB (adb), before opening the same address in its Chrome:\n  for p in ${[site, gateway, stub, archive, slow, broken].join(" ")}; do adb reverse tcp:$p tcp:$p; done\n`);
}
