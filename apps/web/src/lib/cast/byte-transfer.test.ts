// Range serving end to end, without a browser: the site's streaming
// service worker logic (stream/serve.ts, as the receiver's worker runs it)
// → the receiver's byte client → a fake data channel → the sender's byte
// server → the page's ByteSource.

import { describe, expect, it } from "vitest";
import type { ByteSource } from "../player/source";
import { serveStream, type FileLink } from "../stream/serve";
import { AHEAD, createByteClient, MAX_SEGMENTS, SEGMENT } from "./byte-client";
import { createByteServer, HIGH_WATER, MAX_READS, type ByteChannel } from "./byte-server";
import { encode, MAX_FRAME_PAYLOAD, MAX_READ, parseFrame, parseReceiverControl, parseSenderControl } from "./protocol";
import { channelPair, memorySource, testBytes, type FakeChannel } from "./test-fakes";

const TOKEN = "ab".repeat(20);
const URL_PATH = `/stream/${TOKEN}/1`;

/** The sender and the receiver over one fake channel; `link()` is what the worker gets from the page (bridge.ts). */
function rig(bytes: Uint8Array, source: ByteSource = memorySource(bytes), options: { rate?: number; loadId?: number } = {}) {
	const [senderCh, receiverCh] = channelPair();
	if (options.rate) senderCh.rate = options.rate;
	const server = createByteServer(senderCh as unknown as ByteChannel, MAX_FRAME_PAYLOAD);
	server.serve(1, source, bytes.length);
	let readId = 0;
	const client = createByteClient(options.loadId ?? 1, bytes.length, (m) => receiverCh.readyState === "open" && receiverCh.send(encode(m)), () => ++readId);
	const fromReceiver: unknown[] = [];
	senderCh.addEventListener("message", (e: { data: unknown }) => {
		if (typeof e.data !== "string") return;
		const m = parseReceiverControl(e.data);
		fromReceiver.push(m);
		if (m?.t === "read" || m?.t === "cancel") server.handle(m);
	});
	const fails: number[] = [];
	receiverCh.addEventListener("message", (e: { data: unknown }) => {
		if (typeof e.data === "string") {
			const m = parseSenderControl(e.data);
			if (m?.t === "reply") client.onReply(m.r, m.length);
			if (m?.t === "fail") {
				fails.push(m.r);
				client.onFail(m.r);
			}
			return;
		}
		const frame = parseFrame(e.data);
		if (frame) client.onFrame(frame.r, frame.payload);
	});
	/** A FileLink as stream/bridge.ts + sw.ts make it: reads into a buffer, aborted on close. */
	const link = (): FileLink & { closed: boolean } => {
		const controller = new AbortController();
		const l = {
			size: bytes.length,
			name: "video.mp4",
			closed: false,
			async read(offset: number, length: number) {
				const into = new Uint8Array(Math.min(length, 1024 * 1024));
				const n = await client.source.read(offset, into, controller.signal);
				return into.slice(0, n);
			},
			close() {
				l.closed = true;
				controller.abort();
			},
		};
		return l;
	};
	const get = (headers: Record<string, string> = {}, method = "GET") => serveStream(new Request(`http://localhost${URL_PATH}`, { method, headers }), "/", async () => link());
	const reads = () => fromReceiver.filter((m): m is { t: "read"; offset: number; length: number } => (m as { t?: string })?.t === "read");
	return { senderCh, receiverCh, server, client, get, link, reads, fromReceiver, fails };
}

const body = async (res: Response) => new Uint8Array(await res.arrayBuffer());

/** A source whose reads at or past `from` wait until `release()` (a piece not downloaded yet). */
function gatedSource(bytes: Uint8Array, from: number) {
	const inner = memorySource(bytes);
	let open: () => void = () => {};
	const gate = new Promise<void>((resolve) => (open = resolve));
	const state = { waiting: 0, aborted: 0 };
	const source: ByteSource = {
		size: inner.size,
		async read(offset, into, signal) {
			if (offset >= from) {
				state.waiting++;
				await new Promise<void>((resolve, reject) => {
					void gate.then(resolve);
					signal?.addEventListener("abort", () => {
						state.aborted++;
						reject(new DOMException("aborted", "AbortError"));
					});
				});
			}
			return inner.read(offset, into, signal);
		},
	};
	return { source, state, release: () => open() };
}

