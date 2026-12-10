// The page's half of the WebRTC peers (M5-03, docs/architecture.md §Chunk
// recovery › Peer sources). A dedicated worker has no RTCPeerConnection in
// Chromium, but an RTCDataChannel can be transferred to one (Chromium 130+):
// the page makes each RTCPeerConnection the engine asks for (an offer of
// ours, or the answer to a peer's offer relayed by a WebSocket tracker),
// transfers its data channel to the session worker in the same task that
// created or received it (the only moment a channel may be transferred),
// and does the SDP and ICE work; the bytes then flow in the worker, never
// through the page. The tracker traffic and the peer-wire protocol stay in
// the engine (packages/engine/src/ws-tracker.ts, webrtc.ts).
//
// Bounds: at most MAX_RTC_CONNECTIONS connections; ICE gathering waits at
// most GATHER_TIMEOUT_MS (then sends what it has); a connection whose
// channel has not come up within SETUP_TIMEOUT_MS is closed. SDPs from the
// worker are checked again (validSdp) before they reach the browser's
// WebRTC stack. ICE servers: STUN only (webrtc-config.ts). Nothing is
// logged.

import { validSdp } from "@magnet-stream/engine/ws-tracker";
import type { PageMessage, WorkerMessage } from "./session-protocol.ts";

/** RTCPeerConnections open at once, at most (the engine asks for 8 at most). */
export const MAX_RTC_CONNECTIONS = 16;
/** ICE candidates are gathered for at most this long. */
export const GATHER_TIMEOUT_MS = 5_000;
/** From creation to an open data channel, at most. */
export const SETUP_TIMEOUT_MS = 90_000;

type RtcRequest = Extract<WorkerMessage, { type: "rtc-create" | "rtc-remote" | "rtc-close" }>;
type RtcReply = Extract<PageMessage, { type: "rtc-channel" | "rtc-local" | "rtc-failed" }>;

export interface RtcHostOptions {
	/** STUN URLs (possibly none). */
	iceServers: readonly string[];
	/** To the session worker (the data channel is transferred). */
	post(message: RtcReply, transfer?: Transferable[]): void;
	/** Tests: where connections come from (default: `new RTCPeerConnection`). */
	create?: (config: RTCConfiguration) => RTCPeerConnection;
}

interface Conn {
	pc: RTCPeerConnection;
	/** Our offer, waiting for the remote's answer. */
	offerer: boolean;
	answered: boolean;
	timer: ReturnType<typeof setTimeout>;
}

let transferable: boolean | undefined;

/**
 * Whether this browser can hand an RTCDataChannel to a worker (Chromium
 * 130+, Safari): without it the session has no WebRTC peers.
 */
export function canTransferDataChannels(): boolean {
	if (transferable !== undefined) return transferable;
	transferable = false;
	if (typeof RTCPeerConnection !== "function" || typeof MessageChannel !== "function") return false;
	let pc: RTCPeerConnection | undefined;
	try {
		pc = new RTCPeerConnection();
		const channel = pc.createDataChannel("probe");
		const { port1, port2 } = new MessageChannel();
		port1.postMessage(channel, [channel as unknown as Transferable]);
		port1.close();
		port2.close();
		transferable = true;
	} catch {
		transferable = false;
	} finally {
		pc?.close();
	}
	return transferable;
}

export class RtcHost {
	private readonly opts: RtcHostOptions;
	private readonly conns = new Map<number, Conn>();
	private closed = false;

	constructor(opts: RtcHostOptions) {
		this.opts = opts;
	}

	/** Connections open now. */
	get size(): number {
		return this.conns.size;
	}

	handle(msg: RtcRequest): void {
		if (msg.type === "rtc-close") {
			this.drop(msg.rtc);
			return;
		}
		if (msg.type === "rtc-remote") {
			void this.remote(msg.rtc, msg.sdp);
			return;
		}
		void this.make(msg.rtc, msg.offer);
	}

