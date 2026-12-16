// The sender's side of the byte protocol (protocol.ts): answers the
// receiver's reads from the page's ByteSource (the same object the local
// player reads, so the TV's reads steer the recovery as the local player's
// do), over the data channel.
//
// Sizing, from the device run (docs/decisions/cast.md › U4-04 findings):
// the Chromecast takes ~23 Mbit/s (~2.9 MB/s) from a data channel, so
// - the channel's own queue is kept under HIGH_WATER (1 MiB ≈ 0.35 s at that
//   rate) and refilled below LOW_WATER (`bufferedAmountLowThreshold`): the
//   link never idles, and after a seek at most ~0.35 s of stale bytes are
//   still ahead of the new ones (the spike queued up to 8 MiB, ~2.8 s);
// - every read waits for its own source bytes independently (a read
//   waiting for a missing piece never holds the others back) and holds at
//   most one frame in memory; frames ready to go wait in one FIFO;
// - reads are bounded (MAX_READS per load, MAX_READ bytes each): a
//   receiver asking for more gets `fail`, never unbounded buffering.

import type { ByteSource } from "../player/source.ts";
import { encode, frameFor, FRAME_HEADER, MAX_FRAME_PAYLOAD, MAX_READ, type ReceiverControl, type SenderControl } from "./protocol.ts";

/** Queue on the channel above which frames wait. */
export const HIGH_WATER = 1024 * 1024;
/** `bufferedAmountLowThreshold`: frames resume below it. */
export const LOW_WATER = 256 * 1024;
/** Reads of one load in progress at once; more are refused. */
export const MAX_READS = 32;

/** The part of an RTCDataChannel the byte protocol uses (a fake in tests). */
export interface ByteChannel {
	readonly readyState: string;
	readonly bufferedAmount: number;
	bufferedAmountLowThreshold: number;
	send(data: string | Uint8Array<ArrayBuffer>): void;
	addEventListener(type: "bufferedamountlow" | "close", listener: () => void): void;
	removeEventListener(type: "bufferedamountlow" | "close", listener: () => void): void;
}

interface ActiveRead {
	r: number;
	controller: AbortController;
}

interface Pending {
	frame: Uint8Array<ArrayBuffer>;
	r: number;
	sent: () => void;
}

export interface ByteServer {
	/** Serve load `id` from `source` (`size` bytes); the previous load's reads stop. */
	serve(id: number, source: ByteSource, size: number): void;
	/** A `read` or `cancel` from the receiver (already parsed). */
	handle(message: Extract<ReceiverControl, { t: "read" | "cancel" }>): void;
	/** Stop every read (the channel closed, or the cast ended). */
	close(): void;
}

/**
 * @param frameBytes payload per binary frame: the remote's SCTP max message
 *   size allows it (Chromium: 256 KiB) and fewer, larger messages cost the
 *   device's CPU less; capped at MAX_FRAME_PAYLOAD.
 */
export function createByteServer(channel: ByteChannel, frameBytes = MAX_FRAME_PAYLOAD): ByteServer {
	const payloadMax = Math.max(1024, Math.min(MAX_FRAME_PAYLOAD, Math.floor(frameBytes)));
	channel.bufferedAmountLowThreshold = LOW_WATER;
	let load: { id: number; source: ByteSource; size: number } | null = null;
	const reads = new Map<number, ActiveRead>();
	const queue: Pending[] = [];
	let draining = false;
	let closed = false;

	const sendText = (m: SenderControl) => {
		if (channel.readyState === "open") channel.send(encode(m));
	};

	function pump(): void {
		while (queue.length > 0 && channel.readyState === "open" && channel.bufferedAmount <= HIGH_WATER) {
			const next = queue.shift()!;
			if (!reads.has(next.r)) {
				next.sent();
				continue;
			}
			channel.send(next.frame);
			next.sent();
		}
		if (queue.length > 0 && channel.readyState === "open" && !draining) {
			draining = true;
			const resume = () => {
				channel.removeEventListener("bufferedamountlow", resume);
				draining = false;
				pump();
			};
			channel.addEventListener("bufferedamountlow", resume);
		}
	}

	/** Queue a frame; resolves once it went to the channel (or was dropped). */
	const enqueue = (r: number, frame: Uint8Array<ArrayBuffer>) =>
		new Promise<void>((sent) => {
			queue.push({ r, frame, sent });
			pump();
		});

	function stop(r: number): void {
		const read = reads.get(r);
		if (!read) return;
		reads.delete(r);
		read.controller.abort();
		// Frames of it still queued are dropped by pump().
	}

	async function serveRead(r: number, source: ByteSource, offset: number, total: number, signal: AbortSignal): Promise<void> {
		sendText({ t: "reply", r, length: total });
		let done = 0;
		while (done < total) {
			const want = Math.min(payloadMax, total - done);
			const frame = frameFor(r, want);
			const n = await source.read(offset + done, frame.subarray(FRAME_HEADER), signal);
			if (signal.aborted) return;
			if (!Number.isSafeInteger(n) || n <= 0 || n > want) throw new Error("short read");
			await enqueue(r, n === want ? frame : frame.slice(0, FRAME_HEADER + n));
			if (signal.aborted) return;
			done += n;
		}
	}

	return {
		serve(id, source, size) {
			for (const r of [...reads.keys()]) stop(r);
			load = { id, source, size };
		},
		handle(message) {
			if (closed) return;
			if (message.t === "cancel") {
				stop(message.r);
				return;
			}
			const { id, r, offset, length } = message;
			// Another load's read, a duplicate id, past the end or too many at once: refused.
			if (!load || id !== load.id || reads.has(r) || offset >= load.size || length > MAX_READ || reads.size >= MAX_READS) {
				sendText({ t: "fail", r });
				return;
			}
			const total = Math.min(length, load.size - offset);
			const controller = new AbortController();
			reads.set(r, { r, controller });
			serveRead(r, load.source, offset, total, controller.signal).then(
				() => {
					if (reads.get(r)?.controller === controller) reads.delete(r);
				},
				() => {
					if (reads.get(r)?.controller !== controller) return;
					reads.delete(r);
					if (!controller.signal.aborted) sendText({ t: "fail", r });
				},
			);
		},
		close() {
			closed = true;
			for (const r of [...reads.keys()]) stop(r);
			for (const p of queue.splice(0)) p.sent();
			load = null;
		},
	};
}
