// Spike service worker (U4-01, docs/decisions/cast.md). Throw-away, not shipped.
//
// /spike-stream/<key>/<name>, GET/HEAD, one byte range: the bytes come from
// the page that asked (else any page of the origin) through a MessageChannel
// (common.js serveToWorker), 256 KiB per read, nothing read ahead of what
// the browser takes. The same shape as apps/web/src/lib/stream/sw.ts, so a
// <video> over it behaves like the site's native player: on the sender
// (A: is such a URL castable?) and on the receiver (B: the bytes arrive
// over a WebRTC data channel).

const PREFIX = "/spike-stream/";
const PIECE = 256 * 1024;
const OPEN_TIMEOUT_MS = 5000;

self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
	const url = new URL(event.request.url);
	if (url.origin !== self.location.origin || !url.pathname.startsWith(PREFIX)) return;
	const key = url.pathname.slice(PREFIX.length).split("/")[0];
	event.respondWith(serve(event.request, key, event.clientId));
});

async function serve(request, key, clientId) {
	const own = clientId ? await self.clients.get(clientId) : undefined;
	const candidates = own ? [own] : await self.clients.matchAll({ type: "window" });
	for (const client of candidates) {
		const link = await open(client, key);
		if (link) return respond(request, link);
	}
	return new Response("not found", { status: 404 });
}

function open(client, key) {
	const { port1, port2 } = new MessageChannel();
	return new Promise((resolve) => {
		const done = (link) => {
			clearTimeout(timer);
			if (!link) port1.close();
			resolve(link);
		};
		const timer = setTimeout(() => done(null), OPEN_TIMEOUT_MS);
		port1.onmessage = (event) => {
			const m = event.data;
			const ok = m && m.t === "head" && Number.isSafeInteger(m.size) && m.size >= 0;
			done(ok ? { port: port1, size: m.size, type: typeof m.type === "string" ? m.type.split(";")[0] : "application/octet-stream" } : null);
		};
		client.postMessage({ t: "open", key }, [port2]);
	});
}

function close(link) {
	try {
		link.port.postMessage({ t: "close" });
	} catch {
		// The page is gone.
	}
	link.port.close();
}

function respond(request, link) {
	const size = link.size;
	const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
	let start = 0;
	let end = size - 1;
	let status = 200;
	if (range && (range[1] !== "" || range[2] !== "")) {
		if (range[1] === "") {
			start = Math.max(0, size - Number(range[2]));
		} else {
			start = Number(range[1]);
			if (range[2] !== "") end = Math.min(end, Number(range[2]));
		}
		if (start >= size || start > end) {
			close(link);
			return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
		}
		status = 206;
	}
	const headers = {
		"content-type": link.type,
		"accept-ranges": "bytes",
		"content-length": String(end - start + 1),
		"cache-control": "no-store",
		"cross-origin-resource-policy": "same-origin",
	};
	if (status === 206) headers["content-range"] = `bytes ${start}-${end}/${size}`;
	if (request.method === "HEAD") {
		close(link);
		return new Response(null, { status, headers });
	}
	let pos = start;
	let nextId = 1;
	const pending = new Map();
	link.port.onmessage = (event) => {
		const r = event.data;
		const waiting = r && pending.get(r.id);
		if (!waiting) return;
		pending.delete(r.id);
		if (r.t === "data" && r.bytes instanceof ArrayBuffer) waiting.ok(new Uint8Array(r.bytes));
		else waiting.fail(new Error(typeof r.message === "string" ? r.message : "read failed"));
	};
	const body = new ReadableStream(
		{
			async pull(controller) {
				if (pos > end) {
					controller.close();
					close(link);
					return;
				}
				const id = nextId++;
				const bytes = await new Promise((ok, fail) => {
					pending.set(id, { ok, fail });
					link.port.postMessage({ t: "read", id, offset: pos, length: Math.min(PIECE, end - pos + 1) });
				});
				if (bytes.length === 0) {
					controller.error(new Error("short read"));
					close(link);
					return;
				}
				pos += bytes.length;
				controller.enqueue(bytes);
			},
			cancel() {
				close(link);
			},
		},
		{ highWaterMark: 0 },
	);
	return new Response(body, { status, headers });
}
