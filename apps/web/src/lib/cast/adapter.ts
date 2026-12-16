// The Cast transport adapter (U4-04, path B of docs/decisions/cast.md):
// the Cast Web Sender SDK for the session, our receiver page on the TV
// (src/pages/receiver.astro), a LAN WebRTC data channel for control and for
// the file's bytes. The Cast state machine (machine.ts, U4-03) drives it:
// its adapter commands map one to one onto the methods below (`load` adds
// the page's ByteSource and the format), and the adapter emits exactly the
// machine's adapter events (`AdapterEvent`), so the host needs no
// translation (docs/player.md › Casting).
//
// Contract (docs/player.md › Casting › What the adapter must do):
// - Nothing is watched or loaded until the host says the current file may
//   be cast (`setCastable(true)`, from `canCast`: every file but an empty
//   one): only then does the adapter ask the browser for devices and, once
//   one is around, load the sender SDK (never on an unsupported browser,
//   without a valid App ID, or with no device). A file that may not be cast
//   never brings a third-party script into the page (`setCastable(false)` stops the watching; an SDK already
//   loaded stays, as scripts can't be unloaded).
// - Devices (`devices` events): available once the SDK is set up and either
//   the browser's own watch (Presentation API, kept running for as long as
//   the file may be cast) or the SDK's cast state says a device is around.
//   Chrome's discovery flaps for its first seconds (false, true, false,
//   true…) and the SDK, set up in the middle of it, may stay on
//   NO_DEVICES_AVAILABLE: either source is enough. A device that appears is
//   reported at once; a loss only once both sources have said "none" for
//   `DEVICES_LOSS_MS` (a flap doesn't hide the button). An SDK load that
//   fails is tried again while a device is around (`SDK_ATTEMPTS`).
// - Commands are fire-and-forget; every outcome comes back as an event.
//   Outcomes known at once (load while not connected, disconnect with no
//   session…) are emitted in a microtask, never from inside the call.
// - Every event but `devices` carries the `cast` of the `connect` or
//   `rejoin` that caused it. After `disconnect` nothing more comes for that
//   cast but its one `sessionEnded` (a picker still open is given up: a
//   session it starts later is ended silently).
// - `connect()` must be called from the click handler: the SDK's device
//   picker needs the user gesture. `rejoin()` never opens the picker: it
//   signals a new data channel over the Cast session still up. Neither is
//   ever ignored: what can't be served gets `sessionFailed`.
// - `sessionStarted` only once the data channel is open (a load can start);
//   nothing more from a link after its `receiverGone`; the SDK runs with
//   the PAGE_SCOPED auto-join policy (no session the page didn't ask for);
//   `chrome.cast.ErrorCode.CANCEL` → `cancelled`, every other failure →
//   `error`.
// - Positions are in ms, as the machine's; `seq` goes to the receiver with
//   each command and comes back as the statuses' `ack`.
// - `load()` serves the page's own ByteSource: the TV's reads reach the
//   piece store as the local player's do (and steer the recovery).
// - Every message from the receiver is checked (protocol.ts); messages for
//   another load or data-channel attempt are dropped.
// - Logs: none. The device's name only travels as the machine's opaque
//   `DeviceLabel`; no file name, info-hash or magnet is sent to the receiver.

import type { ByteSource } from "../player/source.ts";
import { MAX_RATE, MIN_RATE } from "../player/speed.ts";
import { createByteServer, type ByteServer } from "./byte-server.ts";
import { audioChoice, type AudioChoice } from "./audio.ts";
import { deviceLabel, PICK_TIMEOUT_MS, type CastEvent, type DeviceLabel } from "./machine.ts";
import {
	CAST_FORMATS,
	encode,
	MAX_MS,
	MAX_SEQ,
	NAMESPACE,
	parseReceiverControl,
	parseReceiverSignal,
	PROTOCOL_VERSION,
	type CastFormat,
	type IceCandidateInit,
	type SenderControl,
	type SenderSignal,
} from "./protocol.ts";
import { browserPeerConnection, candidateForWire, candidateQueue, CHANNEL_LABEL, framePayloadFor, RTC_CONFIG, type CreatePeerConnection, type DataChannelLike, type PeerConnectionLike } from "./rtc.ts";
import {
	browserEnvironment,
	castPlatform,
	loadSenderSdk,
	normalizeAppId,
	watchDevices,
	type CastContextLike,
	type CastEnvironment,
	type CastFrameworkLike,
	type CastSessionLike,
	type ChromeCastLike,
	type DeviceAvailability,
} from "./sdk.ts";

