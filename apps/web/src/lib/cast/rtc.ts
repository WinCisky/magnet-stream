// The WebRTC part both sides share: the configuration, the subset of
// RTCPeerConnection and RTCDataChannel used (so tests can hand in fakes),
// and candidate conversion for the wire.
//
// Host candidates only (no STUN, no TURN): the sender and the Cast device
// are on one LAN, the device run connected on host candidates in
// 250–420 ms, and no third party learns of the session. Chrome hides host
// addresses behind mDNS names (`….local`); the device resolved them.

import type { ByteChannel } from "./byte-server.ts";
import type { IceCandidateInit } from "./protocol.ts";
import { MAX_FRAME_PAYLOAD } from "./protocol.ts";

export const RTC_CONFIG: RTCConfiguration = { iceServers: [] };
/** The data channel's label. */
export const CHANNEL_LABEL = "bytes";

export interface DataChannelLike extends ByteChannel {
	readonly label: string;
	binaryType: string;
	addEventListener(type: "open" | "close" | "bufferedamountlow", listener: () => void): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	removeEventListener(type: "open" | "close" | "bufferedamountlow", listener: () => void): void;
	close(): void;
}

export interface SessionDescription {
	type: "offer" | "answer";
	sdp: string;
}

export interface PeerConnectionLike {
	readonly connectionState: string;
	readonly sctp?: { readonly maxMessageSize: number } | null;
	createDataChannel(label: string, init: { ordered: boolean }): DataChannelLike;
	createOffer(): Promise<{ type: string; sdp?: string }>;
	createAnswer(): Promise<{ type: string; sdp?: string }>;
	setLocalDescription(description: { type: "offer" | "answer"; sdp: string }): Promise<void>;
	setRemoteDescription(description: SessionDescription): Promise<void>;
	addIceCandidate(candidate: IceCandidateInit): Promise<void>;
	addEventListener(type: "icecandidate", listener: (event: { candidate: { toJSON(): RTCIceCandidateInit } | null }) => void): void;
	addEventListener(type: "datachannel", listener: (event: { channel: DataChannelLike }) => void): void;
	addEventListener(type: "connectionstatechange", listener: () => void): void;
	close(): void;
}

export type CreatePeerConnection = (config: RTCConfiguration) => PeerConnectionLike;

/** The browser's own RTCPeerConnection (null where there is none). */
export function browserPeerConnection(): CreatePeerConnection | null {
	if (typeof RTCPeerConnection !== "function") return null;
	return (config) => new RTCPeerConnection(config) as unknown as PeerConnectionLike;
}

/** A local candidate as it goes on the wire (null: nothing to send). */
export function candidateForWire(candidate: { toJSON(): RTCIceCandidateInit } | null): IceCandidateInit | null {
	if (!candidate) return null;
	const c = candidate.toJSON();
	if (typeof c.candidate !== "string" || c.candidate === "") return null;
	return { candidate: c.candidate, sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null };
}

/** Bytes per binary frame the remote takes: its SCTP max message size, minus the header, capped. */
export function framePayloadFor(pc: PeerConnectionLike): number {
	const max = pc.sctp?.maxMessageSize;
	if (typeof max !== "number" || !(max > 0)) return 16 * 1024;
	return Math.max(1024, Math.min(MAX_FRAME_PAYLOAD, max - 4));
}

/** A promise chain: ICE candidates that arrive before the remote description wait for it. */
export function candidateQueue(pc: PeerConnectionLike): { remoteSet(): void; add(c: IceCandidateInit): void } {
	let ready = false;
	const early: IceCandidateInit[] = [];
	const apply = (c: IceCandidateInit) => {
		pc.addIceCandidate(c).catch(() => {});
	};
	return {
		remoteSet() {
			ready = true;
			for (const c of early.splice(0)) apply(c);
		},
		add(c) {
			if (ready) apply(c);
			else if (early.length < 64) early.push(c);
		},
	};
}