describe("range serving over the data channel", () => {
	const FILE = testBytes(3 * SEGMENT + 12_345);

	it("bytes=0-: 206 with the whole file, bytes identical", async () => {
		const r = rig(FILE);
		const res = await r.get({ Range: "bytes=0-" });
		expect(res.status).toBe(206);
		expect(res.headers.get("Content-Range")).toBe(`bytes 0-${FILE.length - 1}/${FILE.length}`);
		expect(res.headers.get("Content-Length")).toBe(String(FILE.length));
		expect(res.headers.get("Accept-Ranges")).toBe("bytes");
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await body(res)).toEqual(FILE);
		// Aligned segments, each asked once.
		const offsets = r.reads().map((m) => m.offset);
		expect(offsets.every((o) => o % SEGMENT === 0)).toBe(true);
		expect(new Set(offsets).size).toBe(offsets.length);
	});

	it("no Range: 200 with the size", async () => {
		const r = rig(FILE);
		const res = await r.get();
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Length")).toBe(String(FILE.length));
		expect(await body(res)).toEqual(FILE);
	});

	it("bytes=N-M: the slice, across segment boundaries", async () => {
		const r = rig(FILE);
		const start = SEGMENT - 100;
		const end = 2 * SEGMENT + 50;
		const res = await r.get({ Range: `bytes=${start}-${end}` });
		expect(res.status).toBe(206);
		expect(res.headers.get("Content-Range")).toBe(`bytes ${start}-${end}/${FILE.length}`);
		expect(await body(res)).toEqual(FILE.slice(start, end + 1));
		expect(r.reads()[0].offset).toBe(0);
	});

	it("bytes=-N (suffix): the last N bytes, as a demuxer reads a moov at the end", async () => {
		const r = rig(FILE);
		const res = await r.get({ Range: "bytes=-70000" });
		expect(res.status).toBe(206);
		expect(res.headers.get("Content-Range")).toBe(`bytes ${FILE.length - 70_000}-${FILE.length - 1}/${FILE.length}`);
		expect(await body(res)).toEqual(FILE.slice(FILE.length - 70_000));
		// The last (short) segment is asked with its exact length.
		const last = r.reads().find((m) => m.offset === 3 * SEGMENT);
		expect(last?.length).toBe(12_345);
	});

	it("open-ended range near the end: bytes=N- with the moov's offset", async () => {
		const r = rig(FILE);
		const at = FILE.length - 5_000;
		const res = await r.get({ Range: `bytes=${at}-` });
		expect(res.status).toBe(206);
		expect(await body(res)).toEqual(FILE.slice(at));
	});

	it("past the end: 416, nothing asked on the wire", async () => {
		const r = rig(FILE);
		const res = await r.get({ Range: `bytes=${FILE.length}-` });
		expect(res.status).toBe(416);
		expect(res.headers.get("Content-Range")).toBe(`bytes */${FILE.length}`);
		expect(r.reads()).toEqual([]);
	});

	it("HEAD-like probes: headers only, nothing asked on the wire", async () => {
		const r = rig(FILE);
		const full = await r.get({}, "HEAD");
		expect(full.status).toBe(200);
		expect(full.headers.get("Content-Length")).toBe(String(FILE.length));
		const part = await r.get({ Range: "bytes=100-" }, "HEAD");
		expect(part.status).toBe(206);
		expect(part.headers.get("Content-Range")).toBe(`bytes 100-${FILE.length - 1}/${FILE.length}`);
		expect(await part.arrayBuffer()).toHaveProperty("byteLength", 0);
		expect(r.reads()).toEqual([]);
	});

	it("concurrent ranges (the head and the tail at once) both arrive whole", async () => {
		const r = rig(FILE);
		const [head, tail] = await Promise.all([r.get({ Range: "bytes=0-" }), r.get({ Range: "bytes=-70000" })]);
		const [h, t] = await Promise.all([body(head), body(tail)]);
		expect(h).toEqual(FILE);
		expect(t).toEqual(FILE.slice(FILE.length - 70_000));
	});

	it("a range the browser drops (a seek) cancels its reads on the wire and aborts the page's read", async () => {
		const gated = gatedSource(FILE, 2 * SEGMENT);
		const r = rig(FILE, gated.source);
		const res = await r.get({ Range: `bytes=${2 * SEGMENT}-` });
		const reader = res.body!.getReader();
		const first = reader.read();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(gated.state.waiting).toBeGreaterThan(0);
		await reader.cancel();
		await first.catch(() => {});
		await new Promise((resolve) => setTimeout(resolve, 20));
		const cancels = r.fromReceiver.filter((m) => (m as { t?: string })?.t === "cancel");
		expect(cancels.length).toBeGreaterThan(0);
		expect(gated.state.aborted).toBeGreaterThan(0);
		expect(r.client.inFlight).toBe(0);
		// Released later: nothing more goes on the wire for the cancelled reads.
		gated.release();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(r.client.inFlight).toBe(0);
	});

	it("a read waiting for a missing piece does not hold another range back", async () => {
		const gated = gatedSource(FILE, 3 * SEGMENT);
		const r = rig(FILE, gated.source);
		const tail = r.get({ Range: `bytes=${3 * SEGMENT}-` });
		await new Promise((resolve) => setTimeout(resolve, 10));
		const head = await r.get({ Range: `bytes=0-${SEGMENT - 1}` });
		expect(await body(head)).toEqual(FILE.slice(0, SEGMENT));
		gated.release();
		expect(await body(await tail)).toEqual(FILE.slice(3 * SEGMENT));
	});
});

