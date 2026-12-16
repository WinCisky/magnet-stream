// Spike A (U4-01, docs/decisions/cast.md): the Remote Playback API on a
// <video> fed the way the site feeds its players. Throw-away, not shipped.
//
// What Chromium does with it (read in its source, see cast.md):
// - desktop: a Cast "remoting" session. Chrome keeps demuxing locally (so
//   the bytes still come through our service worker) and streams the
//   encoded frames to the device. The source must be an http(s) URL;
//   MSE/blob sources are reported unsupported.
// - Android: the URL is handed to the Default Media Receiver, which fetches
//   it itself. A service-worker URL exists only in this browser.

import { codecMatrix, copyResults, createLog, environment, errorText, extension, fileSource, guessType, once, serveToWorker, serviceWorkerReady, sleep, streamUrl } from "/common.js";

const $ = (id) => document.getElementById(id);
const video = $("video");
const log = createLog($("log"));
const results = { page: "remote-playback", environment: environment(), codecs: codecMatrix(), sources: [] };
let current = null;
let readBytes = 0;
let watchId = null;
window.__spike = { results, log: log.entries };

for (const [k, v] of Object.entries(results.environment)) {
	const dt = document.createElement("dt");
	dt.textContent = k;
	const dd = document.createElement("dd");
	dd.textContent = String(v);
	$("env").append(dt, dd);
}

function record(name, data = {}) {
	const entry = { name, at: Math.round(performance.now()), ...data };
	if (current) current.events.push(entry);
	log.line(name, data);
}

function startSource(kind, ext, size, type) {
	current = { kind, ext, size, type, availability: null, prompt: null, events: [] };
	results.sources.push(current);
	readBytes = 0;
	$("read").textContent = "0";
	$("source").textContent = `${kind} · .${ext} · ${size ?? "?"} bytes`;
	$("availability").textContent = "—";
}

// ---------------------------------------------------------------- availability and state

async function watch() {
	if (!video.remote) {
		record("no RemotePlayback API");
		return;
	}
	try {
		if (watchId !== null) await video.remote.cancelWatchAvailability(watchId).catch(() => {});
		watchId = await video.remote.watchAvailability((available) => {
			$("availability").textContent = String(available);
			if (current) current.availability = available;
			record("availability", { available });
		});
	} catch (e) {
		watchId = null;
		$("availability").textContent = errorText(e);
		if (current) current.availability = errorText(e);
		record("watchAvailability failed", { error: errorText(e) });
	}
}

if (video.remote) {
	for (const type of ["connecting", "connect", "disconnect"]) {
		video.remote.addEventListener(type, () => {
			$("state").textContent = video.remote.state;
			record(`remote ${type}`, { state: video.remote.state, time: round(video.currentTime) });
		});
	}
	$("state").textContent = video.remote.state;
}

$("prompt").addEventListener("click", () => {
	if (!video.remote) return;
	const t0 = performance.now();
	const outcome = (result) => {
		if (current) current.prompt = { ...result, ms: Math.round(performance.now() - t0) };
		record("prompt", result);
	};
	try {
		video.remote.prompt().then(() => outcome({ result: "resolved", state: video.remote.state }), (e) => outcome({ result: errorText(e) }));
	} catch (e) {
		outcome({ result: errorText(e) });
	}
});

$("disable").addEventListener("change", () => {
	video.disableRemotePlayback = $("disable").checked;
	record("disableRemotePlayback", { value: video.disableRemotePlayback });
});

// ---------------------------------------------------------------- media element events, seek latency

let seekStarted = null;
for (const type of ["loadedmetadata", "playing", "waiting", "pause", "ended", "stalled"]) {
	video.addEventListener(type, () => record(type, { time: round(video.currentTime), duration: round(video.duration), readyState: video.readyState }));
}
video.addEventListener("loadedmetadata", () => void watch());
video.addEventListener("error", () => record("media error", { code: video.error?.code ?? null, message: video.error?.message ?? "" }));
video.addEventListener("seeking", () => {
	seekStarted ??= { t0: performance.now(), to: video.currentTime };
});
video.addEventListener("seeked", async () => {
	if (!seekStarted) return;
	const s = seekStarted;
	seekStarted = null;
	const seekedMs = Math.round(performance.now() - s.t0);
	let resumeMs = null;
	if (!video.paused) {
		const from = video.currentTime;
		for (let i = 0; i < 100 && video.currentTime <= from + 0.05; i++) await sleep(100);
		if (video.currentTime > from + 0.05) resumeMs = Math.round(performance.now() - s.t0);
	}
	record("seek", { to: round(s.to), seekedMs, resumeMs, remote: video.remote?.state ?? null });
});