	/** Close every connection (the session ends). */
	close(): void {
		this.closed = true;
		for (const id of [...this.conns.keys()]) this.drop(id);
	}

	private async make(id: number, offer: string | undefined): Promise<void> {
		if (this.closed || this.conns.has(id) || this.conns.size >= MAX_RTC_CONNECTIONS || (offer !== undefined && !validSdp(offer))) {
			this.opts.post({ type: "rtc-failed", rtc: id });
			return;
		}
		let pc: RTCPeerConnection;
		try {
			const config: RTCConfiguration = { iceServers: this.opts.iceServers.length > 0 ? [{ urls: [...this.opts.iceServers] }] : [] };
			pc = this.opts.create ? this.opts.create(config) : new RTCPeerConnection(config);
		} catch {
			this.opts.post({ type: "rtc-failed", rtc: id });
			return;
		}
		const conn: Conn = { pc, offerer: offer === undefined, answered: false, timer: setTimeout(() => this.fail(id, conn), SETUP_TIMEOUT_MS) };
		this.conns.set(id, conn);
		pc.addEventListener("connectionstatechange", () => {
			const state = pc.connectionState;
			// Up: the channel opens in the worker, and the set-up timer is done.
			if (state === "connected") clearTimeout(conn.timer);
			else if (state === "failed" || state === "closed") this.fail(id, conn);
		});
		let handed = false;
		/** The channel goes to the worker in the task that made or received it (later it is no longer transferable). */
		const hand = (channel: RTCDataChannel): boolean => {
			if (handed) return false;
			handed = true;
			try {
				this.opts.post({ type: "rtc-channel", rtc: id, channel }, [channel as unknown as Transferable]);
				return true;
			} catch {
				this.fail(id, conn);
				return false;
			}
		};
		try {
			if (offer === undefined) {
				if (!hand(pc.createDataChannel("webtorrent"))) return;
				await pc.setLocalDescription(await pc.createOffer());
			} else {
				pc.addEventListener("datachannel", (event) => {
					if (this.conns.get(id) !== conn || !hand(event.channel)) event.channel.close();
				});
				await pc.setRemoteDescription({ type: "offer", sdp: offer });
				await pc.setLocalDescription(await pc.createAnswer());
			}
			await gathered(pc);
			const sdp = pc.localDescription?.sdp;
			if (this.conns.get(id) !== conn) return;
			if (!validSdp(sdp)) throw new Error("bad local description");
			this.opts.post({ type: "rtc-local", rtc: id, sdp });
		} catch {
			this.fail(id, conn);
		}
	}

	/** The remote's answer to our offer (once). */
	private async remote(id: number, sdp: string): Promise<void> {
		const conn = this.conns.get(id);
		if (!conn || !conn.offerer || conn.answered || !validSdp(sdp)) return;
		conn.answered = true;
		try {
			await conn.pc.setRemoteDescription({ type: "answer", sdp });
		} catch {
			this.fail(id, conn);
		}
	}

	private fail(id: number, conn: Conn): void {
		if (this.conns.get(id) !== conn) return;
		this.drop(id);
		this.opts.post({ type: "rtc-failed", rtc: id });
	}

	private drop(id: number): void {
		const conn = this.conns.get(id);
		if (!conn) return;
		this.conns.delete(id);
		clearTimeout(conn.timer);
		try {
			conn.pc.close();
		} catch {
			// Already closed.
		}
	}
}

/** ICE gathering complete, or GATHER_TIMEOUT_MS (what is gathered by then is sent). */
function gathered(pc: RTCPeerConnection): Promise<void> {
	if (pc.iceGatheringState === "complete") return Promise.resolve();
	return new Promise((resolve) => {
		const timer = setTimeout(done, GATHER_TIMEOUT_MS);
		function done() {
			clearTimeout(timer);
			pc.removeEventListener("icegatheringstatechange", check);
			resolve();
		}
		function check() {
			if (pc.iceGatheringState === "complete") done();
		}
		pc.addEventListener("icegatheringstatechange", check);
	});
}
