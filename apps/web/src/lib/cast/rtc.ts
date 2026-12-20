import type { ByteChannel } from "./byte-server.ts";
import type { IceCandidateInit } from "./protocol.ts";
import { MAX_FRAME_PAYLOAD } from "./protocol.ts";

export const RTC_CONFIG: RTCConfiguration = { iceServers: [] };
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

export function browserPeerConnection(): CreatePeerConnection | null {
	if (typeof RTCPeerConnection !== "function") return null;
	return (config) => new RTCPeerConnection(config) as unknown as PeerConnectionLike;
}

export function candidateForWire(candidate: { toJSON(): RTCIceCandidateInit } | null): IceCandidateInit | null {
	if (!candidate) return null;
	const c = candidate.toJSON();
	if (typeof c.candidate !== "string" || c.candidate === "") return null;
	return { candidate: c.candidate, sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null };
}

export function framePayloadFor(pc: PeerConnectionLike): number {
	const max = pc.sctp?.maxMessageSize;
	if (typeof max !== "number" || !(max > 0)) return 16 * 1024;
	return Math.max(1024, Math.min(MAX_FRAME_PAYLOAD, max - 4));
}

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