$("play").addEventListener("click", () => video.play().catch((e) => record("play() failed", { error: errorText(e) })));
$("pause").addEventListener("click", () => video.pause());
const seek = (to) => {
	seekStarted = { t0: performance.now(), to };
	video.currentTime = to;
};
$("back").addEventListener("click", () => seek(Math.max(0, video.currentTime - 30)));
$("fwd").addEventListener("click", () => seek(Math.min(video.duration || 0, video.currentTime + 30)));
$("half").addEventListener("click", () => seek((video.duration || 0) / 2));

// ---------------------------------------------------------------- sources

// 1 · local file through the service worker.
$("file-sw").addEventListener("change", async () => {
	const file = $("file-sw").files?.[0];
	if (!file) return;
	const ext = extension(file.name);
	startSource("service-worker", ext, file.size, file.type || guessType(file.name));
	try {
		await serviceWorkerReady();
		serveToWorker("a", fileSource(file), current.type, (_offset, length) => {
			readBytes += length;
			$("read").textContent = String(readBytes);
		});
		video.src = streamUrl("a", ext);
		record("src set", { kind: current.kind, size: current.size });
	} catch (e) {
		record("service worker failed", { error: errorText(e) });
	}
});

// 2 · a URL the device could fetch itself.
fetch("/media/index.json")
	.then((r) => r.json())
	.then((list) => {
		for (const m of Array.isArray(list) ? list : []) {
			const option = document.createElement("option");
			option.value = m.name;
			option.textContent = `${m.name} (${(m.size / 1048576).toFixed(1)} MiB)`;
			option.dataset.size = String(m.size);
			option.dataset.type = m.type;
			$("media").append(option);
		}
	})
	.catch(() => {});
$("load-media").addEventListener("click", () => {
	const option = $("media").selectedOptions[0];
	if (!option?.value) return;
	startSource("http-url", extension(option.value), Number(option.dataset.size), option.dataset.type);
	video.src = `/media/${encodeURIComponent(option.value)}`;
	record("src set", { kind: current.kind, size: current.size });
});

// 3 · local file through MSE (sequential appends; seeks inside what is appended).
$("file-mse").addEventListener("change", () => {
	const file = $("file-mse").files?.[0];
	if (!file) return;
	const type = $("mse-type").value.trim();
	startSource("mse", extension(file.name), file.size, type);
	void playMse(file, type).catch((e) => record("MSE failed", { error: errorText(e) }));
});

async function playMse(file, type) {
	if (typeof MediaSource !== "function" || !MediaSource.isTypeSupported(type)) throw new Error(`MediaSource does not take ${type}`);
	const ms = new MediaSource();
	video.src = URL.createObjectURL(ms);
	record("src set", { kind: current.kind, size: current.size });
	await once(ms, "sourceopen");
	const sb = ms.addSourceBuffer(type);
	const source = fileSource(file);
	let pos = 0;
	while (pos < source.size) {
		const ahead = video.buffered.length ? video.buffered.end(video.buffered.length - 1) - video.currentTime : 0;
		if (ahead > 60) {
			await sleep(500);
			continue;
		}
		const bytes = await source.read(pos, 1 << 20);
		sb.appendBuffer(bytes);
		await once(sb, "updateend");
		pos += bytes.length;
		readBytes += bytes.length;
		$("read").textContent = String(readBytes);
	}
	if (ms.readyState === "open") ms.endOfStream();
}

$("copy").addEventListener("click", () => copyResults(results, $("out")));

function round(x) {
	return Number.isFinite(x) ? Math.round(x * 100) / 100 : null;
}
