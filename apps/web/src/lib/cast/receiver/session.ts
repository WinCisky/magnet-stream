// The receiver's logic (the page the Cast device loads, src/pages/
// receiver.astro), apart from CAF and the DOM so it can be tested: answers
// one sender's WebRTC offer, plays its loads in a <video> through the site's
// streaming service worker (main.ts `serve`), reports the media status, and
// stops the receiver app when nobody is left.
//
// Every message is checked (protocol.ts). Only the sender that said hello
// last may offer, send candidates or say bye; data-channel messages are
// read only from the current channel, and media commands only for the
// current load. A Cast session may be shared: when a second sender page
// joins it and says hello, it takes over (its offer replaces the first
// sender's data channel, which then sees its channel close: receiverGone).
// Answers and candidates always go to the sender that made the offer. A new load gets a new, never reused stream URL: Chromium's
// media cache keys on the URL and would otherwise play the previous file's
// bytes (docs/decisions/cast.md › U4-04 findings).
//
// The viewer's remote (receiver/remote.ts) acts through `local()`: a pause,
// play or seek made on the TV is applied and reported at once (a status with
// the current `ack`, so the sender's machine follows it). The audio track
// the sender asks for is enabled where the browser has `audioTracks`
// (receiver/audio.ts); the hello says whether it has.
//
// Nothing is logged; the screen shows one status word or line, never a
// file or device name (the receiver never learns either).

import { MAX_RATE, MIN_RATE } from "../../player/speed.ts";
import type { AudioChoice } from "../audio.ts";
import { applyAudioChoice, audioInfo, type AudioTrackListLike } from "./audio.ts";
import { createByteClient, type ByteClient, type CastByteSource } from "../byte-client.ts";
import { encode, MAX_ID, MAX_MS, parseFrame, parseSenderControl, parseSenderSignal, PROTOCOL_VERSION, type CastFormat, type MediaState, type ReceiverControl, type ReceiverLoadFailure, type ReceiverSignal, type SenderControl } from "../protocol.ts";
import { candidateForWire, candidateQueue, CHANNEL_LABEL, RTC_CONFIG, type CreatePeerConnection, type DataChannelLike, type PeerConnectionLike } from "../rtc.ts";

/** What the screen says (main.ts has the words). */
/** `outdated`: a sender page of another protocol version said hello (it gives up; the viewer reloads it). */
export type ScreenState = "ready" | "connecting" | "connected" | MediaState | "unsupported" | "failed" | "lost" | "stopped" | "outdated";

/** The part of the <video> used. */
export interface MediaElementLike {
	src: string;
	currentTime: number;
	readonly duration: number;
	readonly paused: boolean;
	readonly ended: boolean;
	readonly seeking: boolean;
	/** HAVE_NOTHING 0 … HAVE_ENOUGH_DATA 4. */
	readonly readyState: number;
	playbackRate: number;
	defaultPlaybackRate: number;
	readonly error: { code: number } | null;
	/** Only where the browser has the API (a flag in Chromium). */
	readonly audioTracks?: AudioTrackListLike;
	play(): Promise<void>;
	pause(): void;
	load(): void;
	removeAttribute(name: "src"): void;
	addEventListener(type: string, listener: () => void): void;
}

export interface ReceiverDeps {
	/** A signalling message to a sender (on the Cast namespace). */
	sendSignal(senderId: string, text: string): void;
	createPeerConnection: CreatePeerConnection;
	media: MediaElementLike;
	/** Serve `source` at a fresh URL (the streaming service worker); rejects when it can't. */
	serve(source: CastByteSource, format: CastFormat): Promise<{ url: string; stop(): void }>;
	show(state: ScreenState): void;
	/** The browser has `HTMLMediaElement.audioTracks` (receiver/audio.ts `canPickAudio`). Default false. */
	audioTracks?: boolean;
	/** End the receiver app (CAF `stop()`). */
	stop(): void;
	/** No data channel this long after the start: stop. Default 60 s. */
	startIdleMs?: number;
	/** No data channel this long after one was lost: stop. Default 30 s. */
	lostIdleMs?: number;
}

/** Status (or a ping) to the sender this often. */
export const STATUS_MS = 1_000;
/** The sender is gone after this long without a message (it pings every 2 s). */
export const RECEIVER_SILENCE_MS = 8_000;
const SENDER_ID_MAX = 256;

const MEDIA_ERRORS: Record<number, ReceiverLoadFailure> = { 1: "network", 2: "network", 3: "decode", 4: "unsupported" };

interface Connection {
	rtc: number;
	/** The sender that made the offer: answers and candidates go to it. */
	sender: string;
	pc: PeerConnectionLike;
	dc: DataChannelLike | null;
	open: boolean;
	heard: number;
	candidates: ReturnType<typeof candidateQueue>;
}

