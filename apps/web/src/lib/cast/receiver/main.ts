// Entry of the Cast receiver page (src/pages/receiver.astro, served at
// /receiver/ and registered as the App ID's receiver URL): CAF, the
// streaming service worker and the DOM around session.ts.
//
// Service worker: the page registers the site's own /stream-sw.js (scope
// "/"), the one the player uses. There is a single worker on the origin, so
// nothing can conflict: it answers only /stream/<40 hex>/<n> and lets every
// other request (the page, CAF from gstatic) through. Here the 40 hex
// characters are a random token made per page load, not an info-hash (the
// receiver never knows one), and <n> numbers the loads: each load has a URL
// never used before (session.ts).
//
// CAF is Google's script (CORP cross-origin, so it loads under the site's
// COOP/COEP from public/_headers; the receiver ran cross-origin isolated on
// the device). The namespace is set up as the spike's was on the device: a
// JSON namespace whose listener is added before `start()` (adding it first
// registers the namespace as JSON; declaring another type then makes CAF
// throw "Invalid messageType for the namespace"). CAF parses each message;
// it is serialised again here and goes through session.ts's size cap and
// schema like any input.

import { serveFile, streamUrl, streamWorkerReady } from "../../stream/bridge.ts";
import { castFileName, NAMESPACE, PROTOCOL_VERSION, type CastFormat } from "../protocol.ts";
import { browserPeerConnection } from "../rtc.ts";
import { canPickAudio } from "./audio.ts";
import { createRemote, OVERLAY_MS, overlayView, type Remote } from "./remote.ts";
import { createReceiverSession, type MediaElementLike, type ReceiverSession, type ScreenState } from "./session.ts";
import { streamNames } from "./stream-names.ts";

export const CAF_URL = "https://www.gstatic.com/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js";

/** The words on the TV (large type; no names of any kind). */
const TEXT: Record<ScreenState, string> = {
	ready: "Ready to cast",
	connecting: "Connecting…",
	connected: "Connected",
	loading: "Loading…",
	playing: "",
	paused: "Paused",
	buffering: "Buffering…",
	ended: "Ended",
	unsupported: "This video can't play on this device",
	failed: "Playback failed",
	lost: "Lost the connection to the sender",
	stopped: "Stopped",
	outdated: "Update the page and cast again",
};

interface CafContext {
	addCustomMessageListener(namespace: string, listener: (event: { data: unknown; senderId: unknown }) => void): void;
	sendCustomMessage(namespace: string, senderId: string, message: unknown): void;
	start(options: unknown): void;
	stop(): void;
}

interface Caf {
	CastReceiverContext: { getInstance(): CafContext };
	CastReceiverOptions: new () => Record<string, unknown>;
	system: { MessageType: { JSON: unknown } };
}

/** What CAF hands the listener (parsed JSON), as text again for session.ts; null if it can't be. */
function asText(data: unknown): string | null {
	if (typeof data === "string") return data;
	try {
		const text = JSON.stringify(data);
		return typeof text === "string" ? text : null;
	} catch {
		return null;
	}
}

function loadScript(src: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const script = document.createElement("script");
		script.src = src;
		script.onload = () => resolve();
		script.onerror = () => reject(new Error("CAF did not load"));
		document.head.append(script);
	});
}