// ---------------------------------------------------------------- the interface the machine drives

/** The machine's adapter events (machine.ts `CastEvent`), exactly. */
export type AdapterEvent = Extract<CastEvent, { type: "devices" | "sessionStarting" | "sessionStarted" | "sessionFailed" | "sessionEnded" | "mediaStatus" | "loadFailed" | "receiverGone" }>;
type CastBound = Exclude<AdapterEvent, { type: "devices" }>;
/** An event without its `cast` (added by the adapter). */
type Unbound = CastBound extends infer E ? (E extends unknown ? Omit<E, "cast"> : never) : never;

/** The machine's `load` command, plus what only the page has: the file's bytes and container. */
export interface CastLoad {
	/** Start position, ms. */
	at: number;
	play: boolean;
	/** Playback rate (clamped to the player's 1–3). */
	rate: number;
	seq: number;
	/** The page's ByteSource for the file (the player's). */
	source: ByteSource;
	/** From `canCast(file).format`: only the name the receiver serves the file under (its Content-Type); the TV decides what plays. */
	format: CastFormat;
	/** The audio track to play (null or absent: the file's default). */
	audio?: AudioChoice | null;
}

export interface CastAdapter {
	/** Whether a device may be picked now (the last `devices` event). */
	readonly available: boolean;
	/**
	 * Whether the current file may be cast, `canCast` (default false). Device
	 * monitoring, and the SDK once a device is around, start only while it
	 * is true; call it whenever the file changes.
	 */
	setCastable(castable: boolean): void;
	/** Events, in order; returns the unsubscribe function. */
	subscribe(listener: (event: AdapterEvent) => void): () => void;
	/** Machine `connect`: the device picker (call it inside the click), then the receiver and the data channel. */
	connect(command: { cast: number }): void;
	/** Machine `rejoin`: a new data channel over the Cast session still up (no picker); else `sessionFailed`. */
	rejoin(command: { cast: number }): void;
	/** Machine `load` (+ source and format). */
	load(command: CastLoad): void;
	play(command: { seq: number }): void;
	pause(command: { seq: number }): void;
	/** `at` in ms. */
	seek(command: { at: number; seq: number }): void;
	setRate(command: { rate: number; seq: number }): void;
	/** Machine `setAudio` (null: the file's default track). */
	setAudio(command: { audio: AudioChoice | null; seq: number }): void;
	/** Machine `disconnect`: one `sessionEnded` follows (at once with no session); nothing else for that cast after it. */
	disconnect(command?: { cast?: number }): void;
	/** Stop watching for devices and end any session (no events after this). */
	dispose(): void;
}

export interface CastAdapterOptions {
	/** Default: PUBLIC_CAST_APP_ID. Missing or not 8 hex digits: Cast unavailable. */
	appId?: unknown;
	/** The current file can be cast from the start (as `setCastable(true)`). Default false. */
	castable?: boolean;
	/** Default: this page. Null: Cast unavailable. */
	env?: CastEnvironment | null;
	/** Default: the browser's RTCPeerConnection. */
	createPeerConnection?: CreatePeerConnection | null;
	/** Receiver hello + data channel open, after the Cast session exists. Default 20 s (the machine's connect timer is 30 s). */
	connectTimeoutMs?: number;
}

// ---------------------------------------------------------------- timings

