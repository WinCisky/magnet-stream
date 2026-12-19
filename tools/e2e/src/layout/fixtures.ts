// The torrents and peers behind the layout session's states (U5-01): every
// screen of docs/design.md reached hermetically, one torrent per kind of
// state, served by fake peers on loopback through a /peers stub.
//
// - `show`: a directory torrent of 9 videos in two folders (noise, so a
//   video of it can't play): the file select page with its filter (8 videos
//   and up), the player's "Other videos" dialog.
// - `fast`: the MP4 test clip, served at full speed: complete in a second
//   (speed tag "Complete", Download ready, the settings menu, Cast).
// - `paced`: the clip with its samples spread to about 16 MiB, one 16 KiB
//   block every 20 ms: playing while it recovers (speed tag with a rate,
//   Download disabled with its tooltip).
// - `stalled`: the clip from a peer that never unchokes: the player page
//   loading, the speed tag measuring.
// - `broken`: one MP4 of noise: "This video can't be played here" with the
//   Download control under it.
// - `subtitled`: the clip as Matroska with an SRT track (libmedia): the
//   subtitles control and menu.
// - `waiting`: discovery finds one dead address, then stays open: the home
//   prompt "looking up".
// - `dead`: only dead addresses: the lookup error with Retry.
// - `longClip`: the clip under a 152-character dotted release name (it
//   plays, completes and is saved): the Library row and the cast states
//   with long names (U5-05: names wrap at separators, never cut).
// - `longShow`: a 123-character torrent name, two videos of noise with long
//   names two folders deep (long folder names): the file select page and
//   the player's title block with a long folders line.

import { readFileSync } from "node:fs";
import { makeTorrent, startFakePeer, type FakePeer, type FakeTorrent, type PeerBehaviour } from "@magnet-stream/fake-peer";
import { closedPort, startPeersStub, type PeersStub, type StubLine } from "@magnet-stream/harness";
import { mp4ToMkv } from "../mkv-from-mp4.ts";
import { spreadSamples } from "../mp4-spread.ts";

const FIXTURE = new URL("../../fixtures/clip-vp9.mp4", import.meta.url);

export interface LayoutFixtures {
	magnets: {
		show: string;
		fast: string;
		paced: string;
		stalled: string;
		broken: string;
		subtitled: string;
		waiting: string;
		dead: string;
		longClip: string;
		longShow: string;
	};
	/** The show's info-hash (the Library plants a partial video beside it). */
	showInfoHash: string;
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
	const waiting = makeTorrent({ seed: 172, name: "Nobody.Has.It.mkv", size: 256 * 1024, pieceLength: 64 * 1024 });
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
		[longClip.infoHashHex, [await peer(longClip)]],
		[longShow.infoHashHex, [await peer(longShow)]],
		// One address that refuses, then the stream stays open: the lookup keeps looking.
		[waiting.infoHashHex, [`127.0.0.1:${await closedPort()}`, { pauseMs: 15 * 60_000 }]],
		[dead.infoHashHex, [`127.0.0.1:${await closedPort()}`, `127.0.0.1:${await closedPort()}`]],
	]);
	const stub = await startPeersStub(({ ih }) => lines.get(ih) ?? []);
	return {
		magnets: {
			show: show.magnet,
			fast: fast.magnet,
			paced: paced.magnet,
			stalled: stalled.magnet,
			broken: broken.magnet,
			subtitled: subtitled.magnet,
			waiting: waiting.magnet,
			dead: dead.magnet,
			longClip: longClip.magnet,
			longShow: longShow.magnet,
		},
		showInfoHash: show.infoHashHex,
		stub,
		async close() {
			await Promise.all(peers.map((p) => p.close()));
			await stub.close();
		},
	};
}