describe("flow control and bounds", () => {
	it("keeps the channel's queue under HIGH_WATER (+ one frame) on a slow link", async () => {
		const file = testBytes(6 * 1024 * 1024);
		const r = rig(file, memorySource(file), { rate: 128 * 1024 });
		const res = await r.get({ Range: "bytes=0-" });
		const reader = res.body!.getReader();
		let got = 0;
		let maxInFlight = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			got += value.length;
			maxInFlight = Math.max(maxInFlight, r.client.inFlight);
		}
		expect(got).toBe(file.length);
		expect(r.senderCh.maxBuffered).toBeLessThanOrEqual(HIGH_WATER + MAX_FRAME_PAYLOAD + 4 + 1024);
		expect(r.senderCh.maxBuffered).toBeGreaterThan(HIGH_WATER / 2);
		// One range: the segment being read plus AHEAD prefetches.
		expect(maxInFlight).toBeLessThanOrEqual(1 + AHEAD);
	});

	it("never keeps more than MAX_SEGMENTS segments on the receiver", async () => {
		const file = testBytes(60 * SEGMENT);
		const r = rig(file);
		// Scattered reads, as a seeking demuxer makes them: each one asks its segment and AHEAD more.
		for (let i = 0; i < 60; i += 3) {
			const into = new Uint8Array(1000);
			await r.client.source.read(i * SEGMENT + 7, into);
			expect([...into]).toEqual([...file.slice(i * SEGMENT + 7, i * SEGMENT + 1007)]);
			expect(r.client.segments).toBeLessThanOrEqual(MAX_SEGMENTS);
		}
		expect(r.reads().length).toBeGreaterThan(MAX_SEGMENTS * 2);
	});

	it("many 1 MiB reads over a slow channel: the queue stays under HIGH_WATER, every byte arrives", async () => {
		const file = testBytes(8 * MAX_READ);
		const [senderCh, receiverCh] = channelPair();
		senderCh.rate = 96 * 1024;
		const server = createByteServer(senderCh as unknown as ByteChannel, MAX_FRAME_PAYLOAD);
		server.serve(1, memorySource(file), file.length);
		const got = new Map<number, number>();
		receiverCh.addEventListener("message", (e: { data: unknown }) => {
			const frame = parseFrame(e.data);
			if (frame) got.set(frame.r, (got.get(frame.r) ?? 0) + frame.payload.length);
		});
		for (let i = 0; i < 8; i++) server.handle({ t: "read", id: 1, r: i + 1, offset: i * MAX_READ, length: MAX_READ });
		for (let t = 0; t < 2_000 && [...got.values()].reduce((a, b) => a + b, 0) < file.length; t++) await new Promise((resolve) => setTimeout(resolve, 0));
		expect([...got.values()].reduce((a, b) => a + b, 0)).toBe(file.length);
		expect(senderCh.maxBuffered).toBeLessThanOrEqual(HIGH_WATER + MAX_FRAME_PAYLOAD + 4 + 1024);
		server.close();
	});

	it("frames queued for a read that is cancelled are never sent", async () => {
		const file = testBytes(4 * MAX_READ);
		const [senderCh] = channelPair();
		senderCh.held = true; // nothing drains: the channel fills to HIGH_WATER, then frames queue in the server
		// Frames as the server hands them to the channel, by read id.
		const handed = new Map<number, number>();
		const send = senderCh.send.bind(senderCh);
		senderCh.send = (data: string | ArrayBufferView) => {
			if (typeof data !== "string") {
				const r = new DataView(data.buffer, data.byteOffset).getUint32(0);
				handed.set(r, (handed.get(r) ?? 0) + 1);
			}
			send(data);
		};
		const server = createByteServer(senderCh as unknown as ByteChannel, MAX_FRAME_PAYLOAD);
		server.serve(1, memorySource(file), file.length);
		server.handle({ t: "read", id: 1, r: 1, offset: 0, length: MAX_READ });
		server.handle({ t: "read", id: 1, r: 2, offset: 2 * MAX_READ, length: MAX_READ });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(senderCh.bufferedAmount).toBeGreaterThan(HIGH_WATER);
		const atCancel = handed.get(2) ?? 0;
		expect(atCancel).toBeLessThan(MAX_READ / MAX_FRAME_PAYLOAD);
		server.handle({ t: "cancel", r: 2 });
		senderCh.release();
		await new Promise((resolve) => setTimeout(resolve, 100));
		// Read 1 went out whole; read 2's queued frame was dropped, nothing more of it followed.
		expect(handed.get(1)).toBe(MAX_READ / MAX_FRAME_PAYLOAD);
		expect(handed.get(2) ?? 0).toBe(atCancel);
		server.close();
	});

	it("answers a read past the end of the file with what there is, announced exactly", async () => {
		const file = testBytes(10_000);
		const [senderCh, receiverCh] = channelPair();
		const server = createByteServer(senderCh as unknown as ByteChannel);
		server.serve(1, memorySource(file), file.length);
		const texts: { t: string; r: number; length?: number }[] = [];
		let bytes = 0;
		receiverCh.addEventListener("message", (e: { data: unknown }) => {
			if (typeof e.data === "string") texts.push(JSON.parse(e.data));
			else bytes += parseFrame(e.data)!.payload.length;
		});
		server.handle({ t: "read", id: 1, r: 1, offset: 9_900, length: 4_096 });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(texts).toEqual([{ t: "reply", r: 1, length: 100 }]);
		expect(bytes).toBe(100);
		server.close();
	});

	it("a source that comes back short or with too much fails the read", async () => {
		for (const n of [0, 70_000, -1, 1.5]) {
			const [senderCh, receiverCh] = channelPair();
			const server = createByteServer(senderCh as unknown as ByteChannel);
			server.serve(1, { size: async () => 1_000_000, read: async () => n }, 1_000_000);
			const texts: { t: string }[] = [];
			receiverCh.addEventListener("message", (e: { data: unknown }) => typeof e.data === "string" && texts.push(JSON.parse(e.data)));
			server.handle({ t: "read", id: 1, r: 1, offset: 0, length: 1_000 });
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(texts.map((m) => m.t), String(n)).toEqual(["reply", "fail"]);
			server.close();
		}
	});

	it("a duplicate read id is refused, the first read goes on", async () => {
		const file = testBytes(1000);
		const gated = gatedSource(file, 0);
		const [senderCh, receiverCh] = channelPair();
		const server = createByteServer(senderCh as unknown as ByteChannel);
		server.serve(1, gated.source, file.length);
		const texts: { t: string; r: number }[] = [];
		let bytes = 0;
		receiverCh.addEventListener("message", (e: { data: unknown }) => {
			if (typeof e.data === "string") texts.push(JSON.parse(e.data));
			else bytes += parseFrame(e.data)!.payload.length;
		});
		server.handle({ t: "read", id: 1, r: 5, offset: 0, length: 1000 });
		server.handle({ t: "read", id: 1, r: 5, offset: 500, length: 10 });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(texts).toEqual([{ t: "reply", r: 5, length: 1000 }, { t: "fail", r: 5 }]);
		gated.release();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(bytes).toBe(1000);
		expect(gated.state.aborted).toBe(0);
		server.close();
	});

	it("the sender refuses reads of another load, past the end, too long or too many", async () => {
		const file = testBytes(1000);
		const gated = gatedSource(file, 0);
		const [senderCh, receiverCh] = channelPair();
		const server = createByteServer(senderCh as unknown as ByteChannel);
		server.serve(5, gated.source, file.length);
		const replies: unknown[] = [];
		receiverCh.addEventListener("message", (e: { data: unknown }) => typeof e.data === "string" && replies.push(JSON.parse(e.data)));
		server.handle({ t: "read", id: 4, r: 1, offset: 0, length: 10 });
		server.handle({ t: "read", id: 5, r: 2, offset: 1000, length: 10 });
		for (let i = 0; i < MAX_READS; i++) server.handle({ t: "read", id: 5, r: 100 + i, offset: 0, length: 10 });
		server.handle({ t: "read", id: 5, r: 999, offset: 0, length: 10 });
		server.handle({ t: "read", id: 5, r: 100, offset: 0, length: 10 }); // duplicate id
		await new Promise((resolve) => setTimeout(resolve, 10));
		const fails = replies.filter((m) => (m as { t: string }).t === "fail").map((m) => (m as { r: number }).r);
		expect(fails).toEqual([1, 2, 999, 100]);
		// A new load stops the old one's reads (their source reads are aborted).
		server.serve(6, gated.source, file.length);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(gated.state.aborted).toBe(MAX_READS);
		server.close();
	});

	it("the receiver fails a read whose reply or frames don't match what it asked", async () => {
		const sent: { t: string; r?: number; offset?: number }[] = [];
		let id = 0;
		const client = createByteClient(1, 3 * SEGMENT, (m) => sent.push(m as never), () => ++id);
		const into = new Uint8Array(10);
		const readOf = (offset: number) => sent.find((m) => m.t === "read" && m.offset === offset)!.r!;
		// A reply of another length.
		const wrongLength = client.source.read(0, into);
		expect(client.onReply(readOf(0), SEGMENT - 1)).toBe(true);
		await expect(wrongLength).rejects.toThrow("bad reply");
		expect(sent).toContainEqual({ t: "cancel", r: readOf(0) });
		// More bytes than the reply announced: the guard, not a RangeError.
		const overflow = client.source.read(SEGMENT, into);
		const r = readOf(SEGMENT);
		client.onReply(r, SEGMENT);
		expect(client.onFrame(r, new Uint8Array(SEGMENT - 10))).toBe(true);
		expect(client.onFrame(r, new Uint8Array(20))).toBe(true);
		await expect(overflow).rejects.toThrow("bad frame");
		expect(sent).toContainEqual({ t: "cancel", r });
		// A frame before its reply.
		const early = client.source.read(2 * SEGMENT, into);
		const r2 = readOf(2 * SEGMENT);
		client.onFrame(r2, new Uint8Array(5));
		await expect(early).rejects.toThrow("bad frame");
		// Frames and replies for reads never asked are not ours.
		expect(client.onFrame(4242, new Uint8Array(5))).toBe(false);
		expect(client.onReply(4242, 5)).toBe(false);
		client.close();
		await expect(client.source.read(0, into)).rejects.toThrow("closed");
	});

	it("a read completes only with exactly its bytes", async () => {
		const sent: { t: string; r?: number; offset?: number }[] = [];
		let id = 0;
		const client = createByteClient(1, 1000, (m) => sent.push(m as never), () => ++id);
		const into = new Uint8Array(2000);
		const done = client.source.read(0, into);
		const r = sent.find((m) => m.t === "read")!.r!;
		expect(sent.find((m) => m.t === "read")).toMatchObject({ offset: 0, length: 1000 }); // truncated at the file's size
		client.onReply(r, 1000);
		client.onFrame(r, testBytes(1000).subarray(0, 600));
		client.onFrame(r, testBytes(1000).subarray(600));
		expect(await done).toBe(1000);
		expect(into.subarray(0, 1000)).toEqual(testBytes(1000));
	});

	it("a failed read on the sender reaches the worker as an error", async () => {
		const file = testBytes(SEGMENT * 2);
		const broken: ByteSource = { size: async () => file.length, read: async () => Promise.reject(new Error("file closed")) };
		const r = rig(file, broken);
		const res = await r.get({ Range: "bytes=0-" });
		await expect(res.arrayBuffer()).rejects.toThrow();
		expect(r.fails.length).toBeGreaterThan(0);
	});
});

export type { FakeChannel };
