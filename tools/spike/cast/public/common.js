// Shared code of the Cast spike pages (U4-01, docs/decisions/cast.md).
// Throw-away: not shipped, nothing in apps/web imports it.
//
// - a log panel that also keeps the entries for "Copy results";
// - the environment and a codec matrix (canPlayType, MSE, Cast canDisplayType);
// - the bridge between a page and the spike service worker (sw.js): the
//   worker serves /spike-stream/<key>/<name> with ranges and asks the page
//   for the bytes, like apps/web/src/lib/stream/ (sw.ts + bridge.ts);
// - the byte protocol over a WebRTC data channel (receiver reads, sender
//   answers) and the signalling (Cast custom namespace or, for a test on
//   one machine, a BroadcastChannel).
//
// Logs and reports carry sizes, types and timings: no file names, no
// addresses (candidate types only).

/** The spike's custom Cast namespace (signalling, reports). */
export const NAMESPACE = "urn:x-cast:dev.magnet-stream.spike";
/** Payload of one binary data-channel message (plus a 4-byte read id): below 64 KiB, which every stack takes. */
export const CHUNK = 60 * 1024;
/** Longest read answered at once. */
export const MAX_READ = 4 * 1024 * 1024;
/** A read over the data channel unanswered this long fails (the spike's sender reads a local file: it is never this slow). */
export const READ_TIMEOUT_MS = 30_000;
const SW_PREFIX = "/spike-stream/";
const APP_ID = /^[0-9A-F]{8}$/;
const APP_ID_KEY = "cast-spike-app-id";

// ---------------------------------------------------------------- log

export function createLog(panel) {
	const t0 = performance.now();
	const entries = [];
	function line(text, data) {
		const ms = Math.round(performance.now() - t0);
		entries.push(data === undefined ? { ms, text } : { ms, text, data });
		console.log(`[cast-spike] ${text}`, data ?? "");
		if (!panel) return;
		const row = document.createElement("div");
		row.textContent = `${(ms / 1000).toFixed(1).padStart(7)} s  ${text}${data === undefined ? "" : " " + JSON.stringify(data)}`;
		panel.prepend(row);
		while (panel.childElementCount > 300) panel.lastElementChild?.remove();
	}
	return { line, entries };
}

export function errorText(e) {
	if (e && typeof e === "object" && "name" in e && "message" in e) return `${e.name}: ${e.message}`;
	return String(e);
}

export function parseJson(text) {
	try {
		const value = JSON.parse(text);
		return value && typeof value === "object" && !Array.isArray(value) ? value : null;
	} catch {
		return null;
	}
}

export const isCount = (v) => Number.isSafeInteger(v) && v >= 0;

export const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

export function once(target, type, timeoutMs = 0) {
	return new Promise((ok, fail) => {
		const timer = timeoutMs > 0 ? setTimeout(() => fail(new Error(`no ${type} within ${timeoutMs} ms`)), timeoutMs) : undefined;
		target.addEventListener(type, (e) => {
			clearTimeout(timer);
			ok(e);
		}, { once: true });
	});
}

/** "Copy results": clipboard, plus the JSON in `out` (a <textarea>) to copy by hand. */
export function copyResults(results, out) {
	const text = JSON.stringify(results, null, 2);
	if (out) out.value = text;
	navigator.clipboard?.writeText(text).catch(() => {});
}

// ---------------------------------------------------------------- environment

export function environment() {
	return {
		userAgent: navigator.userAgent,
		crossOriginIsolated: globalThis.crossOriginIsolated === true,
		secureContext: globalThis.isSecureContext === true,
		isolationParam: new URLSearchParams(location.search).get("isolation") ?? "on",
		remotePlaybackApi: "remote" in HTMLMediaElement.prototype,
		presentationApi: "presentation" in navigator,
		serviceWorker: "serviceWorker" in navigator,
		mediaSource: "MediaSource" in globalThis,
		webrtc: "RTCPeerConnection" in globalThis,
		sharedArrayBuffer: typeof SharedArrayBuffer === "function",
	};
}

