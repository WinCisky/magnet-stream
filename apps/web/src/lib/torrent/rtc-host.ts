import { validSdp } from "@magnet-stream/engine/ws-tracker";
import type { PageMessage, WorkerMessage } from "./session-protocol.ts";

export const MAX_RTC_CONNECTIONS = 16;
export const GATHER_TIMEOUT_MS = 5_000;
export const SETUP_TIMEOUT_MS = 90_000;

type RtcRequest = Extract<WorkerMessage, { type: "rtc-create" | "rtc-remote" | "rtc-close" }>;
type RtcReply = Extract<PageMessage, { type: "rtc-channel" | "rtc-local" | "rtc-failed" }>;

export interface RtcHostOptions {
	iceServers: readonly string[];
	post(message: RtcReply, transfer?: Transferable[]): void;
	create?: (config: RTCConfiguration) => RTCPeerConnection;
}

interface Conn {
	pc: RTCPeerConnection;
	offerer: boolean;
	answered: boolean;
	timer: ReturnType<typeof setTimeout>;
}

let transferable: boolean | undefined;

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
			if (state === "connected") clearTimeout(conn.timer);
			else if (state === "failed" || state === "closed") this.fail(id, conn);
		});
		let handed = false;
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
		}
	}
}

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
