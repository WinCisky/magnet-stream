// Spike B, sender side (U4-01, docs/decisions/cast.md). Throw-away, not shipped.
//
// Loads the Cast Web Sender SDK in this (cross-origin isolated) page, starts
// a session with the custom receiver (App ID from ?appId=, never in the
// code), signals a WebRTC data channel on the spike's custom namespace and
// answers the receiver's reads from a local file, as the site would answer
// them from its piece store.

import {
	castAppId,
	connectAsSender,
	copyResults,
	createLog,
	environment,
	errorText,
	extension,
	fileSource,
	guessType,
	loopbackSignal,
	NAMESPACE,
	parseJson,
	probeDuration,
	selectedPair,
	serveReads,
} from "/common.js";

const $ = (id) => document.getElementById(id);
const loopback = new URLSearchParams(location.search).get("loopback") === "1";
const log = createLog($("log"));
const results = { page: "sender", environment: environment(), loopback, sdk: null, castStates: [], requestSession: [], receiverHello: null, sessions: [] };
const serveStats = { bytes: 0 };
let signal = null;
let castSession = null;
let rtc = null;
let run = null;
window.__spike = { results, log: log.entries };

const env = results.environment;
$("env").textContent = `crossOriginIsolated=${env.crossOriginIsolated} · secureContext=${env.secureContext} · presentation=${env.presentationApi} · webrtc=${env.webrtc}`;
const since = () => Math.round(performance.now());

// ---------------------------------------------------------------- messages from the receiver (namespace or data channel)

let helloSeen = false;

function onReceiverMessage(m) {
	if (m.t === "hello") {
		helloSeen = true;
		results.receiverHello = { environment: m.environment ?? null, codecs: m.codecs ?? null, deviceCapabilities: m.deviceCapabilities ?? null };
		log.line("receiver hello", { crossOriginIsolated: m.environment?.crossOriginIsolated, serviceWorker: m.environment?.serviceWorker, userAgent: m.environment?.userAgent });
		return;
	}
	if (m.t === "stats") {
		const mb = (n) => (n / 1048576).toFixed(1);
		$("stats").textContent = `t=${m.time}/${m.duration} s · ${m.paused ? "paused" : "playing"} · ready ${m.readyState} · ahead ${m.ahead} s · rx ${mb(m.rate)} MiB/s · total ${mb(m.bytes)} MiB · ${m.mode}`;
		if (run) run.lastStats = m;
		return;
	}
	if (m.t === "event" && typeof m.name === "string") {
		if (run) run.events.push({ ...m, at: since() });
		log.line(`receiver: ${m.name}`, m);
	}
}

function listen(sig) {
	sig.on(onReceiverMessage);
}

if (loopback) {
	signal = loopbackSignal("sender");
	listen(signal);
	signal.send({ t: "hi" });
}

// ---------------------------------------------------------------- the Cast SDK, loaded as the site would load it

const sdkT0 = performance.now();
const sdk = loopback
	? Promise.resolve({ skipped: "loopback" })
	: new Promise((resolve) => {
			const done = (r) => resolve({ ...r, ms: Math.round(performance.now() - sdkT0) });
			const timer = setTimeout(() => done({ isAvailable: false, reason: "no __onGCastApiAvailable within 20 s" }), 20000);
			window.__onGCastApiAvailable = (isAvailable, reason) => {
				clearTimeout(timer);
				done({ isAvailable: Boolean(isAvailable), reason: reason ?? null });
			};
			const script = document.createElement("script");
			script.src = "https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1";
			script.onerror = () => {
				clearTimeout(timer);
				done({ isAvailable: false, reason: "cast_sender.js did not load" });
			};
			document.head.append(script);
		});

sdk.then((r) => {
	results.sdk = { ...r, framework: typeof globalThis.cast?.framework?.CastContext === "function", chromeCast: typeof globalThis.chrome?.cast === "object" };
	$("sdk").textContent = JSON.stringify(results.sdk);
	log.line("Cast SDK", results.sdk);
	if (r.isAvailable) initCast();
});

function initCast() {
	const appId = castAppId();
	$("app-id").textContent = appId ?? "none: add ?appId=XXXXXXXX (8 hex digits, from the Cast console) to the URL";
	if (!appId) return;
	const framework = globalThis.cast.framework;
	const context = framework.CastContext.getInstance();
	try {
		context.setOptions({ receiverApplicationId: appId, autoJoinPolicy: globalThis.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED });
	} catch (e) {
		log.line("setOptions failed", { error: errorText(e) });
		return;
	}
	const showState = (state) => {
		$("cast-state").textContent = state;
		results.castStates.push({ at: since(), state });
		log.line(`cast state: ${state}`);
	};
	showState(context.getCastState());
	context.addEventListener(framework.CastContextEventType.CAST_STATE_CHANGED, (e) => showState(e.castState));
	context.addEventListener(framework.CastContextEventType.SESSION_STATE_CHANGED, (e) => {
		$("session").textContent = e.sessionState;
		const entry = { name: "session state", state: e.sessionState, errorCode: e.errorCode ?? null, at: since() };
		if (run) run.events.push(entry);
		log.line(`session state: ${e.sessionState}`, e.errorCode ? { errorCode: e.errorCode } : undefined);
		if (e.sessionState === framework.SessionState.SESSION_STARTED || e.sessionState === framework.SessionState.SESSION_RESUMED) attach(context.getCurrentSession());
		if (e.sessionState === framework.SessionState.SESSION_ENDED) detach();
	});
}