interface Load {
	id: number;
	client: ByteClient;
	stop: (() => void) | null;
	/** The state last reported. */
	state: MediaState;
	/** Start position, seconds. */
	at: number;
	seekedToStart: boolean;
	/** Data for the first frame came (until then: "loading"). */
	loaded: boolean;
	/** The `seq` of the last command applied. */
	ack: number;
	/** The rate asked for (reported while loading). */
	rate: number;
	/** The audio track asked for (null: the file's default). */
	audio: AudioChoice | null;
}

/** What the viewer does with the TV's remote (receiver/remote.ts); `at` in ms. */
export type LocalCommand = { t: "toggle" } | { t: "play" } | { t: "pause" } | { t: "seek"; at: number };

/** What the screen's controls show. */
export interface ReceiverView {
	state: MediaState;
	/** ms */
	at: number;
	duration: number | null;
	/** The audio tracks (null: the browser can't tell). */
	audio: { count: number; playing: number } | null;
}

export interface ReceiverSession {
	/** A message on the namespace, as CAF hands it (`event.data`, `event.senderId`). */
	onSignal(raw: unknown, senderId: unknown): void;
	/** The viewer's remote: applied and reported at once. False: no media to act on. */
	local(command: LocalCommand): boolean;
	/** The current load, for the screen (null: none). */
	view(): ReceiverView | null;
	/** Whether the audio track asked for can be played (the hello says it). */
	readonly audioTracks: boolean;
	dispose(): void;
}

