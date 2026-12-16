// Spike B, receiver side (U4-01, docs/decisions/cast.md). Throw-away, not shipped.
//
// The custom Web Receiver the Cast device loads (its URL is registered with
// the App ID). It answers the sender's WebRTC offer on the spike's custom
// namespace, then plays the file whose bytes it reads over the data channel:
// - `sw`: a service worker serves /spike-stream/r/… with ranges, so a plain
//   <video> plays any MP4/WebM and seeks by itself (the site's native path);
// - `mse`: sequential appends to MediaSource (WebM or fragmented MP4), a
//   seek outside what is appended jumps to the nearest Cluster / moof after
//   an estimate from the average bitrate.
// It reports startup, seeks, rebuffers, throughput, errors and disconnects
// back to the sender, and shows them on screen.
//
// `?loopback=1`: no Cast SDK; signalling over a BroadcastChannel with
// sender.html?loopback=1 in another tab of the same browser.

import {
	codecMatrix,
	connectAsReceiver,
	createLog,
	createReader,
	environment,
	errorText,
	isCount,
	loopbackSignal,
	NAMESPACE,
	once,
	parseJson,
	selectedPair,
	serveToWorker,
	serviceWorkerReady,
	sleep,
	streamUrl,
} from "/common.js";

const CAF_URL = "https://www.gstatic.com/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js";
const $ = (id) => document.getElementById(id);
const video = $("video");
const loopback = new URLSearchParams(location.search).get("loopback") === "1";
const log = createLog($("log"));
const results = { page: "receiver", loopback, environment: environment(), events: [] };
let signal = null;
let context = null;
let session = null;
let file = null;
let mse = null;
window.__spike = { results, log: log.entries };

const status = (text) => {
	$("status").textContent = text;
};
const round = (x) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);

function report(name, data = {}) {
	const message = { t: "event", name, ...data };
	results.events.push({ ...message, at: Math.round(performance.now()) });
	log.line(name, data);
	if (session?.dc.readyState === "open") session.dc.send(JSON.stringify(message));
	else signal?.send(message);
}

// ---------------------------------------------------------------- start: Cast receiver context or loopback

function loadScript(src) {
	return new Promise((ok, fail) => {
		const script = document.createElement("script");
		script.src = src;
		script.onload = () => ok();
		script.onerror = () => fail(new Error(`${src} did not load`));
		document.head.append(script);
	});
}

async function startCast() {
	await loadScript(CAF_URL);
	const framework = globalThis.cast?.framework;
	if (!framework) throw new Error("the CAF receiver SDK is missing after loading");
	const ctx = framework.CastReceiverContext.getInstance();
	const listeners = new Set();
	let senderId;
	ctx.addCustomMessageListener(NAMESPACE, (event) => {
		senderId = event.senderId;
		const m = typeof event.data === "string" ? parseJson(event.data) : event.data;
		if (m && typeof m === "object") for (const l of listeners) l(m);
	});
	const events = framework.system.EventType;
	ctx.addEventListener(events.SENDER_CONNECTED, () => report("sender connected", { senders: ctx.getSenders().length }));
	ctx.addEventListener(events.SENDER_DISCONNECTED, (e) => report("sender disconnected", { reason: e.reason ?? null, senders: ctx.getSenders().length }));
	ctx.addEventListener(events.STANDBY_CHANGED, (e) => report("standby changed", { isStandby: e.isStandby ?? null }));
	ctx.addEventListener(events.VISIBILITY_CHANGED, (e) => report("visibility changed", { isVisible: e.isVisible ?? null }));
	ctx.addEventListener(events.SHUTDOWN, () => log.line("shutdown"));
	const options = new framework.CastReceiverOptions();
	options.customNamespaces = { [NAMESPACE]: framework.system.MessageType.JSON };
	// No CAF media session here: keep the app open while idle, and skip the MPL/Shaka downloads.
	options.disableIdleTimeout = true;
	options.skipPlayersLoad = true;
	options.statusText = "magnet-stream Cast spike";
	ctx.start(options);
	return {
		context: ctx,
		signal: {
			send: (msg) => {
				try {
					ctx.sendCustomMessage(NAMESPACE, senderId, msg);
				} catch (e) {
					log.line(`sendCustomMessage failed: ${errorText(e)}`);
				}
			},
			on: (listener) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		},
	};
}