function attach(session) {
	if (!session || castSession === session) return;
	castSession = session;
	const listeners = new Set();
	session.addMessageListener(NAMESPACE, (_namespace, message) => {
		const m = typeof message === "string" ? parseJson(message) : message;
		if (m && typeof m === "object") for (const l of listeners) l(m);
	});
	signal = {
		send: (msg) => {
			try {
				Promise.resolve(session.sendMessage(NAMESPACE, msg)).catch((e) => log.line(`sendMessage failed: ${errorText(e)}`));
			} catch (e) {
				log.line(`sendMessage failed: ${errorText(e)}`);
			}
		},
		on: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
	listen(signal);
	// The receiver page may not have registered its namespace yet (sendMessage then fails
	// with invalid_parameter): repeat the greeting until it answers.
	helloSeen = false;
	let tries = 0;
	const greet = () => {
		if (helloSeen || castSession !== session || tries++ >= 20) return;
		signal?.send({ t: "hi" });
		setTimeout(greet, 1500);
	};
	greet();
}

function detach() {
	stopRtc();
	castSession = null;
	signal = null;
}

$("cast").addEventListener("click", async () => {
	if (loopback) {
		log.line("loopback: no Cast session needed, press Start");
		return;
	}
	const context = globalThis.cast?.framework?.CastContext?.getInstance();
	if (!context) {
		log.line("the Cast SDK is not available here");
		return;
	}
	const t0 = performance.now();
	try {
		await context.requestSession();
		const ms = Math.round(performance.now() - t0);
		results.requestSession.push({ result: "ok", ms });
		log.line("requestSession ok", { ms });
		attach(context.getCurrentSession());
	} catch (e) {
		const ms = Math.round(performance.now() - t0);
		results.requestSession.push({ result: errorText(e), ms });
		log.line("requestSession failed", { error: errorText(e), ms });
	}
});

// ---------------------------------------------------------------- WebRTC and the file

$("file").addEventListener("change", () => {
	const file = $("file").files?.[0];
	if (file) $("type").value = guessType(file.name);
});

function stopRtc() {
	rtc?.dispose();
	rtc?.pc.close();
	rtc = null;
}

async function start() {
	const file = $("file").files?.[0];
	if (!file) throw new Error("pick a file first");
	if (!signal) throw new Error("no Cast session yet (1 · Cast)");
	stopRtc();
	const mode = $("mode").value;
	const ice = $("ice").value;
	const type = $("type").value.trim();
	run = { mode, ice, ext: extension(file.name), size: file.size, type, connectMs: null, pair: null, events: [] };
	results.sessions.push(run);
	const t0 = performance.now();
	const connection = await connectAsSender(signal, ice, (line) => log.line(line));
	rtc = connection;
	run.connectMs = Math.round(performance.now() - t0);
	run.pair = await selectedPair(connection.pc);
	$("pc").textContent = `${connection.pc.connectionState} · ${JSON.stringify(run.pair)}`;
	log.line("data channel open", { ms: run.connectMs, pair: run.pair });
	const thisRun = run;
	connection.dc.addEventListener("close", () => {
		thisRun.events.push({ name: "data channel closed (sender side)", at: since() });
		log.line("data channel closed");
	});
	connection.pc.addEventListener("connectionstatechange", () => {
		$("pc").textContent = `${connection.pc.connectionState} · ${JSON.stringify(thisRun.pair)}`;
		thisRun.events.push({ name: "peer connection", state: connection.pc.connectionState, at: since() });
	});
	serveReads(connection.dc, fileSource(file), onReceiverMessage, serveStats);
	const duration = await probeDuration(file);
	connection.dc.send(JSON.stringify({ t: "file", size: file.size, type, ext: run.ext, mode, duration: Number.isFinite(duration) ? duration : null }));
}

$("start").addEventListener("click", () => {
	start().catch((e) => {
		run?.events.push({ name: "start failed", error: errorText(e), at: since() });
		log.line("start failed", { error: errorText(e) });
	});
});

const command = (m) => {
	if (rtc?.dc.readyState === "open") rtc.dc.send(JSON.stringify(m));
	else log.line("no open data channel");
};
window.__spike.command = command;
$("play").addEventListener("click", () => command({ t: "cmd", cmd: "play" }));
$("pause").addEventListener("click", () => command({ t: "cmd", cmd: "pause" }));
$("back").addEventListener("click", () => command({ t: "cmd", cmd: "seek", by: -30 }));
$("fwd").addEventListener("click", () => command({ t: "cmd", cmd: "seek", by: 30 }));
$("q1").addEventListener("click", () => command({ t: "cmd", cmd: "seek", frac: 0.25 }));
$("q2").addEventListener("click", () => command({ t: "cmd", cmd: "seek", frac: 0.5 }));
$("q3").addEventListener("click", () => command({ t: "cmd", cmd: "seek", frac: 0.75 }));
$("throughput").addEventListener("click", () => command({ t: "throughput", bytes: 64 << 20 }));
$("break").addEventListener("click", () => {
	run?.events.push({ name: "data channel closed by hand", at: since() });
	rtc?.dc.close();
});
$("stop").addEventListener("click", () => {
	if (castSession) castSession.endSession(true);
	else signal?.send({ t: "bye" });
	stopRtc();
});
$("copy").addEventListener("click", () => {
	results.servedBytes = serveStats.bytes;
	copyResults(results, $("out"));
});