export function createReceiverSession(deps: ReceiverDeps): ReceiverSession {
	const { media } = deps;
	const pickAudio = deps.audioTracks === true;
	let controller: string | null = null;
	let conn: Connection | null = null;
	let current: Load | null = null;
	let readCounter = 0;
	let statusesSent = 0;
	let idle: ReturnType<typeof setTimeout> | undefined;
	let disposed = false;

	const nextReadId = () => (readCounter = (readCounter % (MAX_ID - 1)) + 1);

	function armIdle(ms: number): void {
		clearTimeout(idle);
		idle = setTimeout(() => end("stopped"), ms);
	}
	armIdle(deps.startIdleMs ?? 60_000);
	deps.show("ready");

	const beat = setInterval(() => {
		if (!conn?.open) return;
		if (Date.now() - conn.heard > RECEIVER_SILENCE_MS) {
			lose(conn);
			return;
		}
		if (current) update(true);
		else sendControl({ t: "ping" });
	}, STATUS_MS);

	// ------------------------------------------------ signalling

	function signal(to: string | null, m: ReceiverSignal): void {
		if (to) deps.sendSignal(to, encode(m));
	}

	function onSignal(raw: unknown, senderId: unknown): void {
		if (disposed || typeof senderId !== "string" || senderId.length === 0 || senderId.length > SENDER_ID_MAX) return;
		const m = parseSenderSignal(raw);
		if (!m) return;
		if (m.t === "hello") {
			controller = senderId;
			// A sender of protocol 1 reads a hello of exactly {t, v}: it gets one, sees the version and
			// gives up at once (rather than dropping a hello it can't parse and waiting for its timeout).
			signal(senderId, m.v >= 2 ? { t: "hello", v: PROTOCOL_VERSION, audioTracks: pickAudio } : { t: "hello", v: PROTOCOL_VERSION });
			if (m.v !== PROTOCOL_VERSION) deps.show("outdated");
			else if (!conn?.open) deps.show("connecting");
			return;
		}
		if (senderId !== controller) return;
		if (m.t === "offer") answer(senderId, m.rtc, m.sdp);
		else if (m.t === "cand") {
			if (conn && conn.rtc === m.rtc) conn.candidates.add(m.c);
		} else end("stopped");
	}

	function answer(sender: string, rtc: number, sdp: string): void {
		// A new data channel (a rejoin) starts without media: the sender loads again.
		closeConnection();
		stopLoad();
		let pc: PeerConnectionLike;
		try {
			pc = deps.createPeerConnection(RTC_CONFIG);
		} catch {
			deps.show("failed");
			return;
		}
		const c: Connection = { rtc, sender, pc, dc: null, open: false, heard: Date.now(), candidates: candidateQueue(pc) };
		conn = c;
		pc.addEventListener("icecandidate", (event) => {
			const candidate = candidateForWire(event.candidate);
			if (candidate && conn === c) signal(c.sender, { t: "cand", rtc, c: candidate });
		});
		pc.addEventListener("datachannel", (event) => {
			const dc = event.channel;
			if (conn !== c || c.dc || dc.label !== CHANNEL_LABEL) {
				dc.close();
				return;
			}
			wire(c, dc);
		});
		pc.addEventListener("connectionstatechange", () => {
			if (pc.connectionState === "failed") lose(c);
		});
		pc.setRemoteDescription({ type: "offer", sdp })
			.then(async () => {
				c.candidates.remoteSet();
				const local = await pc.createAnswer();
				if (typeof local.sdp !== "string") throw new Error("no SDP");
				await pc.setLocalDescription({ type: "answer", sdp: local.sdp });
				if (conn === c) signal(c.sender, { t: "answer", rtc, sdp: local.sdp });
			})
			.catch(() => {
				if (conn !== c) return;
				closeConnection();
				deps.show("failed");
			});
	}

	function wire(c: Connection, dc: DataChannelLike): void {
		c.dc = dc;
		dc.binaryType = "arraybuffer";
		dc.addEventListener("open", () => {
			if (conn !== c) return;
			c.open = true;
			c.heard = Date.now();
			clearTimeout(idle);
			deps.show(current ? current.state : "connected");
		});
		dc.addEventListener("close", () => lose(c));
		dc.addEventListener("message", (event) => {
			if (conn !== c) return;
			c.heard = Date.now();
			if (typeof event.data === "string") {
				const m = parseSenderControl(event.data);
				if (m) handle(m);
				return;
			}
			const frame = parseFrame(event.data);
			if (frame) current?.client.onFrame(frame.r, frame.payload);
		});
	}

	function closeConnection(): void {
		const c = conn;
		conn = null;
		if (!c) return;
		try {
			c.dc?.close();
		} catch {}
		try {
			c.pc.close();
		} catch {}
	}

	/** The data channel is gone: stop playing, wait a while for the sender to come back. */
	function lose(c: Connection): void {
		if (conn !== c) return;
		closeConnection();
		stopLoad();
		deps.show("lost");
		armIdle(deps.lostIdleMs ?? 30_000);
	}

	function end(state: ScreenState): void {
		if (disposed) return;
		closeConnection();
		stopLoad();
		deps.show(state);
		dispose();
		deps.stop();
	}

	function sendControl(m: ReceiverControl): void {
		const dc = conn?.dc;
		if (conn?.open && dc && dc.readyState === "open") {
			try {
				dc.send(encode(m));
			} catch {}
		}
	}

	// ------------------------------------------------ loads and commands

	function handle(m: SenderControl): void {
		switch (m.t) {
			case "load":
				startLoad(m);
				return;
			case "reply":
				current?.client.onReply(m.r, m.length);
				return;
			case "fail":
				current?.client.onFail(m.r);
				return;
			case "ping":
				return;
			case "bye":
				end("stopped");
				return;
		}
		const l = current;
		if (!l || m.id !== l.id) return;
		if (m.t === "play") media.play().catch(() => {});
		else if (m.t === "pause") media.pause();
		else if (m.t === "audio") {
			l.audio = m.audio;
			applyAudio(l);
		}
		else if (m.t === "seek") {
			// Still loading: the new target is what the loading status reports, and
			// where the element is put once its metadata is in.
			if (!l.loaded) {
				l.at = m.at / 1000;
				l.seekedToStart = false;
			}
			media.currentTime = m.at / 1000;
		}
		else {
			l.rate = m.rate;
			media.defaultPlaybackRate = m.rate;
			media.playbackRate = m.rate;
		}
		// Applied: the statuses from now on reflect it (the element's flags change at once).
		l.ack = Math.max(l.ack, m.seq);
		update(true);
	}

	function stopLoad(): void {
		const l = current;
		current = null;
		if (!l) return;
		l.client.close();
		l.stop?.();
		media.removeAttribute("src");
		media.load();
	}

	function startLoad(m: Extract<SenderControl, { t: "load" }>): void {
		stopLoad();
		const client = createByteClient(m.id, m.size, sendControl, nextReadId);
		const at = m.at / 1000;
		const l: Load = { id: m.id, client, stop: null, state: "loading", at, seekedToStart: at === 0, loaded: false, ack: m.seq, rate: m.rate, audio: m.audio };
		current = l;
		deps.show("loading");
		sendStatus();
		deps.serve(client.source, m.format).then(
			({ url, stop }) => {
				if (current !== l) {
					stop();
					return;
				}
				l.stop = stop;
				media.defaultPlaybackRate = m.rate;
				media.playbackRate = m.rate;
				// The media fragment starts there without decoding from 0 first
				// (l.at: a seek may have moved it while the URL was being made).
				media.src = l.at > 0 ? `${url}#t=${l.at}` : url;
				if (m.play) media.play().catch(() => {});
			},
			() => fail(l, "receiver"),
		);
	}

	/** Enable the track asked for, where the browser can (its tracks are known from `loadedmetadata`). */
	function applyAudio(l: Load): void {
		if (!pickAudio || current !== l) return;
		try {
			applyAudioChoice(media.audioTracks, l.audio);
		} catch {
			// A track list that doesn't behave: the default track plays.
		}
	}

	function fail(l: Load, code: ReceiverLoadFailure): void {
		if (current !== l) return;
		sendControl({ t: "failed", id: l.id, code });
		stopLoad();
		deps.show(code === "unsupported" ? "unsupported" : "failed");
	}

	const toMs = (seconds: number) => Math.round(Math.min(MAX_MS, Math.max(0, seconds * 1000)));

	/**
	 * The element's state now, from its own flags (`paused` changes as soon as
	 * play() or pause() is called, `seeking` with a seek): a status sent
	 * right after a command already reflects it. Wanting to play without
	 * the data to (`readyState` < HAVE_FUTURE_DATA, or seeking) is
	 * "buffering"; before the first frame of a load, "loading".
	 */
	function stateNow(l: Load): MediaState {
		if (!l.loaded && media.readyState >= 2) l.loaded = true;
		if (!l.loaded) return "loading";
		if (media.ended) return "ended";
		if (media.paused) return "paused";
		return media.seeking || media.readyState < 3 ? "buffering" : "playing";
	}

	function sendStatus(): void {
		const l = current;
		if (!l) return;
		l.state = stateNow(l);
		// Until the media has loaded its clock means nothing: the position asked for.
		const at = l.state === "loading" || !Number.isFinite(media.currentTime) ? toMs(l.at) : toMs(media.currentTime);
		const duration = Number.isFinite(media.duration) && media.duration > 0 ? toMs(media.duration) : null;
		const playing = l.state === "loading" || !Number.isFinite(media.playbackRate) ? l.rate : media.playbackRate;
		const rate = Math.min(MAX_RATE, Math.max(MIN_RATE, playing));
		statusesSent++;
		sendControl({ t: "status", id: l.id, state: l.state, at, duration, ack: l.ack, rate });
	}

	/** Report a change of state at once (`force`: also an unchanged one, after a command). */
	function update(force = false): void {
		const l = current;
		if (!l) return;
		const state = stateNow(l);
		if (state === l.state && !force) return;
		sendStatus();
		deps.show(state);
	}

	const on = (type: string, action: (l: Load) => void) =>
		media.addEventListener(type, () => {
			const l = current;
			if (!l) return;
			action(l);
			update();
		});
	on("loadedmetadata", (l) => {
		applyAudio(l);
		if (l.seekedToStart) return;
		l.seekedToStart = true;
		// Where the fragment was not honoured.
		if (Math.abs(media.currentTime - l.at) > 1) media.currentTime = l.at;
	});
	for (const type of ["loadeddata", "canplay", "playing", "waiting", "seeking", "seeked", "pause", "play", "ended"]) on(type, () => {});
	media.addEventListener("error", () => {
		const l = current;
		if (!l || !media.error) return;
		const code = MEDIA_ERRORS[media.error.code] ?? "network";
		// A decode error before the first frame is the TV not handling the file's codecs (every file is
		// tried, so this is the usual way a codec it lacks shows up): the sender hides the button for it.
		// After the first frame it is a fault in the stream, not a verdict on the format.
		const early = code === "decode" && !l.loaded && media.readyState < 2;
		fail(l, early ? "unsupported" : code);
	});

	/** The viewer's remote on the TV. */
	function local(command: LocalCommand): boolean {
		const l = current;
		if (disposed || !l || !l.loaded) return false;
		const before = statusesSent;
		switch (command.t) {
			case "toggle":
				if (media.paused || media.ended) media.play().catch(() => {});
				else media.pause();
				break;
			case "play":
				media.play().catch(() => {});
				break;
			case "pause":
				media.pause();
				break;
			case "seek": {
				if (!Number.isFinite(command.at)) return false;
				const end = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : Infinity;
				media.currentTime = Math.min(end, Math.max(0, command.at / 1000));
				break;
			}
		}
		// At once, with the current `ack`: the sender's machine follows a change made here
		// (unless the element's own event already reported it).
		if (statusesSent === before) update(true);
		return true;
	}

	function view(): ReceiverView | null {
		const l = current;
		if (!l) return null;
		const state = stateNow(l);
		const at = state === "loading" || !Number.isFinite(media.currentTime) ? toMs(l.at) : toMs(media.currentTime);
		const duration = Number.isFinite(media.duration) && media.duration > 0 ? toMs(media.duration) : null;
		let audio: ReceiverView["audio"] = null;
		try {
			audio = pickAudio ? audioInfo(media.audioTracks) : null;
		} catch {}
		return { state, at, duration, audio };
	}

	function dispose(): void {
		if (disposed) return;
		disposed = true;
		clearTimeout(idle);
		clearInterval(beat);
		closeConnection();
		stopLoad();
	}

	return { onSignal, local, view, audioTracks: pickAudio, dispose };
}
