import { readFileSync } from "node:fs";
import { makeTorrent, startFakePeer, type FakePeer, type FakeTorrent, type PeerBehaviour } from "@magnet-stream/fake-peer";
import { closedPort, startFakePlugin, startPeersStub, type FakePlugin, type FakePluginOptions, type PeersStub, type StubLine } from "@magnet-stream/harness";
import { mp4ToMkv } from "../mkv-from-mp4.ts";
import { spreadSamples } from "../mp4-spread.ts";
import { storedPlugins } from "../stored-plugins.ts";
import { trueHdClip } from "../truehd-clip.ts";

const FIXTURE = new URL("../../fixtures/clip-vp9.mp4", import.meta.url);

/** 60 characters, the longest a plugin's name can be, with nowhere to wrap but anywhere. */
export const LONG_PLUGIN = "TheExtraordinarilyLongNameOfAPluginForFreelyLicensedFilms24k";
const LONG_HOST = "a-very-long-subdomain-of-a-search-plugin.freely-licensed-films.example.org";
const LONG_DESCRIPTION = "Public-domain and freely shared films, shorts, newsreels and documentaries from a number of archives, each with the licence it was published under and the year it was restored.";

function record(name: string, host: string, fields: Record<string, unknown> = {}) {
	const address = `https://${host}/manifest.json`;
	return { schema: "magnet-stream.search-plugin/1", address, id: "org.example.layout", name, version: "1.0.0", search: `https://${host}/search`, on: true, ...fields };
}

/** Plugins as the store keeps them: one of the list's, one with everything long, one of this computer's, off. */
export const INSTALLED_PLUGINS = JSON.stringify({
	v: 1,
	plugins: [
		record("Internet Archive", "ia-search.example.org"),
		record(LONG_PLUGIN, LONG_HOST, { version: "2024.12.22-rc.1+build.000042", description: LONG_DESCRIPTION }),
		record("My plugin", "mine.example.org", { address: "http://localhost:8787/manifest.json", search: "http://localhost:8787/search", version: "0.1.0", on: false }),
	],
});

export interface LayoutFixtures {
	magnets: {
		show: string;
		fast: string;
		paced: string;
		stalled: string;
		broken: string;
		subtitled: string;
		twoSounds: string;
		noSound: string;
		waiting: string;
		dead: string;
		unshared: string;
		longClip: string;
		longShow: string;
	};
	showInfoHash: string;
	plugins: { list: string; nothing: string };
	/** The plugins of a visit, as the page keeps them, by what a search finds with them. */
	searches: Record<"films" | "slow" | "failing" | "long" | "nothing", string>;
	stub: PeersStub;
	close(): Promise<void>;
}