export const CONNECT_TIMEOUT_MS = 20_000;
/** The picker: a little less than the machine waits for it (`pickMs`), so the adapter reports first. */
export const REQUEST_TIMEOUT_MS = PICK_TIMEOUT_MS - 2_000;
/** `hello` again until the receiver answers (its namespace may not be up yet: `invalid_parameter`). */
export const HELLO_RETRY_MS = 1_000;
/** Each side sends something at least this often… */
export const PING_MS = 2_000;
/** …and gives the other up after this long without a message (under the machine's 10 s `statusMs`, grace included). */
export const SILENCE_MS = 8_000;
/** `disconnect()` reports the end after this long if the SDK says nothing. */
export const END_FALLBACK_MS = 3_000;
/**
 * A data channel that closes may be the session ending (the TV stopped the
 * receiver app: its page and channel go first, the SDK's SESSION_ENDED
 * follows): `receiverGone` waits this long for it, so the machine hears
 * `sessionEnded` instead.
 */
export const GONE_GRACE_MS = 1_000;
/** A device gone is reported once no source has seen one for this long (Chrome's discovery flaps at first). */
export const DEVICES_LOSS_MS = 1_500;
/** SDK loads tried per adapter while a device is around… */
export const SDK_ATTEMPTS = 3;
/** …this long apart. */
export const SDK_RETRY_MS = 5_000;

const clampMs = (ms: number) => Math.round(Math.min(MAX_MS, Math.max(0, ms)));
const clampRate = (r: number) => Math.min(MAX_RATE, Math.max(MIN_RATE, r));
const clampSeq = (seq: unknown) => (typeof seq === "number" && Number.isSafeInteger(seq) ? Math.min(MAX_SEQ, Math.max(0, seq)) : 0);
const castOf = (command: unknown): number => {
	const cast = typeof command === "object" && command !== null ? (command as { cast?: unknown }).cast : undefined;
	return typeof cast === "number" && Number.isSafeInteger(cast) ? cast : 0;
};

function safeText(value: unknown): string | null {
	try {
		const text = JSON.stringify(value);
		return typeof text === "string" ? text : null;
	} catch {
		return null;
	}
}

/** chrome.cast.ErrorCode (a string, or an object with `code`): only the picker closed is `cancelled`. */
function requestFailure(error: unknown): "cancelled" | "error" {
	const code = typeof error === "string" ? error : typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
	return code === "cancel" ? "cancelled" : "error";
}

// ---------------------------------------------------------------- the adapter

interface Rtc {
	rtc: number;
	pc: PeerConnectionLike;
	dc: DataChannelLike;
	candidates: { remoteSet(): void; add(c: IceCandidateInit): void };
}

interface Attempt {
	cast: number;
	rtc: number;
	timer: ReturnType<typeof setTimeout>;
	hello: ReturnType<typeof setTimeout> | undefined;
	answered: boolean;
	/** The receiver's hello says it can pick the audio track. */
	audioTracks: boolean;
	conn: Rtc | null;
}

interface Link {
	cast: number;
	conn: Rtc;
	server: ByteServer;
	heard: number;
	beat: ReturnType<typeof setInterval>;
}

interface Request {
	cast: number;
	/** Given up (disconnect or timeout): whatever the picker does next is ended silently. */
	done: boolean;
	timer: ReturnType<typeof setTimeout>;
}