/** The rows of the codec matrix (docs/decisions/cast.md › Codec matrix). */
export const TYPE_MATRIX = [
	["H.264 High 3.1 + AAC (MP4)", 'video/mp4; codecs="avc1.64001f, mp4a.40.2"'],
	["H.264 High 4.1 (MP4)", 'video/mp4; codecs="avc1.640029"'],
	["H.264 High 5.1 (MP4)", 'video/mp4; codecs="avc1.640033"'],
	["VP8 + Vorbis (WebM)", 'video/webm; codecs="vp8, vorbis"'],
	["VP9 + Opus (WebM)", 'video/webm; codecs="vp9, opus"'],
	["VP9 profile 2 10-bit (WebM)", 'video/webm; codecs="vp09.02.40.10"'],
	["HEVC Main 3.1 (MP4, hvc1)", 'video/mp4; codecs="hvc1.1.6.L93.B0"'],
	["HEVC Main10 5.1 (MP4, hvc1)", 'video/mp4; codecs="hvc1.2.4.L153.B0"'],
	["HEVC Main 4.0 (MP4, hev1)", 'video/mp4; codecs="hev1.1.6.L120.90"'],
	["AV1 Main 8-bit (MP4)", 'video/mp4; codecs="av01.0.08M.08"'],
	["Matroska, H.264 + AAC", 'video/x-matroska; codecs="avc1.64001f, mp4a.40.2"'],
	["Matroska (no codecs)", "video/x-matroska"],
	["AAC-LC (MP4 audio)", 'audio/mp4; codecs="mp4a.40.2"'],
	["AC-3 (MP4 audio)", 'audio/mp4; codecs="ac-3"'],
	["E-AC-3 (MP4 audio)", 'audio/mp4; codecs="ec-3"'],
	["MP3", "audio/mpeg"],
	["Opus (WebM audio)", 'audio/webm; codecs="opus"'],
	["FLAC", "audio/flac"],
];

/** canPlayType, MediaSource.isTypeSupported and (on a Cast device) canDisplayType for every row. */
export function codecMatrix(canDisplay) {
	const video = document.createElement("video");
	return TYPE_MATRIX.map(([label, type]) => ({
		label,
		type,
		canPlayType: video.canPlayType(type) || "no",
		mse: typeof MediaSource === "function" ? MediaSource.isTypeSupported(type) : false,
		...(canDisplay ? { canDisplayType: canDisplay(type) } : {}),
	}));
}

/** MIME type with codecs for a file, from its extension (editable on the pages). */
export function guessType(name) {
	const ext = extension(name);
	if (ext === "webm") return 'video/webm; codecs="vp9, opus"';
	if (ext === "mkv") return 'video/x-matroska; codecs="avc1.64001f, mp4a.40.2"';
	return 'video/mp4; codecs="avc1.64001f, mp4a.40.2"';
}