/** The viewer's remote and the controls on the screen (receiver/remote.ts). */
function wireRemote(session: ReceiverSession): Remote {
	const overlay = document.querySelector<HTMLElement>("[data-overlay]");
	const bar = document.querySelector<HTMLElement>("[data-bar]");
	const time = document.querySelector<HTMLElement>("[data-time]");
	const play = document.querySelector<SVGElement>('[data-icon="play"]');
	const pause = document.querySelector<SVGElement>('[data-icon="pause"]');
	const diag = document.querySelector<HTMLElement>("[data-diag]");
	let shownUntil = 0;
	const render = () => {
		const view = session.view();
		const o = overlayView(view, remote.target, shownUntil, Date.now());
		if (overlay) overlay.hidden = !o.visible;
		if (o.visible) document.body.dataset.overlay = "";
		else delete document.body.dataset.overlay;
		if (bar) bar.style.width = `${(o.fraction * 100).toFixed(2)}%`;
		if (time) time.textContent = o.time;
		play?.toggleAttribute("hidden", o.playing);
		pause?.toggleAttribute("hidden", !o.playing);
		if (diag) {
			diag.hidden = !o.visible;
			const audio = view?.audio && view.audio.count > 0 ? ` · audio ${view.audio.playing + 1}/${view.audio.count}` : "";
			diag.textContent = `protocol ${PROTOCOL_VERSION} · audioTracks: ${session.audioTracks ? "yes" : "no"}${audio}`;
		}
	};
	const remote = createRemote({
		session,
		onActivity: () => {
			shownUntil = Date.now() + OVERLAY_MS;
			render();
		},
	});
	// Capture: before anything else on the page sees the key (Back must never close the receiver).
	document.addEventListener(
		"keydown",
		(event) => {
			if (remote.onKey(event)) event.preventDefault();
		},
		{ capture: true },
	);
	document.addEventListener(
		"keyup",
		(event) => {
			if (remote.onKeyUp(event)) event.preventDefault();
		},
		{ capture: true },
	);
	// Remotes whose buttons arrive as media-session actions rather than keys.
	const media = (navigator as { mediaSession?: { setActionHandler(action: string, handler: ((details: { seekTime?: number }) => void) | null): void } }).mediaSession;
	const handlers: [string, (details: { seekTime?: number }) => void][] = [
		["play", () => remote.action("play")],
		["pause", () => remote.action("pause")],
		["seekbackward", () => remote.action("back")],
		["seekforward", () => remote.action("forward")],
		["seekto", (d) => typeof d?.seekTime === "number" && remote.action({ seekTo: d.seekTime * 1000 })],
	];
	for (const [action, handler] of handlers) {
		try {
			media?.setActionHandler(action, handler);
		} catch {
			// An action this browser doesn't know.
		}
	}
	setInterval(render, 250);
	render();
	return remote;
}

export async function startReceiver(): Promise<void> {
	const video = document.querySelector<HTMLVideoElement>("video[data-cast]");
	const status = document.querySelector<HTMLElement>("[data-status]");
	if (!video || !status) return;
	const show = (state: ScreenState) => {
		status.textContent = TEXT[state];
		status.hidden = TEXT[state] === "";
		document.body.dataset.state = state;
	};

	const base = import.meta.env.BASE_URL.replace(/\/?$/, "/");
	if (window.isSecureContext && "serviceWorker" in navigator) {
		navigator.serviceWorker.register(`${base}stream-sw.js`, { scope: base }).catch(() => {});
	}
	// A URL never used before for each load (stream-names.ts).
	const nextName = streamNames();
	const serve = async (source: Parameters<typeof serveFile>[2], format: CastFormat) => {
		if (!(await streamWorkerReady(8_000))) throw new Error("no streaming worker");
		const { token, n } = nextName();
		const stop = serveFile(token, n, source, castFileName(format));
		return { url: streamUrl(token, n), stop };
	};

	const createPeerConnection = browserPeerConnection();
	if (!createPeerConnection) {
		show("failed");
		return;
	}
	let caf: Caf;
	try {
		await loadScript(CAF_URL);
		caf = (globalThis as unknown as { cast?: { framework?: Caf } }).cast?.framework as Caf;
		if (!caf?.CastReceiverContext) throw new Error("no CAF");
	} catch {
		show("failed");
		return;
	}
	const context = caf.CastReceiverContext.getInstance();
	const session = createReceiverSession({
		sendSignal: (senderId, text) => {
			try {
				// A JSON namespace: CAF serialises the object (session.ts made the text from a checked message).
				context.sendCustomMessage(NAMESPACE, senderId, JSON.parse(text));
			} catch {}
		},
		createPeerConnection,
		media: video as unknown as MediaElementLike,
		serve,
		show,
		audioTracks: canPickAudio(globalThis.HTMLMediaElement?.prototype),
		stop: () => context.stop(),
	});
	wireRemote(session);
	// Before start(), as in the spike that ran on the device.
	context.addCustomMessageListener(NAMESPACE, (event) => session.onSignal(asText(event.data), event.senderId));
	const options = new caf.CastReceiverOptions();
	options.customNamespaces = { [NAMESPACE]: caf.system.MessageType.JSON };
	// No CAF media session (our own <video>): the app stays while idle, and its
	// own timers (session.ts) stop it; no MPL/Shaka downloads.
	options.disableIdleTimeout = true;
	options.skipPlayersLoad = true;
	options.statusText = "magnet-stream";
	context.start(options);
}