export function createCastAdapter(options: CastAdapterOptions = {}): CastAdapter {
	const appId = normalizeAppId(options.appId === undefined ? import.meta.env.PUBLIC_CAST_APP_ID : options.appId);
	const env = options.env === undefined ? browserEnvironment() : options.env;
	const createPc = options.createPeerConnection === undefined ? browserPeerConnection() : options.createPeerConnection;
	const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;

	const listeners = new Set<(event: AdapterEvent) => void>();
	let disposed = false;
	let available = false;
	let watcher: { stop(): void } | null = null;
	/** The browser's own watch (null: not watching). */
	let presence: DeviceAvailability | null = null;
	/** The SDK's cast state says a device is around. */
	let sdkDevices = false;
	let lossTimer: ReturnType<typeof setTimeout> | undefined;
	let sdkLoading = false;
	let sdkAttempts = 0;
	let sdkRetry: ReturnType<typeof setTimeout> | undefined;
	let sdk: { framework: CastFrameworkLike; chromeCast: ChromeCastLike } | null = null;
	let context: CastContextLike | null = null;
	let session: CastSessionLike | null = null;
	let sessionListener: ((namespace: string, message: unknown) => void) | null = null;
	let device: DeviceLabel | null = null;
	/** The cast whose session this is (its events carry it). */
	let owner = 0;
	/** The cast of the last connect or rejoin: the one the machine is on. */
	let latest = 0;
	let castable = false;
	let requesting: Request | null = null;
	let attempt: Attempt | null = null;
	let link: Link | null = null;
	let ending: { cast: number; timer: ReturnType<typeof setTimeout> } | null = null;
	let gone: { cast: number; timer: ReturnType<typeof setTimeout> } | null = null;
	let load: { id: number } | null = null;
	let rtcCounter = 0;
	let loadCounter = 0;

	function deliver(event: AdapterEvent): void {
		if (disposed) return;
		for (const l of [...listeners]) l(event);
	}
	const emit = (cast: number, event: Unbound) => deliver({ ...event, cast } as AdapterEvent);
	const later = (cast: number, event: Unbound) => queueMicrotask(() => emit(cast, event));

	function setAvailable(value: boolean): void {
		if (value === available) return;
		available = value;
		deliver({ type: "devices", available: value } as AdapterEvent);
	}

	// ------------------------------------------------ SDK and devices

	/** A device can be picked now: the SDK is set up and a source sees one. */
	const seen = () => sdk !== null && (presence === "available" || sdkDevices);

	/** Report what the sources say: a device at once, a loss after `DEVICES_LOSS_MS` of "none". */
	function settle(): void {
		if (disposed) return;
		if (seen()) {
			clearTimeout(lossTimer);
			lossTimer = undefined;
			setAvailable(true);
			return;
		}
		if (!available || lossTimer !== undefined) return;
		lossTimer = setTimeout(() => {
			lossTimer = undefined;
			if (!seen()) setAvailable(false);
		}, DEVICES_LOSS_MS);
	}

	const onCastState = (event: { castState: string }) => {
		if (!sdk) return;
		sdkDevices = typeof event.castState === "string" && event.castState !== sdk.framework.CastState.NO_DEVICES_AVAILABLE;
		settle();
	};

	const onSessionState = (event: { sessionState: string }) => {
		if (!sdk || event.sessionState !== sdk.framework.SessionState.SESSION_ENDED) return;
		if (ending !== null) {
			finishEnding();
			return;
		}
		if (gone !== null) {
			// The channel went first: the session ended, it was not lost.
			const g = gone;
			clearTimeout(g.timer);
			gone = null;
			detachSession();
			emit(g.cast, { type: "sessionEnded" });
			return;
		}
		if (!session) return;
		const cast = owner;
		const connecting = attempt !== null;
		const live = link !== null;
		dropRtc();
		detachSession();
		// After `receiverGone` the machine has heard the last of this session (it rejoins or gives up).
		if (connecting) emit(cast, { type: "sessionFailed", reason: "error" });
		else if (live) emit(cast, { type: "sessionEnded" });
	};

	function useSdk(loaded: { framework: CastFrameworkLike; chromeCast: ChromeCastLike }): void {
		if (disposed || !appId) return;
		let ctx: CastContextLike;
		try {
			ctx = loaded.framework.CastContext.getInstance();
			// PAGE_SCOPED: no session the page didn't ask for; a reload never joins the old one (the receiver ends itself).
			ctx.setOptions({ receiverApplicationId: appId, autoJoinPolicy: loaded.chromeCast.AutoJoinPolicy.PAGE_SCOPED, resumeSavedSession: false });
		} catch {
			return;
		}
		sdk = loaded;
		context = ctx;
		// The browser's watch goes on: the SDK's cast state alone can stay on NO_DEVICES_AVAILABLE.
		ctx.addEventListener(loaded.framework.CastContextEventType.CAST_STATE_CHANGED, onCastState);
		ctx.addEventListener(loaded.framework.CastContextEventType.SESSION_STATE_CHANGED, onSessionState);
		onCastState({ castState: ctx.getCastState() });
	}

	const supported = appId !== null && env !== null && castPlatform(env);

	/** The SDK, once a device may be around (not again once set up; a failed load is tried again, `SDK_ATTEMPTS` in all). */
	function askSdk(): void {
		if (!env || sdk || sdkLoading || !castable || disposed || sdkAttempts >= SDK_ATTEMPTS) return;
		clearTimeout(sdkRetry);
		sdkRetry = undefined;
		sdkLoading = true;
		sdkAttempts++;
		void loadSenderSdk(env).then((loaded) => {
			sdkLoading = false;
			if (disposed) return;
			if (loaded) {
				useSdk(loaded);
				return;
			}
			// Not loaded (network, timeout): again in a while if a device is still around.
			if (sdkAttempts < SDK_ATTEMPTS) sdkRetry = setTimeout(() => presence !== "unavailable" && askSdk(), SDK_RETRY_MS);
		});
	}

	/** Watch for devices while the file can be cast (the SDK set up or not). */
	function watch(): void {
		if (!supported || !env || !appId || disposed) return;
		if (!castable) {
			watcher?.stop();
			watcher = null;
			presence = null;
			settle();
			return;
		}
		if (watcher) return;
		watcher = watchDevices(env, appId, (availability) => {
			if (!castable) return;
			presence = availability;
			if (availability !== "unavailable") askSdk();
			settle();
		});
	}
	castable = options.castable === true;
	watch();

	// ------------------------------------------------ signalling

	function sendSignal(m: SenderSignal): Promise<unknown> {
		const s = session;
		if (!s) return Promise.reject(new Error("no session"));
		try {
			return Promise.resolve(s.sendMessage(NAMESPACE, encode(m)));
		} catch (e) {
			return Promise.reject(e);
		}
	}

	function attachSession(s: CastSessionLike, cast: number): void {
		owner = cast;
		if (session === s && sessionListener) return;
		detachSession();
		session = s;
		// The SDK hands the receiver's message as text; should it ever hand it parsed, it is checked as text all the same.
		sessionListener = (_namespace, message) => onSignal(typeof message === "string" ? message : safeText(message));
		s.addMessageListener(NAMESPACE, sessionListener);
		try {
			device = deviceLabel(s.getCastDevice()?.friendlyName);
		} catch {
			device = null;
		}
	}

	function detachSession(): void {
		if (session && sessionListener) {
			try {
				session.removeMessageListener(NAMESPACE, sessionListener);
			} catch {}
		}
		session = null;
		sessionListener = null;
		device = null;
	}

	function onSignal(raw: unknown): void {
		const m = parseReceiverSignal(raw);
		if (!m) return;
		if (m.t === "hello") {
			if (!attempt || attempt.answered) return;
			if (m.v !== PROTOCOL_VERSION) {
				failAttempt();
				return;
			}
			attempt.answered = true;
			attempt.audioTracks = m.audioTracks === true;
			clearTimeout(attempt.hello);
			startRtc(attempt);
			return;
		}
		const conn = attempt?.conn ?? link?.conn ?? null;
		if (!conn || m.rtc !== conn.rtc) return;
		if (m.t === "answer") {
			if (attempt?.conn !== conn) return;
			conn.pc.setRemoteDescription({ type: "answer", sdp: m.sdp }).then(
				() => conn.candidates.remoteSet(),
				() => {
					if (attempt?.conn === conn) failAttempt();
				},
			);
		} else {
			conn.candidates.add(m.c);
		}
	}

	// ------------------------------------------------ connecting

	function begin(s: CastSessionLike, cast: number): void {
		attachSession(s, cast);
		const a: Attempt = { cast, rtc: ++rtcCounter, answered: false, audioTracks: false, conn: null, hello: undefined, timer: setTimeout(() => failAttempt(), connectTimeoutMs) };
		attempt = a;
		const hello = () => {
			if (attempt !== a || a.answered) return;
			// Rejected (`invalid_parameter`) while the receiver page is still starting: try again.
			sendSignal({ t: "hello", v: PROTOCOL_VERSION }).catch(() => {});
			a.hello = setTimeout(hello, HELLO_RETRY_MS);
		};
		hello();
	}

	function startRtc(a: Attempt): void {
		if (!createPc) {
			failAttempt();
			return;
		}
		let pc: PeerConnectionLike;
		let dc: DataChannelLike;
		try {
			pc = createPc(RTC_CONFIG);
			dc = pc.createDataChannel(CHANNEL_LABEL, { ordered: true });
			dc.binaryType = "arraybuffer";
		} catch {
			failAttempt();
			return;
		}
		const conn: Rtc = { rtc: a.rtc, pc, dc, candidates: candidateQueue(pc) };
		a.conn = conn;
		const mine = () => attempt?.conn === conn || link?.conn === conn;
		pc.addEventListener("icecandidate", (event) => {
			const c = candidateForWire(event.candidate);
			if (c && mine()) sendSignal({ t: "cand", rtc: conn.rtc, c }).catch(() => {});
		});
		pc.addEventListener("connectionstatechange", () => {
			if (pc.connectionState === "failed" || pc.connectionState === "closed") lost(conn);
		});
		dc.addEventListener("open", () => {
			if (attempt?.conn === conn) established(conn);
		});
		dc.addEventListener("close", () => lost(conn));
		dc.addEventListener("message", (event) => onData(conn, event.data));
		pc.createOffer()
			.then(async (offer) => {
				if (attempt?.conn !== conn) return;
				if (typeof offer.sdp !== "string") throw new Error("no SDP");
				await pc.setLocalDescription({ type: "offer", sdp: offer.sdp });
				if (attempt?.conn !== conn) return;
				await sendSignal({ t: "offer", rtc: conn.rtc, sdp: offer.sdp });
			})
			.catch(() => {
				if (attempt?.conn === conn) failAttempt();
			});
	}

	function established(conn: Rtc): void {
		const a = attempt;
		if (!a || a.conn !== conn) return;
		clearTimeout(a.timer);
		clearTimeout(a.hello);
		attempt = null;
		const l: Link = {
			cast: a.cast,
			conn,
			server: createByteServer(conn.dc, framePayloadFor(conn.pc)),
			heard: Date.now(),
			beat: setInterval(() => {
				if (link !== l) return;
				if (Date.now() - l.heard > SILENCE_MS) {
					lost(conn);
					return;
				}
				sendControl({ t: "ping" });
			}, PING_MS),
		};
		link = l;
		emit(a.cast, { type: "sessionStarted", device, audioTracks: a.audioTracks });
	}

	function closeRtc(conn: Rtc | null): void {
		if (!conn) return;
		try {
			conn.dc.close();
		} catch {}
		try {
			conn.pc.close();
		} catch {}
	}

	/** Close the attempt and the link (the Cast session stays). */
	function dropRtc(): void {
		if (attempt) {
			clearTimeout(attempt.timer);
			clearTimeout(attempt.hello);
			const conn = attempt.conn;
			attempt = null;
			closeRtc(conn);
		}
		if (link) {
			const l = link;
			link = null;
			clearInterval(l.beat);
			l.server.close();
			closeRtc(l.conn);
		}
		load = null;
	}

	function endSession(): void {
		const s = session;
		detachSession();
		try {
			s?.endSession(true);
		} catch {}
	}

	/** The receiver didn't answer, WebRTC failed, a protocol mismatch or the timeout: no receiver left waiting on the TV. */
	function failAttempt(): void {
		const a = attempt;
		if (!a) return;
		dropRtc();
		endSession();
		emit(a.cast, { type: "sessionFailed", reason: "error" });
	}

	/** The data channel closed, failed or went silent. */
	function lost(conn: Rtc): void {
		if (attempt?.conn === conn) {
			failAttempt();
			return;
		}
		const l = link;
		if (l?.conn !== conn) return;
		dropRtc();
		if (ending !== null) return;
		const g = {
			cast: l.cast,
			timer: setTimeout(() => {
				if (gone !== g) return;
				gone = null;
				emit(g.cast, { type: "receiverGone" });
			}, GONE_GRACE_MS),
		};
		gone = g;
	}

	function clearGone(): void {
		if (gone) clearTimeout(gone.timer);
		gone = null;
	}

	function finishEnding(): void {
		const e = ending;
		if (e === null) return;
		clearTimeout(e.timer);
		ending = null;
		detachSession();
		emit(e.cast, { type: "sessionEnded" });
	}

	// ------------------------------------------------ data channel

	function sendControl(m: SenderControl): void {
		const dc = link?.conn.dc;
		if (dc && dc.readyState === "open") {
			try {
				dc.send(encode(m));
			} catch {}
		}
	}

	function onData(conn: Rtc, data: unknown): void {
		const l = link;
		if (!l || l.conn !== conn) return;
		l.heard = Date.now();
		if (typeof data !== "string") return;
		const m = parseReceiverControl(data);
		if (!m) return;
		switch (m.t) {
			case "read":
			case "cancel":
				l.server.handle(m);
				return;
			case "status":
				if (load?.id === m.id) emit(l.cast, { type: "mediaStatus", state: m.state, at: m.at, duration: m.duration, ack: m.ack, rate: m.rate });
				return;
			case "failed":
				if (load?.id === m.id) emit(l.cast, { type: "loadFailed", reason: m.code === "unsupported" ? "unsupported" : "error" });
				return;
			case "ping":
				return;
		}
	}

	// ------------------------------------------------ commands

	function request(ctx: CastContextLike, cast: number): void {
		const r: Request = {
			cast,
			done: false,
			timer: setTimeout(() => {
				if (r.done) return;
				r.done = true;
				if (requesting === r) requesting = null;
				emit(cast, { type: "sessionFailed", reason: "error" });
			}, REQUEST_TIMEOUT_MS),
		};
		requesting = r;
		let asked: Promise<unknown>;
		try {
			// Synchronously, inside the click: the picker needs the user gesture.
			asked = Promise.resolve(ctx.requestSession());
		} catch (e) {
			asked = Promise.reject(e);
		}
		asked.then(
			() => {
				const s = ctx.getCurrentSession();
				clearTimeout(r.timer);
				if (requesting === r) requesting = null;
				if (r.done || disposed) {
					// Given up meanwhile: no session left behind, and nothing said.
					s?.endSession(true);
					return;
				}
				r.done = true;
				if (!s) {
					emit(cast, { type: "sessionFailed", reason: "error" });
					return;
				}
				begin(s, cast);
				emit(cast, { type: "sessionStarting", device });
			},
			(error: unknown) => {
				clearTimeout(r.timer);
				if (requesting === r) requesting = null;
				if (r.done) return;
				r.done = true;
				emit(cast, { type: "sessionFailed", reason: requestFailure(error) });
			},
		);
	}

	/** The SDK's session, if one is up. */
	function liveSession(): CastSessionLike | null {
		if (!context || !sdk) return null;
		const s = context.getCurrentSession();
		const states = [sdk.framework.SessionState.SESSION_STARTED, sdk.framework.SessionState.SESSION_RESUMED];
		try {
			return s && states.includes(s.getSessionState()) ? s : null;
		} catch {
			return null;
		}
	}

	/** A connect or rejoin can't start now: it fails, it is never ignored. */
	const busy = () => requesting !== null || attempt !== null || ending !== null || gone !== null;

	return {
		get available() {
			return available;
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		setCastable(value) {
			castable = value === true;
			watch();
		},
		connect(command) {
			if (disposed) return;
			const cast = castOf(command);
			latest = cast;
			if (!context || !sdk || busy() || link !== null) {
				later(cast, { type: "sessionFailed", reason: "error" });
				return;
			}
			const s = liveSession();
			if (s) begin(s, cast);
			else request(context, cast);
		},
		rejoin(command) {
			if (disposed) return;
			const cast = castOf(command);
			latest = cast;
			// The machine may give the receiver up (its status timer) while this cast's
			// lost channel is still in its grace: the rejoin answers that.
			if (gone !== null && gone.cast === cast) clearGone();
			const s = busy() ? null : liveSession();
			if (!s) {
				later(cast, { type: "sessionFailed", reason: "error" });
				return;
			}
			dropRtc();
			begin(s, cast);
		},
		load(command) {
			if (disposed) return;
			const l = link;
			if (!l || l.conn.dc.readyState !== "open") {
				later(latest, { type: "loadFailed", reason: "error" });
				return;
			}
			const { source, format } = command;
			if (!(CAST_FORMATS as readonly string[]).includes(format) || typeof source?.size !== "function" || typeof source.read !== "function") {
				later(l.cast, { type: "loadFailed", reason: "unsupported" });
				return;
			}
			const id = (loadCounter = (loadCounter % 0xffff_fffe) + 1);
			load = { id };
			const at = typeof command.at === "number" && Number.isFinite(command.at) ? clampMs(command.at) : 0;
			const rate = typeof command.rate === "number" && Number.isFinite(command.rate) ? clampRate(command.rate) : 1;
			const play = command.play !== false;
			const audio = audioChoice(command.audio);
			const seq = clampSeq(command.seq);
			let sized: Promise<number>;
			try {
				sized = Promise.resolve(source.size());
			} catch (e) {
				sized = Promise.reject(e);
			}
			sized.then(
				(size) => {
					if (load?.id !== id || link !== l) return;
					if (!Number.isSafeInteger(size) || size < 1) {
						load = null;
						emit(l.cast, { type: "loadFailed", reason: "error" });
						return;
					}
					l.server.serve(id, source, size);
					sendControl({ t: "load", id, size, format, at, rate, play, audio, seq });
				},
				() => {
					if (load?.id !== id || link !== l) return;
					load = null;
					emit(l.cast, { type: "loadFailed", reason: "error" });
				},
			);
		},
		play(command) {
			if (load) sendControl({ t: "play", id: load.id, seq: clampSeq(command?.seq) });
		},
		pause(command) {
			if (load) sendControl({ t: "pause", id: load.id, seq: clampSeq(command?.seq) });
		},
		seek(command) {
			if (load && typeof command?.at === "number" && Number.isFinite(command.at)) sendControl({ t: "seek", id: load.id, at: clampMs(command.at), seq: clampSeq(command.seq) });
		},
		setRate(command) {
			if (load && typeof command?.rate === "number" && Number.isFinite(command.rate)) sendControl({ t: "rate", id: load.id, rate: clampRate(command.rate), seq: clampSeq(command.seq) });
		},
		setAudio(command) {
			const audio = command?.audio === null ? null : audioChoice(command?.audio);
			if (load && (audio !== null || command?.audio === null)) sendControl({ t: "audio", id: load.id, audio, seq: clampSeq(command.seq) });
		},
		disconnect(command) {
			if (disposed) return;
			const given = castOf(command);
			// Its end is on its way already: that one `sessionEnded` answers this call too.
			if (ending !== null) return;
			clearGone();
			const r = requesting;
			if (r) {
				// The picker is open: given up; a session it starts later is ended silently.
				r.done = true;
				clearTimeout(r.timer);
				requesting = null;
				later(given || r.cast, { type: "sessionEnded" });
				return;
			}
			const cast = given || link?.cast || attempt?.cast || latest || owner;
			sendControl({ t: "bye" });
			dropRtc();
			if (!session) {
				later(cast, { type: "sessionEnded" });
				return;
			}
			ending = { cast, timer: setTimeout(finishEnding, END_FALLBACK_MS) };
			const s = session;
			try {
				s.endSession(true);
			} catch {
				finishEnding();
			}
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			watcher?.stop();
			watcher = null;
			clearTimeout(lossTimer);
			clearTimeout(sdkRetry);
			if (context && sdk) {
				context.removeEventListener(sdk.framework.CastContextEventType.CAST_STATE_CHANGED, onCastState);
				context.removeEventListener(sdk.framework.CastContextEventType.SESSION_STATE_CHANGED, onSessionState);
			}
			if (requesting) {
				requesting.done = true;
				clearTimeout(requesting.timer);
				requesting = null;
			}
			clearGone();
			sendControl({ t: "bye" });
			dropRtc();
			if (ending !== null) clearTimeout(ending.timer);
			ending = null;
			endSession();
			listeners.clear();
		},
	};
}