export function extension(name) {
	const dot = name.lastIndexOf(".");
	return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** The duration a local <video> reads from a file (NaN if it can't). */
export async function probeDuration(file) {
	const video = document.createElement("video");
	video.preload = "metadata";
	video.muted = true;
	const url = URL.createObjectURL(file);
	try {
		video.src = url;
		await Promise.race([once(video, "loadedmetadata"), once(video, "error"), sleep(5000)]);
		return Number.isFinite(video.duration) ? video.duration : NaN;
	} finally {
		video.removeAttribute("src");
		video.load();
		URL.revokeObjectURL(url);
	}
}

// ---------------------------------------------------------------- Cast App ID (not secret, never in the code)

/** `?appId=` (saved for the next visits) or the saved one; 8 hex digits, else null. */
export function castAppId() {
	const asked = new URLSearchParams(location.search).get("appId");
	if (asked !== null) {
		const id = asked.trim().toUpperCase();
		if (!APP_ID.test(id)) return null;
		localStorage.setItem(APP_ID_KEY, id);
		return id;
	}
	const saved = localStorage.getItem(APP_ID_KEY);
	return saved && APP_ID.test(saved) ? saved : null;
}

// ---------------------------------------------------------------- byte sources

export function fileSource(file) {
	return {
		size: file.size,
		read: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
	};
}

function exactBuffer(bytes) {
	return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
}

// ---------------------------------------------------------------- service worker bridge

/** Registers sw.js and waits until it controls the page. */
export async function serviceWorkerReady(timeoutMs = 8000) {
	if (!("serviceWorker" in navigator)) throw new Error("no navigator.serviceWorker (insecure context, or not supported here)");
	await navigator.serviceWorker.register("/sw.js", { scope: "/" });
	if (navigator.serviceWorker.controller) return;
	await once(navigator.serviceWorker, "controllerchange", timeoutMs);
}

const served = new Map();
let bridging = false;

/** The worker's requests for `key` are answered from `source` (`onRead(offset, length)` per read). */
export function serveToWorker(key, source, type, onRead) {
	served.set(key, { source, type, onRead });
	if (bridging) return;
	bridging = true;
	navigator.serviceWorker.addEventListener("message", (event) => {
		const m = event.data;
		const port = event.ports[0];
		if (!m || m.t !== "open" || typeof m.key !== "string" || !port) return;
		const entry = served.get(m.key);
		if (!entry) {
			port.postMessage({ t: "missing" });
			return;
		}
		port.onmessage = (e) => {
			const r = e.data;
			if (r && r.t === "close") {
				port.close();
				return;
			}
			if (!r || r.t !== "read" || !isCount(r.id) || !isCount(r.offset) || !isCount(r.length)) return;
			const length = Math.min(r.length, MAX_READ);
			entry.onRead?.(r.offset, length);
			entry.source.read(r.offset, length).then(
				(bytes) => {
					const buffer = exactBuffer(bytes);
					port.postMessage({ t: "data", id: r.id, bytes: buffer }, [buffer]);
				},
				(err) => port.postMessage({ t: "error", id: r.id, message: errorText(err) }),
			);
		};
		port.postMessage({ t: "head", size: entry.source.size, type: entry.type });
	});
	navigator.serviceWorker.startMessages();
}

export function streamUrl(key, ext) {
	return `${SW_PREFIX}${key}/media${ext ? "." + ext : ""}`;
}

// ---------------------------------------------------------------- signalling

/** Sender ↔ receiver in two tabs of one browser (`?loopback=1`): no Cast device involved. */
export function loopbackSignal(side) {
	const channel = new BroadcastChannel("cast-spike-loopback");
	const listeners = new Set();
	channel.onmessage = (event) => {
		const m = event.data;
		if (m && m.to === side && m.msg && typeof m.msg === "object") for (const l of listeners) l(m.msg);
	};
	return {
		send: (msg) => channel.postMessage({ to: side === "sender" ? "receiver" : "sender", msg }),
		on: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

// ---------------------------------------------------------------- WebRTC

export function iceServers(kind) {
	return kind === "stun" ? [{ urls: "stun:stun.l.google.com:19302" }] : [];
}

/** Candidate type, protocol and whether the address is an mDNS name; never the address. */
function describeCandidate(c) {
	// RTCIceCandidate has `type`; a stats entry has `candidateType` (its `type` is "local-candidate").
	return { type: c.candidateType ?? c.type ?? null, protocol: c.protocol ?? null, mdns: typeof c.address === "string" ? c.address.endsWith(".local") : null };
}

function wire(pc, signal, log) {
	const early = [];
	pc.addEventListener("icecandidate", (e) => {
		if (!e.candidate) return;
		log(`local candidate ${JSON.stringify(describeCandidate(e.candidate))}`);
		signal.send({ t: "cand", c: e.candidate.toJSON() });
	});
	pc.addEventListener("connectionstatechange", () => log(`peer connection: ${pc.connectionState}`));
	pc.addEventListener("iceconnectionstatechange", () => log(`ICE: ${pc.iceConnectionState}`));
	const add = (c) => pc.addIceCandidate(c).catch((e) => log(`addIceCandidate: ${errorText(e)}`));
	const off = signal.on((m) => {
		if (m.t === "answer" && typeof m.sdp === "string" && pc.signalingState === "have-local-offer") {
			pc.setRemoteDescription({ type: "answer", sdp: m.sdp }).then(() => early.splice(0).forEach(add), (e) => log(`setRemoteDescription: ${errorText(e)}`));
		} else if (m.t === "cand" && m.c && typeof m.c.candidate === "string") {
			log(`remote candidate ${JSON.stringify(describeCandidate(m.c))}`);
			if (pc.remoteDescription) void add(m.c);
			else early.push(m.c);
		}
	});
	return {
		remoteSet: () => early.splice(0).forEach(add),
		dispose: off,
	};
}

function opened(dc, timeoutMs) {
	if (dc.readyState === "open") return Promise.resolve();
	return new Promise((ok, fail) => {
		const timer = setTimeout(() => fail(new Error(`data channel not open after ${timeoutMs} ms (ICE could not connect?)`)), timeoutMs);
		dc.addEventListener("open", () => {
			clearTimeout(timer);
			ok();
		}, { once: true });
		dc.addEventListener("close", () => {
			clearTimeout(timer);
			fail(new Error("data channel closed before it opened"));
		}, { once: true });
	});
}

/** Sender: offers a data channel "bytes"; resolves once it is open. */
export async function connectAsSender(signal, ice, log, timeoutMs = 20000) {
	const pc = new RTCPeerConnection({ iceServers: iceServers(ice) });
	const dc = pc.createDataChannel("bytes", { ordered: true });
	const wiring = wire(pc, signal, log);
	const offer = await pc.createOffer();
	await pc.setLocalDescription(offer);
	signal.send({ t: "offer", sdp: offer.sdp, ice });
	try {
		await opened(dc, timeoutMs);
	} catch (e) {
		wiring.dispose();
		pc.close();
		throw e;
	}
	return { pc, dc, dispose: wiring.dispose };
}

/** Receiver: answers `offer`; resolves with the data channel once open. */
export async function connectAsReceiver(signal, offer, log, timeoutMs = 20000) {
	const pc = new RTCPeerConnection({ iceServers: iceServers(offer.ice) });
	const channel = once(pc, "datachannel").then((e) => e.channel);
	const wiring = wire(pc, signal, log);
	await pc.setRemoteDescription({ type: "offer", sdp: offer.sdp });
	wiring.remoteSet();
	const answer = await pc.createAnswer();
	await pc.setLocalDescription(answer);
	signal.send({ t: "answer", sdp: answer.sdp });
	const dc = await Promise.race([channel, sleep(timeoutMs).then(() => null)]);
	if (!dc) {
		wiring.dispose();
		pc.close();
		throw new Error(`no data channel after ${timeoutMs} ms (ICE could not connect?)`);
	}
	await opened(dc, timeoutMs);
	return { pc, dc, dispose: wiring.dispose };
}

/** The candidate pair in use: types (host / srflx / prflx / relay), mDNS or not, RTT. */
export async function selectedPair(pc) {
	const stats = await pc.getStats();
	let pairId = null;
	stats.forEach((s) => {
		if (s.type === "transport" && s.selectedCandidatePairId) pairId = s.selectedCandidatePairId;
	});
	let pair = pairId ? stats.get(pairId) : null;
	if (!pair) stats.forEach((s) => {
		if (!pair && s.type === "candidate-pair" && s.state === "succeeded" && s.nominated) pair = s;
	});
	if (!pair) return null;
	const local = stats.get(pair.localCandidateId);
	const remote = stats.get(pair.remoteCandidateId);
	return {
		local: local ? describeCandidate(local) : null,
		remote: remote ? describeCandidate(remote) : null,
		rttMs: typeof pair.currentRoundTripTime === "number" ? Math.round(pair.currentRoundTripTime * 1000) : null,
	};
}

// ---------------------------------------------------------------- byte protocol over the data channel
//
// receiver → sender  {"t":"read","id","offset","length"}   (text)
// sender → receiver  {"t":"reply","id","length"}            (text; length ≤ asked, 0 at the end)
//                    [u32 id][≤ CHUNK bytes] …              (binary, in order)
//                    {"t":"error","id","message"}           (text)
// Every other text message is a control message of the page.

/** Sender: answers the receiver's reads from `source`; other messages go to `onControl`. */
export function serveReads(dc, source, onControl, stats) {
	dc.binaryType = "arraybuffer";
	dc.bufferedAmountLowThreshold = 1 << 20;
	const queue = [];
	let busy = false;
	dc.addEventListener("message", (event) => {
		if (typeof event.data !== "string") return;
		const m = parseJson(event.data);
		if (!m) return;
		if (m.t === "read") {
			if (isCount(m.id) && isCount(m.offset) && isCount(m.length)) {
				queue.push(m);
				void pump();
			}
			return;
		}
		if (m.t === "cancel") {
			const i = queue.findIndex((q) => q.id === m.id);
			if (i >= 0) queue.splice(i, 1);
			return;
		}
		onControl(m);
	});
	async function pump() {
		if (busy) return;
		busy = true;
		try {
			while (queue.length > 0 && dc.readyState === "open") {
				const r = queue.shift();
				try {
					await serveOne(r);
				} catch (e) {
					if (dc.readyState === "open") dc.send(JSON.stringify({ t: "error", id: r.id, message: errorText(e) }));
				}
			}
		} finally {
			busy = false;
		}
	}
	async function serveOne(r) {
		const length = Math.max(0, Math.min(r.length, MAX_READ, source.size - r.offset));
		dc.send(JSON.stringify({ t: "reply", id: r.id, length }));
		let at = 0;
		while (at < length) {
			const block = await source.read(r.offset + at, Math.min(1 << 20, length - at));
			if (block.length === 0) throw new Error("short read");
			for (let i = 0; i < block.length; i += CHUNK) {
				const part = block.subarray(i, Math.min(i + CHUNK, block.length));
				const message = new Uint8Array(4 + part.length);
				new DataView(message.buffer).setUint32(0, r.id);
				message.set(part, 4);
				if (dc.bufferedAmount > 8 << 20) await drained(dc);
				if (dc.readyState !== "open") return;
				dc.send(message);
				stats.bytes += part.length;
			}
			at += block.length;
		}
	}
}

function drained(dc) {
	return new Promise((ok) => {
		const done = () => {
			dc.removeEventListener("bufferedamountlow", done);
			dc.removeEventListener("close", done);
			ok();
		};
		dc.addEventListener("bufferedamountlow", done);
		dc.addEventListener("close", done);
	});
}

/** Receiver: `read(offset, length)` over the data channel; other messages go to `onControl`. */
export function createReader(dc, onControl) {
	dc.binaryType = "arraybuffer";
	let nextId = 1;
	const pending = new Map();
	const stats = { bytes: 0 };
	const finish = (id) => {
		const p = pending.get(id);
		pending.delete(id);
		p?.resolve(p.buf);
	};
	dc.addEventListener("message", (event) => {
		if (typeof event.data === "string") {
			const m = parseJson(event.data);
			if (!m) return;
			if (m.t === "reply" && isCount(m.id) && isCount(m.length)) {
				const p = pending.get(m.id);
				if (!p) return;
				if (m.length > p.length) {
					pending.delete(m.id);
					p.reject(new Error("reply longer than the read"));
					return;
				}
				p.buf = new Uint8Array(m.length);
				if (m.length === 0) finish(m.id);
				return;
			}
			if (m.t === "error" && isCount(m.id)) {
				const p = pending.get(m.id);
				pending.delete(m.id);
				p?.reject(new Error(`sender: ${String(m.message)}`));
				return;
			}
			onControl(m);
			return;
		}
		const data = event.data;
		if (!(data instanceof ArrayBuffer) || data.byteLength < 4) return;
		const id = new DataView(data).getUint32(0);
		stats.bytes += data.byteLength - 4;
		const p = pending.get(id);
		if (!p || !p.buf) return;
		const part = new Uint8Array(data, 4);
		if (p.got + part.length > p.buf.length) {
			pending.delete(id);
			p.reject(new Error("more bytes than announced"));
			return;
		}
		p.buf.set(part, p.got);
		p.got += part.length;
		if (p.got === p.buf.length) finish(id);
	});
	dc.addEventListener("close", () => {
		for (const p of pending.values()) p.reject(new Error("data channel closed"));
		pending.clear();
	});
	return {
		stats,
		read(offset, length) {
			if (dc.readyState !== "open") return Promise.reject(new Error(`data channel ${dc.readyState}`));
			const id = nextId++;
			return new Promise((resolve, reject) => {
				// Fails instead of hanging (the service worker's response would stall silently).
				const timer = setTimeout(() => {
					if (!pending.delete(id)) return;
					if (dc.readyState === "open") dc.send(JSON.stringify({ t: "cancel", id }));
					reject(new Error(`read timed out after ${READ_TIMEOUT_MS / 1000} s`));
				}, READ_TIMEOUT_MS);
				pending.set(id, {
					resolve: (bytes) => {
						clearTimeout(timer);
						resolve(bytes);
					},
					reject: (e) => {
						clearTimeout(timer);
						reject(e);
					},
					length,
					buf: null,
					got: 0,
				});
				dc.send(JSON.stringify({ t: "read", id, offset, length }));
			});
		},
		send(m) {
			if (dc.readyState === "open") dc.send(JSON.stringify(m));
		},
	};
}
