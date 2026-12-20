import type { ByteSource } from "../player/source.ts";
import { encode, frameFor, FRAME_HEADER, MAX_FRAME_PAYLOAD, MAX_READ, type ReceiverControl, type SenderControl } from "./protocol.ts";

export const HIGH_WATER = 1024 * 1024;
export const LOW_WATER = 256 * 1024;
export const MAX_READS = 32;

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
	serve(id: number, source: ByteSource, size: number): void;
	handle(message: Extract<ReceiverControl, { t: "read" | "cancel" }>): void;
	close(): void;
}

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