function hello() {
	const canDisplay = context
		? (type) => {
				const m = /^([^;]+)(?:;\s*codecs="([^"]*)")?/.exec(type);
				try {
					return Boolean(context.canDisplayType(m[1].trim(), m[2] ? m[2].replace(/\s+/g, "") : undefined));
				} catch (e) {
					return errorText(e);
				}
			}
		: undefined;
	let deviceCapabilities = null;
	try {
		deviceCapabilities = context?.getDeviceCapabilities?.() ?? null;
	} catch {
		// Not ready yet.
	}
	results.hello = { codecs: codecMatrix(canDisplay), deviceCapabilities };
	signal?.send({ t: "hello", environment: results.environment, codecs: results.hello.codecs, deviceCapabilities });
}

function onSignal(m) {
	if (m.t === "hi") hello();
	else if (m.t === "offer" && typeof m.sdp === "string") void connect(m);
	else if (m.t === "bye") {
		teardown();
		status("The sender ended the session");
	}
}

async function main() {
	if (loopback) {
		signal = loopbackSignal("receiver");
		status("Loopback receiver: waiting for sender.html?loopback=1");
	} else {
		({ context, signal } = await startCast());
		status("Cast spike receiver: waiting for a sender");
	}
	signal.on(onSignal);
	hello();
}

main().catch((e) => {
	status(`Receiver failed to start: ${errorText(e)}`);
	log.line("start failed", { error: errorText(e) });
});

// ---------------------------------------------------------------- WebRTC

function teardown() {
	mse?.stop();
	mse = null;
	session?.dispose();
	session?.pc.close();
	session = null;
}

async function connect(offer) {
	teardown();
	status("Connecting (WebRTC)…");
	const t0 = performance.now();
	try {
		const c = await connectAsReceiver(signal, { sdp: offer.sdp, ice: offer.ice === "stun" ? "stun" : "host" }, (line) => log.line(line));
		session = { ...c, reader: createReader(c.dc, onControl) };
		c.dc.addEventListener("close", () => {
			if (session?.dc !== c.dc) return;
			report("data channel closed", { time: round(video.currentTime) });
			status("Data channel closed: the sender is gone (the video plays what it has)");
		});
		c.pc.addEventListener("connectionstatechange", () => {
			if (session?.pc === c.pc && c.pc.connectionState !== "connected") report("peer connection", { state: c.pc.connectionState });
		});
		const pair = await selectedPair(c.pc);
		report("connected", { ms: Math.round(performance.now() - t0), pair });
		status("Connected: waiting for the file");
	} catch (e) {
		report("WebRTC failed", { error: errorText(e), ms: Math.round(performance.now() - t0) });
		status(`WebRTC failed: ${errorText(e)}`);
	}
}

// ---------------------------------------------------------------- control messages (data channel)

function onControl(m) {
	if (m.t === "file") void startPlayback(m);
	else if (m.t === "cmd") command(m);
	else if (m.t === "throughput" && isCount(m.bytes)) void throughput(Math.min(m.bytes, 1 << 30));
}

async function startPlayback(m) {
	// An empty file has nothing to play, and the throughput test would loop on it.
	if (!isCount(m.size) || m.size < 1 || typeof m.type !== "string" || (m.mode !== "sw" && m.mode !== "mse")) {
		report("bad file message", { size: isCount(m.size) ? m.size : null });
		return;
	}
	const reader = session?.reader;
	if (!reader) return;
	file = {
		size: m.size,
		type: m.type.slice(0, 200),
		ext: typeof m.ext === "string" ? m.ext.replace(/[^a-z0-9]/g, "").slice(0, 5) : "",
		mode: m.mode,
		duration: typeof m.duration === "number" && Number.isFinite(m.duration) && m.duration > 0 ? m.duration : null,
	};
	mse?.stop();
	mse = null;
	video.removeAttribute("src");
	video.load();
	status(`Loading (${file.mode}, ${(file.size / 1048576).toFixed(1)} MiB)…`);
	const t0 = performance.now();
	try {
		if (file.mode === "sw") {
			await serviceWorkerReady();
			serveToWorker("r", { size: file.size, read: (offset, length) => reader.read(offset, length) }, file.type);
			video.src = streamUrl("r", file.ext);
		} else {
			mse = startMse(reader, file);
		}
		video.muted = loopback;
		const playing = once(video, "playing");
		video.play().catch((e) => report("play() rejected", { error: errorText(e) }));
		await Promise.race([playing, once(video, "error")]);
		if (video.error) return;
		report("playing", { startupMs: Math.round(performance.now() - t0), mode: file.mode, type: file.type });
		status(`Playing (${file.mode})`);
	} catch (e) {
		report("playback failed", { error: errorText(e), mode: file.mode });
		status(`Playback failed: ${errorText(e)}`);
	}
}

// ---------------------------------------------------------------- media element: errors, rebuffers, seeks

