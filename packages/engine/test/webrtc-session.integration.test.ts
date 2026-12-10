// WebRTC peers in a session (M5-03): with a WebSocket tracker of the
// magnet and a peer that answers our offer, the session fetches the
// metadata and downloads and verifies every piece over the data channel,
// with no gateway at all (the tunnel's address is a closed port); the
// peer joins the choker and the upload like a tunnelled one (a tit-for-tat
// leecher trades with us); and a tracker that never answers delays nothing.
//
// The data channels are in-memory pairs (rtc-helpers.ts) whose far end is
// piped to a fake peer over TCP; the tracker is the harness's
// (startFakeWsTracker); the remote's side of the signalling is played here.

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { makeTorrent, startFakePeer, type FakePeer, type FakeTorrent } from "@magnet-stream/fake-peer";
import { closedPort, freePort, startFakeWsTracker, startWranglerDev, startWsServer, type FakeWsTracker, type WranglerDev, type WsServer } from "@magnet-stream/harness";
import { ConnectionManager, MetadataFetcher, parseInfoDict, toBinaryString, type PieceSource } from "../src/index.ts";
import { SwitchboardProvider, bridgeToTcp, sdpWith, tokenOf } from "./rtc-helpers.ts";

const peers: FakePeer[] = [];
const closers: (() => unknown)[] = [];

afterEach(async () => {
	await Promise.all(peers.splice(0).map((p) => p.close()));
	await Promise.all(closers.splice(0).map((c) => c()));
});

/**
 * The remote WebTorrent peer's signalling: it joins the tracker's swarm
 * (no offers of its own), answers each offer relayed to it by taking the
 * offer's far end and piping it to `seed` over TCP.
 */
async function remotePeer(tracker: FakeWsTracker, torrent: FakeTorrent, switchboard: SwitchboardProvider, seed: FakePeer): Promise<{ answered: number }> {
	const ws = new WebSocket(tracker.url);
	const state = { answered: 0 };
	const peerId = toBinaryString(new TextEncoder().encode("-WW0001-remote-peer0"));
	const infoHash = toBinaryString(torrent.infoHash);
	closers.push(() => ws.close());
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve);
		ws.addEventListener("error", reject);
	});
	ws.addEventListener("message", (event) => {
		const m = JSON.parse(String(event.data)) as { offer?: { sdp: string }; offer_id?: string; peer_id?: string };
		if (!m.offer || !m.offer_id || !m.peer_id) return;
		const token = tokenOf(m.offer.sdp);
		const far = token ? switchboard.farEnds.get(token) : undefined;
		if (!token || !far) return;
		const tcp = bridgeToTcp(far, seed.addr);
		closers.push(() => tcp.destroy());
		state.answered++;
		ws.send(JSON.stringify({ action: "announce", info_hash: infoHash, peer_id: peerId, to_peer_id: m.peer_id, offer_id: m.offer_id, answer: { type: "answer", sdp: sdpWith(token) } }));
	});
	ws.send(JSON.stringify({ action: "announce", info_hash: infoHash, peer_id: peerId, numwant: 0, offers: [], left: 0, uploaded: 0, downloaded: 0, event: "started" }));
	// The tracker's answer: we are in its swarm.
	await new Promise((resolve) => ws.addEventListener("message", resolve, { once: true }));
	return state;
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

