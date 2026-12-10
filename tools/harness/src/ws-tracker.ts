// A WebSocket tracker for tests (the WebTorrent tracker protocol, M5-03):
// JSON announces over WebSocket; it keeps the swarm of each info-hash,
// relays each offer of an announce to another peer of the swarm and each
// answer back to the offer's peer. Every announce is recorded (info-hash,
// peer id, offers, the page's Origin) so tests can check who announced
// what. And a WebSocket-to-TCP bridge, so a browser page holding a WebRTC
// data channel can hand it to a fake peer (tools/fake-peer) over TCP.

import net from "node:net";
import { startWsServer, type WsConnection } from "./ws-server.ts";

export interface WsTrackerAnnounce {
	/** Info-hash and peer id, lowercase hex. */
	infoHash: string;
	peerId: string;
	/** Offers carried. */
	offers: number;
	numwant: number;
	/** `started`, `stopped`, `completed`, or `` for a regular announce. */
	event: string;
	left: number | null;
	origin: string | undefined;
	at: number;
}

export interface FakeWsTracker {
	/** `ws://127.0.0.1:<port>/announce` */
	url: string;
	/** `http://127.0.0.1:<port>/`: an empty page, for a test page that plays a remote peer (same host as the tracker). */
	pageUrl: string;
	announces: WsTrackerAnnounce[];
	/** Offers and answers relayed, and messages it could not parse. */
	relayed: { offers: number; answers: number; malformed: number };
	/** WebSockets accepted so far. */
	connections: number;
	close(): Promise<void>;
}

export interface FakeWsTrackerOptions {
	port?: number;
	/** Announce interval it answers, in seconds (default 120). */
	interval?: number;
}

const binHex = (s: string) => Buffer.from(s, "latin1").toString("hex");
const isBin20 = (v: unknown): v is string => typeof v === "string" && v.length === 20 && [...v].every((c) => c.charCodeAt(0) <= 0xff);

export async function startFakeWsTracker(opts: FakeWsTrackerOptions = {}): Promise<FakeWsTracker> {
	const announces: WsTrackerAnnounce[] = [];
	const relayed = { offers: 0, answers: 0, malformed: 0 };
	/** info-hash (binary) → peer id (binary) → its connection and what it has left. */
	const swarms = new Map<string, Map<string, { conn: WsConnection; left: number | null }>>();
	let connections = 0;
	const server = await startWsServer({
		port: opts.port,
		maxMessage: 256 * 1024,
		onRequest: (_req, res) => {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><title>remote peer</title>");
		},
		onConnection: (conn) => {
			connections++;
			const mine = new Set<string>();
			conn.onClose = () => {
				for (const key of mine) {
					const [ih, id] = [key.slice(0, 20), key.slice(20)];
					if (swarms.get(ih)?.get(id)?.conn === conn) swarms.get(ih)!.delete(id);
				}
			};
			conn.onMessage = (data) => {
				let msg: Record<string, unknown>;
				try {
					msg = JSON.parse(typeof data === "string" ? data : data.toString("utf8")) as Record<string, unknown>;
				} catch {
					relayed.malformed++;
					return;
				}
				if (msg === null || typeof msg !== "object" || msg.action !== "announce" || !isBin20(msg.info_hash) || !isBin20(msg.peer_id)) {
					relayed.malformed++;
					return;
				}
				const ih = msg.info_hash;
				const from = msg.peer_id;
				const swarm = swarms.get(ih) ?? new Map();
				swarms.set(ih, swarm);
				// An answer to someone's offer: relayed to that peer only.
				if (msg.answer !== undefined) {
					const to = isBin20(msg.to_peer_id) ? swarm.get(msg.to_peer_id) : undefined;
					if (!to || !isBin20(msg.offer_id)) return;
					relayed.answers++;
					to.conn.send(JSON.stringify({ action: "announce", info_hash: ih, peer_id: from, offer_id: msg.offer_id, answer: msg.answer }));
					return;
				}
				const event = typeof msg.event === "string" ? msg.event : "";
				const offers = Array.isArray(msg.offers) ? (msg.offers as Record<string, unknown>[]) : [];
				const numwant = typeof msg.numwant === "number" ? msg.numwant : 0;
				const left = typeof msg.left === "number" ? msg.left : null;
				announces.push({ infoHash: binHex(ih), peerId: binHex(from), offers: offers.length, numwant, event, left, origin: conn.origin, at: Date.now() });
				if (event === "stopped") {
					swarm.delete(from);
					return;
				}
				swarm.set(from, { conn, left });
				mine.add(ih + from);
				let complete = 0;
				for (const p of swarm.values()) if (p.left === 0) complete++;
				conn.send(JSON.stringify({ action: "announce", interval: opts.interval ?? 120, info_hash: ih, complete, incomplete: swarm.size - complete }));
				// Each offer to another peer of the swarm (random order), at most numwant.
				const others = [...swarm.entries()].filter(([id]) => id !== from).sort(() => Math.random() - 0.5);
				for (let i = 0; i < Math.min(offers.length, numwant, others.length); i++) {
					const o = offers[i];
					if (!o || typeof o !== "object" || !isBin20(o.offer_id)) continue;
					relayed.offers++;
					others[i][1].conn.send(JSON.stringify({ action: "announce", info_hash: ih, peer_id: from, offer_id: o.offer_id, offer: o.offer }));
				}
			};
		},
	});
	return {
		url: `${server.url}/announce`,
		pageUrl: `${server.url.replace(/^ws:/, "http:")}/`,
		announces,
		relayed,
		get connections() {
			return connections;
		},
		close: () => server.close(),
	};
}

export interface WsTcpBridge {
	/** `ws://127.0.0.1:<port>/bridge` */
	url: string;
	/** WebSockets bridged so far, and bytes each way. */
	stats: { connections: number; toPeer: number; fromPeer: number };
	close(): Promise<void>;
}

/**
 * Each WebSocket to it becomes a TCP connection to `target` (`ip:port`),
 * bytes copied both ways: a page holding a WebRTC data channel pipes it
 * here to reach a fake peer.
 */
export async function startWsTcpBridge(target: string): Promise<WsTcpBridge> {
	const at = target.lastIndexOf(":");
	const host = target.slice(0, at).replace(/^\[|\]$/g, "");
	const port = Number(target.slice(at + 1));
	const stats = { connections: 0, toPeer: 0, fromPeer: 0 };
	const server = await startWsServer({
		maxMessage: 16 * 1024 * 1024,
		onConnection: (conn) => {
			stats.connections++;
			const tcp = net.connect(port, host);
			tcp.setNoDelay(true);
			tcp.on("data", (chunk: Buffer) => {
				stats.fromPeer += chunk.length;
				conn.send(chunk);
			});
			tcp.on("close", () => conn.close());
			tcp.on("error", () => conn.close());
			conn.onMessage = (data) => {
				const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
				stats.toPeer += bytes.length;
				tcp.write(bytes);
			};
			conn.onClose = () => tcp.destroy();
		},
	});
	return { url: `${server.url}/bridge`, stats, close: () => server.close() };
}