video.addEventListener("error", () => {
	report("media error", { code: video.error?.code ?? null, message: video.error?.message ?? "", mode: file?.mode ?? null });
	status(`Media error ${video.error?.code}: ${video.error?.message ?? ""}`);
});
let waitingSince = null;
video.addEventListener("waiting", () => {
	waitingSince = performance.now();
	report("waiting", { time: round(video.currentTime) });
});
video.addEventListener("playing", () => {
	if (waitingSince === null) return;
	report("resumed", { waitedMs: Math.round(performance.now() - waitingSince), time: round(video.currentTime) });
	waitingSince = null;
});
video.addEventListener("ended", () => report("ended"));

function buffered(t) {
	for (let i = 0; i < video.buffered.length; i++) if (video.buffered.start(i) <= t + 0.1 && t < video.buffered.end(i)) return true;
	return false;
}

function aheadOf(t) {
	for (let i = 0; i < video.buffered.length; i++) if (video.buffered.start(i) <= t + 0.1 && t < video.buffered.end(i)) return video.buffered.end(i) - t;
	return 0;
}

const durationNow = () => (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : (file?.duration ?? 0));
let pendingSeek = null;

function seekTo(target) {
	const to = Math.max(0, Math.min(target, durationNow() - 1));
	pendingSeek = { to, from: video.currentTime, t0: performance.now(), wasBuffered: buffered(to) };
	video.currentTime = to;
}

video.addEventListener("seeked", async () => {
	const s = pendingSeek;
	if (!s || Math.abs(video.currentTime - s.to) > 15) return;
	pendingSeek = null;
	const seekedMs = Math.round(performance.now() - s.t0);
	let resumeMs = null;
	if (!video.paused) {
		const from = video.currentTime;
		for (let i = 0; i < 150 && video.currentTime <= from + 0.05; i++) await sleep(100);
		if (video.currentTime > from + 0.05) resumeMs = Math.round(performance.now() - s.t0);
	}
	report("seek", { from: round(s.from), to: round(s.to), wasBuffered: s.wasBuffered, seekedMs, resumeMs, mode: file?.mode ?? null });
});

function command(m) {
	if (m.cmd === "play") video.play().catch((e) => report("play() rejected", { error: errorText(e) }));
	else if (m.cmd === "pause") video.pause();
	else if (m.cmd === "seek") {
		if (typeof m.by === "number" && Number.isFinite(m.by)) seekTo(video.currentTime + m.by);
		else if (typeof m.frac === "number" && m.frac >= 0 && m.frac <= 1) seekTo(durationNow() * m.frac);
		else if (typeof m.to === "number" && Number.isFinite(m.to)) seekTo(m.to);
	}
}

// ---------------------------------------------------------------- throughput

async function throughput(total) {
	const reader = session?.reader;
	if (!reader || !file || file.size < 1) {
		report("throughput: no file yet");
		return;
	}
	report("throughput start", { bytes: total, paused: video.paused });
	const piece = 4 << 20;
	let next = 0;
	let asked = 0;
	let done = 0;
	const take = () => {
		const at = next;
		const n = Math.min(piece, file.size - at);
		next = at + n >= file.size ? 0 : at + n;
		return [at, n];
	};
	const t0 = performance.now();
	const worker = async () => {
		while (asked < total) {
			const [at, n] = take();
			asked += n;
			const bytes = await reader.read(at, n);
			done += bytes.length;
		}
	};
	try {
		await Promise.all([worker(), worker(), worker(), worker()]);
		const s = (performance.now() - t0) / 1000;
		report("throughput", { bytes: done, ms: Math.round(s * 1000), MiBps: round(done / 1048576 / s), Mbitps: round((done * 8) / 1e6 / s), paused: video.paused });
	} catch (e) {
		report("throughput failed", { error: errorText(e) });
	}
}

// ---------------------------------------------------------------- MSE

/** First Cluster (WebM) or moof (fragmented MP4) at or after `from`, within 16 MiB. */
async function findBoundary(reader, from, size, webm) {
	const sig = webm ? [0x1f, 0x43, 0xb6, 0x75] : [0x6d, 0x6f, 0x6f, 0x66];
	for (let start = from; start < size && start < from + (16 << 20); start += 1 << 20) {
		const bytes = await reader.read(start, (1 << 20) + 3);
		for (let i = 0; i + 4 <= bytes.length; i++) {
			if (bytes[i] === sig[0] && bytes[i + 1] === sig[1] && bytes[i + 2] === sig[2] && bytes[i + 3] === sig[3]) {
				const at = webm ? start + i : start + i - 4;
				if (at >= 0) return at;
			}
		}
	}
	return null;
}

