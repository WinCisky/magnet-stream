// WebRTC doubles for the engine tests (M5-03): an in-memory data channel
// pair, and a provider whose "connections" are such pairs, matched through
// a token carried in the SDP (`a=ice-ufrag:`), so a remote test peer that
// gets our offer through a real tracker can take the far end.

import net from "node:net";
import type { DataChannelLike, RtcAnswer, RtcOffer, RtcProvider } from "../src/index.ts";

type Listener = (e: { data?: unknown }) => void;

/** One end of an in-memory data channel. */
export class FakeChannel implements DataChannelLike {
	binaryType = "blob";
	readyState = "connecting";
	bufferedAmount = 0;
	bufferedAmountLowThreshold = 0;
	other: FakeChannel | undefined;
	sent: Uint8Array[] = [];
	private readonly listeners = new Map<string, Listener[]>();
	addEventListener(type: string, fn: Listener): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
	}
	emit(type: string, data?: unknown): void {
		for (const fn of this.listeners.get(type) ?? []) fn({ data });
	}
	send(data: Uint8Array): void {
		if (this.readyState !== "open") throw new Error("not open");
		// A copy (a Buffer's slice() would share its pool).
		const copy = new Uint8Array(data);
		this.sent.push(copy);
		const other = this.other;
		queueMicrotask(() => other?.emit("message", copy.buffer));
	}
	open(): void {
		this.readyState = "open";
		this.emit("open");
	}
	close(): void {
		if (this.readyState === "closed") return;
		this.readyState = "closed";
		this.emit("close");
		this.other?.close();
	}
}

export function channelPair(): [FakeChannel, FakeChannel] {
	const a = new FakeChannel();
	const b = new FakeChannel();
	a.other = b;
	b.other = a;
	return [a, b];
}

/** A data-channel-only SDP (it passes validSdp) carrying `token` as its ICE ufrag. */
export function sdpWith(token: string): string {
	return [
		"v=0",
		"o=- 4611731400430051336 2 IN IP4 127.0.0.1",
		"s=-",
		"t=0 0",
		"a=group:BUNDLE 0",
		"m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
		"c=IN IP4 0.0.0.0",
		`a=ice-ufrag:${token}`,
		"a=ice-pwd:aaaaaaaaaaaaaaaaaaaaaaaa",
		"a=fingerprint:sha-256 00:11:22:33",
		"a=setup:actpass",
		"a=mid:0",
		"a=sctp-port:5000",
		"",
	].join("\r\n");
}

export function tokenOf(sdp: string): string | undefined {
	return /a=ice-ufrag:(\S+)/.exec(sdp)?.[1];
}

/**
 * Our side's RTCPeerConnections: each offer is a channel pair whose far end
 * waits in `farEnds` under the offer's token until a remote takes it; the
 * channels open once the remote's answer is accepted.
 */
export class SwitchboardProvider implements RtcProvider {
	readonly farEnds = new Map<string, FakeChannel>();
	offers = 0;
	closed = 0;
	private next = 0;
	async offer(): Promise<RtcOffer> {
		this.offers++;
		const token = `t${++this.next}x`;
		const [near, far] = channelPair();
		this.farEnds.set(token, far);
		return {
			sdp: sdpWith(token),
			accept: () => {
				queueMicrotask(() => {
					far.open();
					near.open();
				});
			},
			channel: Promise.resolve(near),
			close: () => {
				this.closed++;
				this.farEnds.delete(token);
				near.close();
			},
		};
	}
	async answer(): Promise<RtcAnswer> {
		throw new Error("this provider only offers");
	}
}

/** Pipe a data channel's far end to a TCP peer (a fake peer), bytes both ways. */
export function bridgeToTcp(channel: FakeChannel, addr: string): net.Socket {
	const at = addr.lastIndexOf(":");
	const tcp = net.connect(Number(addr.slice(at + 1)), addr.slice(0, at));
	const pending: Uint8Array[] = [];
	let up = false;
	tcp.on("connect", () => {
		up = true;
		for (const b of pending.splice(0)) tcp.write(b);
	});
	channel.addEventListener("message", (e) => {
		const bytes = new Uint8Array(e.data as ArrayBuffer);
		if (up) tcp.write(bytes);
		else pending.push(bytes);
	});
	channel.addEventListener("close", () => tcp.destroy());
	tcp.on("data", (chunk: Buffer) => {
		for (let i = 0; i < chunk.length; i += 16 * 1024) {
			if (channel.readyState === "open") channel.send(chunk.subarray(i, Math.min(chunk.length, i + 16 * 1024)));
		}
	});
	tcp.on("close", () => channel.close());
	tcp.on("error", () => channel.close());
	return tcp;
}