describe("WebRTC peers with no gateway", () => {
	it("fetches the metadata and downloads and verifies every piece over the data channel", async () => {
		const torrent = makeTorrent({ seed: 503, size: 3 * 1024 * 1024, pieceLength: 64 * 1024 });
		const seed = await startFakePeer({ torrent });
		peers.push(seed);
		const tracker = await startFakeWsTracker();
		closers.push(() => tracker.close());
		const switchboard = new SwitchboardProvider();
		const remote = await remotePeer(tracker, torrent, switchboard, seed);

		const fetcher = new MetadataFetcher({ expected: { v1: torrent.infoHashHex, wire: torrent.infoHashHex } });
		const mgr = new ConnectionManager({
			// No gateway: nothing listens there.
			gatewayUrl: `ws://127.0.0.1:${await closedPort()}`,
			infoHash: torrent.infoHash,
			onExtensions: (c) => fetcher.offer(c),
			onMetadata: (c, m) => fetcher.onMessage(c, m),
			onPeerClose: (c) => fetcher.onClose(c),
			// Only the ws: tracker on loopback is contacted (a local test); the udp: one never is.
			webrtc: { provider: switchboard, trackers: ["udp://127.0.0.1:1/announce", tracker.url], allowLocal: true, offersPerAnnounce: 2 },
		});
		closers.push(() => mgr.stop());
		mgr.connect().catch(() => {});
		const meta = (await Promise.race([fetcher.done, new Promise<never>((_, ko) => setTimeout(() => ko(new Error("no metadata")), 15_000))])).meta;
		mgr.setInfo(meta, "peer", torrent.info);
		let bad = 0;
		const got = new Set<number>();
		const recovery = mgr.recover(
			{ offset: 0, size: meta.totalLength },
			{
				onPiece: (piece, data) => {
					const at = piece * meta.pieceLength;
					if (!Buffer.from(data).equals(Buffer.from(torrent.data.subarray(at, at + data.length)))) bad++;
					got.add(piece);
				},
			},
		);
		const complete = await Promise.race([recovery.done, new Promise<false>((r) => setTimeout(() => r(false), 30_000))]);
		const paths = mgr.pathStats;
		const web = mgr.webrtcStats;
		expect(complete).toBe(true);
		expect(bad).toBe(0);
		expect(got.size).toBe(torrent.pieceCount);
		// Every byte came over WebRTC, none through a gateway.
		expect(paths.webrtc.downloaded).toBe(torrent.totalLength);
		expect(paths.webrtc.connections).toBe(1);
		expect(paths.cloudflare.downloaded + paths.vps.downloaded).toBe(0);
		expect(mgr.socketsOpen).toBe(0);
		expect(web).toMatchObject({ trackers: 1, offersSent: 2, answersReceived: 1, connected: 1 });
		expect(remote.answered).toBe(1);
		// The tracker saw our announce for this torrent, with the offers.
		const ours = tracker.announces.filter((a) => a.offers > 0);
		expect(ours[0]).toMatchObject({ infoHash: torrent.infoHashHex, offers: 2, numwant: 2, event: "started" });
		expect(tracker.connections).toBe(2);
		// The offer nobody took is closed when the session stops.
		mgr.stop();
		expect(switchboard.closed).toBeGreaterThanOrEqual(1);
	}, 60_000);

	it("trades with a tit-for-tat leecher over WebRTC: it unchokes us once we upload", async () => {
		const torrent = makeTorrent({ seed: 504, size: 2 * 1024 * 1024, pieceLength: 64 * 1024 });
		const mine = range(0, torrent.pieceCount / 2);
		const leecher = await startFakePeer({ torrent, titForTat: true, have: range(torrent.pieceCount / 2, torrent.pieceCount) });
		peers.push(leecher);
		const tracker = await startFakeWsTracker();
		closers.push(() => tracker.close());
		const switchboard = new SwitchboardProvider();
		await remotePeer(tracker, torrent, switchboard, leecher);
		const meta = await parseInfoDict(torrent.info, torrent.infoHashHex);
		const held = new Set(mine);
		const source: PieceSource = {
			has: (p) => held.has(p),
			pieces: () => [...held],
			read: (p, begin, length) => torrent.data.slice(p * torrent.pieceLength + begin, p * torrent.pieceLength + begin + length),
		};
		const mgr = new ConnectionManager({
			gatewayUrl: `ws://127.0.0.1:${await closedPort()}`,
			infoHash: torrent.infoHash,
			upload: { source, enabled: true },
			webrtc: { provider: switchboard, trackers: [tracker.url], allowLocal: true, offersPerAnnounce: 1 },
		});
		closers.push(() => mgr.stop());
		mgr.setInfo(meta, "test", torrent.info);
		const recovery = mgr.recover({ offset: 0, size: meta.totalLength }, { have: mine, onPiece: (p) => held.add(p) });
		const complete = await Promise.race([recovery.done, new Promise<false>((r) => setTimeout(() => r(false), 30_000))]);
		const paths = mgr.pathStats;
		expect(complete).toBe(true);
		expect(leecher.stats.titForTatUnchokes).toBe(1);
		expect(paths.webrtc.uploaded).toBeGreaterThan(0);
		expect(paths.webrtc.downloaded).toBe(torrent.totalLength / 2);
		expect(mgr.uploadStats.bytes).toBe(paths.webrtc.uploaded);
	}, 60_000);
});

describe("absent WebRTC peers", () => {
	let dev: WranglerDev;
	let silent: WsServer;

	beforeAll(async () => {
		dev = await startWranglerDev({ port: await freePort(), vars: { ALLOW_PRIVATE_PEERS: "1" } });
		// A WebSocket tracker that accepts and never says a word.
		silent = await startWsServer({ onConnection: () => {} });
	}, 120_000);

	afterAll(async () => {
		await silent?.close();
		await dev?.stop();
	});

	it("a tracker that never answers delays neither the tunnel nor the download", async () => {
		const torrent = makeTorrent({ seed: 505, size: 2 * 1024 * 1024, pieceLength: 64 * 1024 });
		const seed = await startFakePeer({ torrent });
		peers.push(seed);
		const meta = await parseInfoDict(torrent.info, torrent.infoHashHex);
		const switchboard = new SwitchboardProvider();
		const mgr = new ConnectionManager({
			gatewayUrl: dev.url,
			infoHash: torrent.infoHash,
			allowPrivate: true,
			webrtc: { provider: switchboard, trackers: [`${silent.url}/announce`], allowLocal: true },
		});
		closers.push(() => mgr.stop());
		mgr.setInfo(meta, "test", torrent.info);
		mgr.addPeers([seed.addr]);
		const started = Date.now();
		await mgr.connect();
		const recovery = mgr.recover({ offset: 0, size: meta.totalLength });
		const complete = await Promise.race([recovery.done, new Promise<false>((r) => setTimeout(() => r(false), 20_000))]);
		const elapsed = Date.now() - started;
		expect(complete).toBe(true);
		// The tracker is still waited on (it never answered), and nothing waited for it.
		expect(silent.connections.size).toBe(1);
		expect(mgr.webrtcPending).toBeGreaterThan(0);
		expect(mgr.webrtcStats).toMatchObject({ trackers: 1, connected: 0, answersReceived: 0 });
		expect(mgr.pathStats.cloudflare.downloaded).toBe(torrent.totalLength);
		expect(elapsed).toBeLessThan(10_000);
	}, 60_000);
});