function startMse(reader, f) {
	if (typeof MediaSource !== "function" || !MediaSource.isTypeSupported(f.type)) throw new Error(`MediaSource does not take ${f.type}`);
	const ms = new MediaSource();
	const state = { gen: 0, stopped: false, pos: 0 };
	const webm = /^(video|audio)\/webm/.test(f.type);
	let sb = null;
	video.src = URL.createObjectURL(ms);

	const idle = async () => {
		while (sb.updating) await once(sb, "updateend");
	};
	const append = (bytes) =>
		new Promise((ok, fail) => {
			const done = (e) => {
				sb.removeEventListener("updateend", done);
				sb.removeEventListener("error", done);
				if (e.type === "error") fail(new Error("SourceBuffer error"));
				else ok();
			};
			sb.addEventListener("updateend", done);
			sb.addEventListener("error", done);
			sb.appendBuffer(bytes);
		});
	// After a jump the first cluster may start a little after the target: play from there.
	const snap = () => {
		const t = video.currentTime;
		if (buffered(t)) return;
		for (let i = 0; i < video.buffered.length; i++) {
			const start = video.buffered.start(i);
			if (start > t && start - t < 20) {
				video.currentTime = start + 0.01;
				return;
			}
		}
	};

	async function feed(gen, afterJump) {
		let first = afterJump;
		while (gen === state.gen && !state.stopped && state.pos < f.size) {
			if (aheadOf(video.currentTime) > 30) {
				await sleep(300);
				continue;
			}
			const bytes = await reader.read(state.pos, 1 << 20);
			if (gen !== state.gen || state.stopped) return;
			if (bytes.length === 0) break;
			await idle();
			try {
				await append(bytes);
			} catch (e) {
				if (e && e.name === "QuotaExceededError") {
					await idle();
					sb.remove(0, Math.max(0, video.currentTime - 10));
					await once(sb, "updateend");
					continue;
				}
				throw e;
			}
			state.pos += bytes.length;
			if (first) {
				first = false;
				snap();
			}
			if ((!Number.isFinite(ms.duration) || ms.duration === 0) && f.duration && !sb.updating && ms.readyState === "open") {
				try {
					ms.duration = f.duration;
				} catch {
					// Not now.
				}
			}
		}
		if (gen === state.gen && !state.stopped && state.pos >= f.size && ms.readyState === "open") {
			await idle();
			ms.endOfStream();
		}
	}

	const onSeeking = async () => {
		const t = video.currentTime;
		if (!sb || buffered(t)) return;
		const gen = ++state.gen;
		const total = durationNow();
		if (!total) {
			report("MSE seek: duration unknown");
			return;
		}
		await idle();
		if (gen !== state.gen) return;
		try {
			sb.abort();
		} catch {
			// MediaSource ended or closed.
		}
		const estimate = Math.max(0, Math.floor((f.size * Math.max(0, t - 3)) / total));
		const boundary = await findBoundary(reader, estimate, f.size, webm).catch(() => null);
		if (gen !== state.gen) return;
		report("MSE jump", { to: round(t), estimate, boundary });
		state.pos = boundary ?? estimate;
		feed(gen, true).catch((e) => report("MSE feed failed", { error: errorText(e) }));
	};
	video.addEventListener("seeking", onSeeking);

	once(ms, "sourceopen").then(() => {
		try {
			sb = ms.addSourceBuffer(f.type);
		} catch (e) {
			report("MSE addSourceBuffer failed", { error: errorText(e) });
			return;
		}
		feed(0, false).catch((e) => report("MSE feed failed", { error: errorText(e) }));
	});

	return {
		stop() {
			state.stopped = true;
			state.gen++;
			video.removeEventListener("seeking", onSeeking);
		},
	};
}

// ---------------------------------------------------------------- stats, once a second

let lastBytes = 0;
let lastAt = performance.now();
setInterval(() => {
	const bytes = session?.reader.stats.bytes ?? 0;
	if (bytes < lastBytes) lastBytes = 0;
	const now = performance.now();
	const rate = ((bytes - lastBytes) * 1000) / Math.max(1, now - lastAt);
	lastBytes = bytes;
	lastAt = now;
	const s = { t: "stats", time: round(video.currentTime), duration: round(video.duration), paused: video.paused, readyState: video.readyState, ahead: round(aheadOf(video.currentTime)), bytes, rate: Math.round(rate), mode: file?.mode ?? null };
	$("stats").textContent = `${s.mode ?? "—"} · t ${s.time ?? "—"} / ${s.duration ?? "—"} s · ahead ${s.ahead} s · ${(rate / 1048576).toFixed(2)} MiB/s · ${(bytes / 1048576).toFixed(1)} MiB`;
	if (session?.dc.readyState === "open") session.dc.send(JSON.stringify(s));
}, 1000);