export async function startLayoutFixtures(): Promise<LayoutFixtures> {
	const clip = new Uint8Array(readFileSync(FIXTURE));
	const SHOW = "The.Show.2024.S01.1080p.WEB-DL.x264-GROUP";
	const episode = (n: number) => `The.Show.2024.S01E0${n}.1080p.WEB-DL.x264-GROUP.mkv`;
	const show = makeTorrent({
		seed: 170,
		name: SHOW,
		pieceLength: 64 * 1024,
		files: [
			...[1, 2, 3, 4, 5, 6].map((n) => ({ path: ["Season 1", episode(n)], length: 256 * 1024 })),
			{ path: ["Extras", "Behind the scenes.mkv"], length: 192 * 1024 },
			{ path: ["Extras", "Bloopers.mkv"], length: 128 * 1024 },
			{ path: ["Trailer.mkv"], length: 128 * 1024 },
		],
	});
	const fast = makeTorrent({ content: clip, name: "Example.Clip.2024.1080p.WEB.mp4", pieceLength: 64 * 1024 });
	const paced = makeTorrent({ content: spreadSamples(clip, 16 * 1024), name: "Example.Clip.2024.Paced.mp4", pieceLength: 256 * 1024 });
	const stalled = makeTorrent({ content: clip, name: "Example.Clip.2024.Stalled.mp4", pieceLength: 64 * 1024 });
	const broken = makeTorrent({ seed: 171, name: "Broken.Video.2024.mp4", size: 512 * 1024, pieceLength: 64 * 1024 });
	const subtitled = makeTorrent({ content: mp4ToMkv(clip, 1024, { subtitles: "zlib" }), name: "Example.Clip.2024.Subtitled.mkv", pieceLength: 256 * 1024 });
	const twoSounds = makeTorrent({ content: trueHdClip(1), name: "Example.Clip.2024.TrueHD.mkv", pieceLength: 64 * 1024 });
	const noSound = makeTorrent({ content: trueHdClip(2), name: "Example.Clip.2024.No.Decoder.mkv", pieceLength: 64 * 1024 });
	const waiting = makeTorrent({ seed: 172, name: "Nobody.Has.It.mkv", size: 256 * 1024, pieceLength: 64 * 1024 });
	const unshared = makeTorrent({ seed: 175, name: "Never.Shared.mkv", size: 256 * 1024, pieceLength: 64 * 1024 });
	const dead = makeTorrent({ seed: 173, name: "Gone.mkv", size: 256 * 1024, pieceLength: 64 * 1024 });
	const LONG = "The.Extraordinarily.Long.Release.Name.Of.A.Documentary.Series.2024";
	const longClip = makeTorrent({ content: clip, name: `${LONG}.S01E01.The.Episode.Title.That.Goes.On.2160p.WEB-DL.DDP5.1.Atmos.HDR10.H.265-GROUP.mp4`, pieceLength: 64 * 1024 });
	const longFolders = ["Season 01 - The Extended Director's Cut Remastered Anniversary Edition", "Disc 1 - Episodes, Commentary Tracks and Behind the Scenes Featurettes"];
	const longShow = makeTorrent({
		seed: 174,
		name: `${LONG}.S01.COMPLETE.2160p.WEB-DL.DDP5.1.Atmos.HDR10.H.265-GROUP`,
		pieceLength: 64 * 1024,
		files: [1, 2].map((n) => ({ path: [...longFolders, `${LONG}.S01E0${n}.The.Episode.Title.That.Goes.On.2160p.WEB-DL.DDP5.1.Atmos.HDR10.H.265-GROUP.mkv`], length: 192 * 1024 })),
	});

	const peers: FakePeer[] = [];
	const peer = async (torrent: FakeTorrent, opts: PeerBehaviour = {}) => {
		const p = await startFakePeer({ torrent, ...opts });
		peers.push(p);
		return p.addr;
	};
	const lines = new Map<string, readonly StubLine[]>([
		[show.infoHashHex, [await peer(show)]],
		[fast.infoHashHex, [await peer(fast)]],
		[paced.infoHashHex, [await peer(paced, { blockGapMs: 20 })]],
		[stalled.infoHashHex, [await peer(stalled, { unchoke: false })]],
		[broken.infoHashHex, [await peer(broken)]],
		[subtitled.infoHashHex, [await peer(subtitled)]],
		[twoSounds.infoHashHex, [await peer(twoSounds)]],
		[noSound.infoHashHex, [await peer(noSound)]],
		[longClip.infoHashHex, [await peer(longClip)]],
		[longShow.infoHashHex, [await peer(longShow)]],
		[waiting.infoHashHex, [`127.0.0.1:${await closedPort()}`, { pauseMs: 15 * 60_000 }]],
		[unshared.infoHashHex, []],
		[dead.infoHashHex, [`127.0.0.1:${await closedPort()}`, `127.0.0.1:${await closedPort()}`]],
	]);
	const stub = await startPeersStub(({ ih }) => lines.get(ih) ?? []);
	const plugins: FakePlugin[] = [];
	const plugin = async (options: FakePluginOptions) => {
		const p = await startFakePlugin(options);
		plugins.push(p);
		return p;
	};
	// Only its list is fetched: the plugins it names are never added here.
	const lister = await plugin({
		list: {
			name: "Example plugins",
			plugins: [
				{ name: "Internet Archive", description: "Public-domain and freely shared films.", manifest: "https://ia-search.example.org/manifest.json" },
				{ name: "Example Index", description: "Freely licensed films.", manifest: "https://index.example.org/manifest.json" },
				{ name: LONG_PLUGIN, description: LONG_DESCRIPTION, manifest: "https://another-long-subdomain-of-a-search-plugin.freely-licensed-films.example.org/manifest.json" },
				{ name: "A plugin on your computer", manifest: "http://localhost:8787/manifest.json" },
				{ name: "" },
			],
		},
	});
	const some = (n: number) => `magnet:?xt=urn:btih:${n.toString(16).padStart(40, "0")}`;
	const archive = await plugin({
		pages: [
			[
				{ title: "Night of the Living Dead (1968) 1080p BluRay x264 AAC 5.1 iTA ENG", magnet: waiting.magnet, size: 1_503_238_553, seeders: 120, leechers: 4, published: "2008-05-30" },
				{ title: "Tears of Steel (2012) 4K with every subtitle and the making of", magnet: dead.magnet, size: 6_737_592_810, seeders: 94, leechers: 12, published: "2012-09-26" },
				{ title: "Sintel.2010.2160p.UHD.BluRay.Remux.HEVC.HDR10+.DV.TrueHD.7.1.iTA.ENG.FRE.GER.SPA.JPN", magnet: some(3), size: 129_302_391, seeders: 1, leechers: 0 },
				{ title: "Nosferatu (1922)", ref: "/torrent/4" },
			],
			[{ title: "The General (1926)", magnet: some(5), seeders: 3 }],
		],
	});
	const index = await plugin({
		pages: [[
			{ title: "Night of the Living Dead", magnet: waiting.magnet, seeders: 80, leechers: 9 },
			{ title: "Big_Buck_Bunny_1080p_surround_FrostWire.com.avi", magnet: some(6), size: 928_670_754, seeders: 474, leechers: 21, published: "2013-12-17" },
		]],
	});
	const slow = await plugin({ faults: { search: { silent: true } } });
	const failing = async (status: number) => plugin({ faults: { search: { status } } });
	const nothing = () => plugin({ pages: [[]] });
	const LONG_TITLE = `${LONG}.S01.`.repeat(8).slice(0, 480).padEnd(512, "x");
	const long = () => plugin({
		pages: [[
			{ title: LONG_TITLE, magnet: some(7), size: 999_999_999_999, seeders: 1_234_567, leechers: 1_234_567, published: "2024-12-22" },
			{ title: "Night.of.the.Living.Dead.1968.480p.DVDRip.XviD.MULTi", magnet: some(10), size: 733_000_000, seeders: 0, leechers: 0, published: "2008-05-30" },
			{ title: "ليلة الموتى الأحياء (1968) 1080p", magnet: some(8), size: 1_503_238_553, seeders: 12, leechers: 3 },
			{ title: "W".repeat(512), magnet: some(9) },
		]],
	});
	return {
		magnets: {
			show: show.magnet,
			fast: fast.magnet,
			paced: paced.magnet,
			stalled: stalled.magnet,
			broken: broken.magnet,
			subtitled: subtitled.magnet,
			twoSounds: twoSounds.magnet,
			noSound: noSound.magnet,
			waiting: waiting.magnet,
			dead: dead.magnet,
			unshared: unshared.magnet,
			longClip: longClip.magnet,
			longShow: longShow.magnet,
		},
		showInfoHash: show.infoHashHex,
		plugins: { list: lister.listUrl, nothing: `http://127.0.0.1:${await closedPort()}/manifest.json` },
		searches: {
			films: storedPlugins({ "Internet Archive": archive, "Example Index": index }),
			slow: storedPlugins({ "Internet Archive": archive, "Example Index": index, "Slow Index": slow }),
			failing: storedPlugins({ "Internet Archive": archive, "Example Index": await failing(503), [LONG_PLUGIN]: await failing(404), "Third Index": await failing(500), "Fourth Index": await failing(500) }),
			long: storedPlugins({ [LONG_PLUGIN]: await long(), "فهرس الأفلام": await long() }),
			nothing: storedPlugins({ "Internet Archive": await nothing(), "Example Index": await nothing() }),
		},
		stub,
		async close() {
			await Promise.all([...peers, ...plugins].map((p) => p.close()));
			await stub.close();
		},
	};
}
