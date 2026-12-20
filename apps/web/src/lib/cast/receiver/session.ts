import { MAX_RATE, MIN_RATE } from "../../player/speed.ts";
import type { AudioChoice } from "../audio.ts";
import { applyAudioChoice, audioInfo, type AudioTrackListLike } from "./audio.ts";
import { createByteClient, type ByteClient, type CastByteSource } from "../byte-client.ts";
import { encode, MAX_ID, MAX_MS, parseFrame, parseSenderControl, parseSenderSignal, PROTOCOL_VERSION, type CastFormat, type MediaState, type ReceiverControl, type ReceiverLoadFailure, type ReceiverSignal, type SenderControl } from "../protocol.ts";
import { candidateForWire, candidateQueue, CHANNEL_LABEL, RTC_CONFIG, type CreatePeerConnection, type DataChannelLike, type PeerConnectionLike } from "../rtc.ts";

export type ScreenState = "ready" | "connecting" | "connected" | MediaState | "unsupported" | "failed" | "lost" | "stopped" | "outdated";

export interface MediaElementLike {
	src: string;
	currentTime: number;
	readonly duration: number;
	readonly paused: boolean;
	readonly ended: boolean;
	readonly seeking: boolean;
	readonly readyState: number;
	playbackRate: number;
	defaultPlaybackRate: number;
	readonly error: { code: number } | null;
	readonly audioTracks?: AudioTrackListLike;
	play(): Promise<void>;
	pause(): void;
	load(): void;
	removeAttribute(name: "src"): void;
	addEventListener(type: string, listener: () => void): void;
}

export interface ReceiverDeps {
	sendSignal(senderId: string, text: string): void;
	createPeerConnection: CreatePeerConnection;
	media: MediaElementLike;
	serve(source: CastByteSource, format: CastFormat): Promise<{ url: string; stop(): void }>;
	show(state: ScreenState): void;
	audioTracks?: boolean;
	stop(): void;
	startIdleMs?: number;
	lostIdleMs?: number;
}

export const STATUS_MS = 1_000;
export const RECEIVER_SILENCE_MS = 8_000;
const SENDER_ID_MAX = 256;

const MEDIA_ERRORS: Record<number, ReceiverLoadFailure> = { 1: "network", 2: "network", 3: "decode", 4: "unsupported" };

interface Connection {
	rtc: number;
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
	state: MediaState;
	at: number;
	seekedToStart: boolean;
	loaded: boolean;
	ack: number;
	rate: number;
	audio: AudioChoice | null;
}

export type LocalCommand = { t: "toggle" } | { t: "play" } | { t: "pause" } | { t: "seek"; at: number };

export interface ReceiverView {
	state: MediaState;
	at: number;
	duration: number | null;
	audio: { count: number; playing: number } | null;
}

export interface ReceiverSession {
	onSignal(raw: unknown, senderId: unknown): void;
	local(command: LocalCommand): boolean;
	view(): ReceiverView | null;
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

	function signal(to: string | null, m: ReceiverSignal): void {
		if (to) deps.sendSignal(to, encode(m));
	}

	function onSignal(raw: unknown, senderId: unknown): void {
		if (disposed || typeof senderId !== "string" || senderId.length === 0 || senderId.length > SENDER_ID_MAX) return;
		const m = parseSenderSignal(raw);
		if (!m) return;
		if (m.t === "hello") {
			controller = senderId;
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
				media.src = l.at > 0 ? `${url}#t=${l.at}` : url;
				if (m.play) media.play().catch(() => {});
			},
			() => fail(l, "receiver"),
		);
	}

	function applyAudio(l: Load): void {
		if (!pickAudio || current !== l) return;
		try {
			applyAudioChoice(media.audioTracks, l.audio);
		} catch {
		}
	}

	function fail(l: Load, code: ReceiverLoadFailure): void {
		if (current !== l) return;
		sendControl({ t: "failed", id: l.id, code });
		stopLoad();
		deps.show(code === "unsupported" ? "unsupported" : "failed");
	}

	const toMs = (seconds: number) => Math.round(Math.min(MAX_MS, Math.max(0, seconds * 1000)));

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
		const at = l.state === "loading" || !Number.isFinite(media.currentTime) ? toMs(l.at) : toMs(media.currentTime);
		const duration = Number.isFinite(media.duration) && media.duration > 0 ? toMs(media.duration) : null;
		const playing = l.state === "loading" || !Number.isFinite(media.playbackRate) ? l.rate : media.playbackRate;
		const rate = Math.min(MAX_RATE, Math.max(MIN_RATE, playing));
		statusesSent++;
		sendControl({ t: "status", id: l.id, state: l.state, at, duration, ack: l.ack, rate });
	}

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
		if (Math.abs(media.currentTime - l.at) > 1) media.currentTime = l.at;
	});
	for (const type of ["loadeddata", "canplay", "playing", "waiting", "seeking", "seeked", "pause", "play", "ended"]) on(type, () => {});
	media.addEventListener("error", () => {
		const l = current;
		if (!l || !media.error) return;
		const code = MEDIA_ERRORS[media.error.code] ?? "network";
		const early = code === "decode" && !l.loaded && media.readyState < 2;
		fail(l, early ? "unsupported" : code);
	});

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
