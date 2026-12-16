// Test doubles for the Cast code (used by *.test.ts only, never bundled):
// - a data channel pair with a bufferedAmount and an optional link rate;
// - RTCPeerConnections that pair up through their SDP, in memory;
// - the Cast Web Sender SDK (CastContext / CastSession) whose sessions run
//   the real receiver session (receiver/session.ts) as the TV would, with a
//   fake <video> that reads the file through the receiver's byte source;
// - a page environment for the SDK loader (sdk.ts).

/* eslint-disable @typescript-eslint/no-explicit-any */

import type { ByteSource } from "../player/source.ts";
import type { CastByteSource } from "./byte-client.ts";
import { createReceiverSession, type ReceiverSession, type ScreenState } from "./receiver/session.ts";
import { streamNames } from "./receiver/stream-names.ts";
import type { CreatePeerConnection, DataChannelLike, PeerConnectionLike } from "./rtc.ts";
import type { CastEnvironment, PresentationAvailabilityLike } from "./sdk.ts";

type Listener = (event: any) => void;

class Emitter {
	private readonly listeners = new Map<string, Set<Listener>>();
	addEventListener(type: string, listener: Listener): void {
		if (!this.listeners.has(type)) this.listeners.set(type, new Set());
		this.listeners.get(type)!.add(listener);
	}
	removeEventListener(type: string, listener: Listener): void {
		this.listeners.get(type)?.delete(listener);
	}
	dispatch(type: string, event: any = {}): void {
		for (const l of [...(this.listeners.get(type) ?? [])]) l(event);
	}
	count(type: string): number {
		return this.listeners.get(type)?.size ?? 0;
	}
}

// ---------------------------------------------------------------- data channel

export class FakeChannel extends Emitter {
	readyState = "connecting";
	bufferedAmount = 0;
	bufferedAmountLowThreshold = 0;
	binaryType = "blob";
	peer: FakeChannel | null = null;
	/** Highest bufferedAmount seen. */
	maxBuffered = 0;
	/** Text messages sent, parsed. */
	readonly texts: any[] = [];
	/** Bytes delivered per tick (Infinity: everything). */
	rate = Infinity;
	/** Hold deliveries (a silent peer). */
	held = false;
	private readonly queue: (string | ArrayBuffer)[] = [];
	private scheduled = false;

	readonly label: string;

	constructor(label: string) {
		super();
		this.label = label;
	}

	send(data: string | ArrayBufferView): void {
		if (this.readyState !== "open") throw new DOMException("not open", "InvalidStateError");
		let copy: string | ArrayBuffer;
		if (typeof data === "string") {
			copy = data;
			try {
				this.texts.push(JSON.parse(data));
			} catch {
				this.texts.push(data);
			}
		} else {
			copy = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice().buffer;
		}
		this.bufferedAmount += typeof copy === "string" ? copy.length : copy.byteLength;
		this.maxBuffered = Math.max(this.maxBuffered, this.bufferedAmount);
		this.queue.push(copy);
		this.schedule();
	}

	private schedule(): void {
		if (this.scheduled || this.held) return;
		this.scheduled = true;
		setTimeout(() => this.deliver(), 0);
	}

	private deliver(): void {
		this.scheduled = false;
		if (this.held) return;
		let budget = this.rate;
		while (this.queue.length > 0 && budget > 0) {
			const data = this.queue.shift()!;
			const size = typeof data === "string" ? data.length : data.byteLength;
			budget -= size;
			const before = this.bufferedAmount;
			this.bufferedAmount -= size;
			if (this.peer?.readyState === "open") this.peer.dispatch("message", { data });
			if (before > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) this.dispatch("bufferedamountlow");
		}
		if (this.queue.length > 0) this.schedule();
	}

	release(): void {
		this.held = false;
		this.schedule();
	}

	open(): void {
		this.readyState = "open";
		this.dispatch("open");
	}

	close(): void {
		if (this.readyState === "closed") return;
		this.readyState = "closed";
		this.queue.length = 0;
		this.bufferedAmount = 0;
		this.dispatch("close");
		this.peer?.close();
	}
}

/** Two open channels, each the other's peer. */
export function channelPair(label = "bytes"): [FakeChannel, FakeChannel] {
	const a = new FakeChannel(label);
	const b = new FakeChannel(label);
	a.peer = b;
	b.peer = a;
	a.open();
	b.open();
	return [a, b];
}

// ---------------------------------------------------------------- RTCPeerConnection

export class FakePeerConnection extends Emitter {
	connectionState = "new";
	sctp = { maxMessageSize: 262_144 };
	channel: FakeChannel | null = null;
	remoteCandidates: unknown[] = [];
	/** setRemoteDescription calls. */
	remoteDescriptions = 0;
	private id = "";
	private answered = false;
	private readonly net: FakeNetwork;

	constructor(net: FakeNetwork) {
		super();
		this.net = net;
		net.all.push(this);
	}

	createDataChannel(label: string): FakeChannel {
		this.channel = new FakeChannel(label);
		return this.channel;
	}

	async createOffer() {
		this.id = `pc${++this.net.counter}`;
		this.net.offers.set(this.id, this);
		return { type: "offer", sdp: `v=0\r\no=- ${this.id} 2 IN IP4 127.0.0.1\r\n` };
	}

	async createAnswer() {
		return { type: "answer", sdp: `v=0\r\no=- answer-${this.id} 2 IN IP4 127.0.0.1\r\n` };
	}

	async setLocalDescription(_d: { type: string; sdp: string }) {
		setTimeout(() => {
			if (this.connectionState === "closed") return;
			this.dispatch("icecandidate", { candidate: { toJSON: () => ({ candidate: "candidate:1 1 udp 2122260223 0b1f.local 50000 typ host", sdpMid: "0", sdpMLineIndex: 0 }) } });
			this.dispatch("icecandidate", { candidate: null });
		}, 0);
	}

	async setRemoteDescription(d: { type: string; sdp: string }) {
		this.remoteDescriptions++;
		if (d.type === "offer") {
			const id = /o=- (pc\d+)/.exec(d.sdp)?.[1] ?? "";
			this.id = id;
			const offerer = this.net.offers.get(id);
			if (!offerer) throw new Error("unknown offer");
			this.net.answerers.set(id, this);
			return;
		}
		this.answered = true;
		const answerer = this.net.answerers.get(this.id);
		if (!answerer || !this.net.connect) return;
		setTimeout(() => this.connect(answerer), 5);
	}

	private connect(answerer: FakePeerConnection): void {
		if (this.connectionState === "closed" || answerer.connectionState === "closed" || !this.channel || !this.answered) return;
		const remote = new FakeChannel(this.channel.label);
		remote.peer = this.channel;
		this.channel.peer = remote;
		answerer.channel = remote;
		this.connectionState = answerer.connectionState = "connected";
		answerer.dispatch("datachannel", { channel: remote });
		remote.open();
		this.channel.open();
	}

	async addIceCandidate(c: unknown) {
		this.remoteCandidates.push(c);
	}

	close(): void {
		if (this.connectionState === "closed") return;
		this.connectionState = "closed";
		this.channel?.close();
	}
}

export interface FakeNetwork {
	counter: number;
	connect: boolean;
	offers: Map<string, FakePeerConnection>;
	answerers: Map<string, FakePeerConnection>;
	all: FakePeerConnection[];
	create: CreatePeerConnection;
}

/** Peer connections that connect (or, with `connect: false`, never do: ICE fails silently). */
export function fakeNetwork(connect = true): FakeNetwork {
	const net: FakeNetwork = {
		counter: 0,
		connect,
		offers: new Map(),
		answerers: new Map(),
		all: [],
		create: () => new FakePeerConnection(net) as unknown as PeerConnectionLike,
	};
	return net;
}

// ---------------------------------------------------------------- the file

/** A file in memory as the page's ByteSource; `reads` records each read. */
export function memorySource(bytes: Uint8Array, chunk = 100_000): ByteSource & { reads: [number, number][]; aborted: number } {
	const reads: [number, number][] = [];
	const source = {
		reads,
		aborted: 0,
		size: async () => bytes.length,
		async read(offset: number, into: Uint8Array, signal?: AbortSignal) {
			if (signal?.aborted) {
				source.aborted++;
				throw new DOMException("aborted", "AbortError");
			}
			reads.push([offset, into.length]);
			const n = Math.max(0, Math.min(into.length, chunk, bytes.length - offset));
			into.set(bytes.subarray(offset, offset + n));
			return n;
		},
	};
	return source;
}

export const testBytes = (n: number) => new Uint8Array(n).map((_, i) => (i * 31 + (i >> 8)) % 251);

// ---------------------------------------------------------------- the TV's <video>

/** A <video> that reads the head and the tail of its source (as a demuxer opening a file), then plays. */
export class FakeMedia extends Emitter {
	currentTime = 0;
	duration = NaN;
	paused = true;
	ended = false;
	seeking = false;
	readyState = 0;
	playbackRate = 1;
	defaultPlaybackRate = 1;
	error: { code: number } | null = null;
	/** `audioTracks`, where the "browser" has it (FakeTv `audioTracks`): set per load, the first enabled. */
	audioTracks: { enabled: boolean; language: string }[] | undefined = undefined;
	/** The languages of the file's audio tracks (with `audioTracks`). */
	fileAudio: string[] = ["ita", "eng"];
	/** The next load fails with this MediaError code. */
	failWith: number | null = null;
	/** What each load read: head and tail bytes. */
	readonly opened: { url: string; head: Uint8Array; tail: Uint8Array }[] = [];
	private current = "";
	private readonly sources: Map<string, CastByteSource>;

	constructor(sources: Map<string, CastByteSource>) {
		super();
		this.sources = sources;
	}

	get src(): string {
		return this.current;
	}

	set src(url: string) {
		this.current = url;
		this.readyState = 0;
		this.error = null;
		const [path, fragment] = url.split("#t=");
		if (fragment) this.currentTime = Number(fragment);
		void this.open(url, path);
	}

	private async open(url: string, path: string): Promise<void> {
		const source = this.sources.get(path);
		if (!source) return;
		if (this.failWith !== null) {
			this.error = { code: this.failWith };
			this.failWith = null;
			this.dispatch("error");
			return;
		}
		try {
			const size = await source.size();
			const read = async (offset: number, length: number) => {
				const out = new Uint8Array(length);
				let got = 0;
				while (got < length) {
					const n = await source.read(offset + got, out.subarray(got));
					if (n <= 0) break;
					got += n;
				}
				return out.subarray(0, got);
			};
			const head = await read(0, Math.min(size, 300_000));
			const tail = await read(Math.max(0, size - 70_000), Math.min(size, 70_000));
			if (this.current !== url) return;
			this.opened.push({ url, head, tail });
		} catch {
			if (this.current !== url) return;
			this.error = { code: 2 };
			this.dispatch("error");
			return;
		}
		this.duration = 120;
		this.readyState = 4;
		if (this.audioTracks) this.audioTracks = this.fileAudio.map((language, i) => ({ language, enabled: i === 0 }));
		this.dispatch("loadedmetadata");
		this.dispatch("loadeddata");
		this.dispatch("canplay");
		if (!this.paused) this.dispatch("playing");
	}

	play(): Promise<void> {
		this.paused = false;
		this.dispatch("play");
		if (this.readyState >= 3) this.dispatch("playing");
		return Promise.resolve();
	}

	pause(): void {
		if (this.paused) return;
		this.paused = true;
		this.dispatch("pause");
	}

	load(): void {
		this.readyState = 0;
		this.duration = NaN;
	}

	removeAttribute(_name: "src"): void {
		this.current = "";
	}
}

// ---------------------------------------------------------------- the Cast sender SDK, with a TV behind it

export const FRAMEWORK_CONSTANTS = {
	CastContextEventType: { CAST_STATE_CHANGED: "caststatechanged", SESSION_STATE_CHANGED: "sessionstatechanged" },
	CastState: { NO_DEVICES_AVAILABLE: "NO_DEVICES_AVAILABLE", NOT_CONNECTED: "NOT_CONNECTED", CONNECTING: "CONNECTING", CONNECTED: "CONNECTED" },
	SessionState: {
		NO_SESSION: "NO_SESSION",
		SESSION_STARTING: "SESSION_STARTING",
		SESSION_STARTED: "SESSION_STARTED",
		SESSION_START_FAILED: "SESSION_START_FAILED",
		SESSION_ENDING: "SESSION_ENDING",
		SESSION_ENDED: "SESSION_ENDED",
		SESSION_RESUMED: "SESSION_RESUMED",
	},
};

export interface TvOptions {
	/** How the picker ends: a device picked, or a chrome.cast.ErrorCode. */
	pick?: "ok" | "cancel" | "session_error" | "hang";
	/** The receiver page registers its namespace this long after the launch (sendMessage fails with invalid_parameter until then). Never: null. */
	launchMs?: number | null;
	deviceName?: string;
	/** The data channel connects. */
	connect?: boolean;
	/** The receiver's browser has `HTMLMediaElement.audioTracks`. Default false (as Chromium without its flag). */
	audioTracks?: boolean;
	/** The SDK's cast state when it is set up. Default NOT_CONNECTED. */
	castState?: string;
	/** Rewrites each receiver → sender message (a receiver speaking another protocol). */
	toSender?: (message: string) => string;
}

export class FakeSession extends Emitter {
	state = FRAMEWORK_CONSTANTS.SessionState.SESSION_STARTED;
	readonly messageListeners = new Set<(ns: string, message: string) => void>();
	readonly rejected: string[] = [];
	ended = 0;
	receiver: ReceiverSession | null = null;
	ready = false;
	private readonly tv: FakeTv;
	private readonly deviceName: string;

	constructor(tv: FakeTv, deviceName: string) {
		super();
		this.tv = tv;
		this.deviceName = deviceName;
	}

	getSessionState() {
		return this.state;
	}
	getCastDevice() {
		return { friendlyName: this.deviceName };
	}
	addMessageListener(_ns: string, listener: (ns: string, message: string) => void) {
		this.messageListeners.add(listener);
	}
	removeMessageListener(_ns: string, listener: (ns: string, message: string) => void) {
		this.messageListeners.delete(listener);
	}
	async sendMessage(ns: string, message: string) {
		if (this.state !== FRAMEWORK_CONSTANTS.SessionState.SESSION_STARTED) throw "session_error";
		if (!this.ready || !this.receiver) {
			this.rejected.push("invalid_parameter");
			throw "invalid_parameter";
		}
		const receiver = this.receiver;
		setTimeout(() => receiver.onSignal(message, "sender-1"), 1);
		this.tv.toReceiver.push({ ns, message });
	}
	/** A message from the receiver to the sender page. */
	deliver(message: string) {
		message = this.tv.options.toSender?.(message) ?? message;
		setTimeout(() => {
			for (const l of [...this.messageListeners]) l("ns", message);
		}, 1);
	}
	endSession(_stop: boolean) {
		if (this.state === FRAMEWORK_CONSTANTS.SessionState.SESSION_ENDED) return;
		this.ended++;
		this.tv.stopReceiver();
		this.state = FRAMEWORK_CONSTANTS.SessionState.SESSION_ENDED;
		setTimeout(() => this.tv.context.dispatch(FRAMEWORK_CONSTANTS.CastContextEventType.SESSION_STATE_CHANGED, { sessionState: FRAMEWORK_CONSTANTS.SessionState.SESSION_ENDED }), 2);
	}
}

export class FakeContext extends Emitter {
	options: any = null;
	castState = FRAMEWORK_CONSTANTS.CastState.NOT_CONNECTED;
	session: FakeSession | null = null;
	requests = 0;
	private readonly tv: FakeTv;

	constructor(tv: FakeTv) {
		super();
		this.tv = tv;
	}

	setOptions(options: any) {
		this.options = options;
	}
	getCastState() {
		return this.castState;
	}
	getCurrentSession() {
		return this.session;
	}
	requestSession(): Promise<unknown> {
		this.requests++;
		const pick = this.tv.options.pick ?? "ok";
		if (pick === "hang") return new Promise(() => {});
		return new Promise((resolve, reject) => {
			setTimeout(() => {
				if (pick !== "ok") {
					reject(pick);
					return;
				}
				this.session = this.tv.launch();
				resolve(undefined);
			}, 10);
		});
	}
	setCastState(state: string) {
		this.castState = state;
		this.dispatch(FRAMEWORK_CONSTANTS.CastContextEventType.CAST_STATE_CHANGED, { castState: state });
	}
}

/** The sender SDK's globals, and a TV whose receiver app is the real receiver session. */
export class FakeTv {
	readonly context: FakeContext;
	readonly net: FakeNetwork;
	readonly media: FakeMedia;
	readonly sources = new Map<string, CastByteSource>();
	readonly screen: ScreenState[] = [];
	readonly toReceiver: { ns: string; message: string }[] = [];
	readonly served: string[] = [];
	stopped = 0;
	private readonly nextName = streamNames();
	framework: any;
	chromeCast = { AutoJoinPolicy: { PAGE_SCOPED: "page_scoped", ORIGIN_SCOPED: "origin_scoped", TAB_AND_ORIGIN_SCOPED: "tab_and_origin_scoped" } };
	readonly options: TvOptions;

	constructor(options: TvOptions = {}) {
		this.options = options;
		this.context = new FakeContext(this);
		this.net = fakeNetwork(options.connect ?? true);
		this.media = new FakeMedia(this.sources);
		if (options.audioTracks) this.media.audioTracks = [];
		if (options.castState) this.context.castState = options.castState;
		this.framework = { ...FRAMEWORK_CONSTANTS, CastContext: { getInstance: () => this.context } };
	}

	get session(): FakeSession | null {
		return this.context.session;
	}

	/** The receiver's data channel (the answering side). */
	receiverChannel(): FakeChannel | null {
		return [...this.net.answerers.values()].at(-1)?.channel ?? null;
	}

	/** The sender's data channel (the offering side). */
	senderChannel(): FakeChannel | null {
		return [...this.net.offers.values()].at(-1)?.channel ?? null;
	}

	launch(): FakeSession {
		const session = new FakeSession(this, this.options.deviceName ?? "Living Room TV");
		session.receiver = createReceiverSession({
			sendSignal: (_senderId, text) => session.deliver(text),
			createPeerConnection: this.net.create,
			media: this.media,
			serve: async (source) => {
				const { token, n } = this.nextName();
				const url = `/stream/${token}/${n}`;
				this.sources.set(url, source);
				this.served.push(url);
				return { url, stop: () => this.sources.delete(url) };
			},
			show: (state) => this.screen.push(state),
			audioTracks: this.options.audioTracks === true,
			stop: () => {
				this.stopped++;
				if (session.state === FRAMEWORK_CONSTANTS.SessionState.SESSION_STARTED) session.endSession(true);
			},
		});
		const launchMs = this.options.launchMs === undefined ? 0 : this.options.launchMs;
		if (launchMs === 0) session.ready = true;
		else if (launchMs !== null) setTimeout(() => (session.ready = true), launchMs);
		return session;
	}

	stopReceiver(): void {
		const receiver = this.session?.receiver;
		if (this.session) this.session.receiver = null;
		receiver?.dispose();
	}
}

// ---------------------------------------------------------------- the page, for the SDK loader

export class FakeAvailability extends Emitter implements PresentationAvailabilityLike {
	value: boolean;

	constructor(value: boolean) {
		super();
		this.value = value;
	}
	set(value: boolean) {
		this.value = value;
		this.dispatch("change");
	}
}

export interface FakePage {
	env: CastEnvironment;
	/** Hide or show the page (fires `visibilitychange`). */
	setVisible(visible: boolean): void;
	scripts: { src: string; async: boolean; onerror: ((e: unknown) => void) | null }[];
	availability: FakeAvailability;
	urls: string[];
}

export const CHROME_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

/**
 * A page whose script loads run `onScript` (the SDK appearing: `tv` set →
 * its globals, then `__onGCastApiAvailable(true)`).
 */
export function fakePage(
	options: {
		tv?: FakeTv;
		available?: boolean;
		userAgent?: string;
		chrome?: boolean;
		presentation?: boolean;
		secure?: boolean;
		availabilityError?: string;
		/** The first this many script loads fail (network). */
		failScripts?: number;
		/** Each getAvailability() resolves a new object (as Chrome does for a new request) that starts with the page's value. */
		freshAvailability?: boolean;
	} = {},
): FakePage {
	let failures = options.failScripts ?? 0;
	const scripts: FakePage["scripts"] = [];
	const urls: string[] = [];
	const availability = new FakeAvailability(options.available ?? true);
	const win: any = {
		isSecureContext: options.secure ?? true,
		chrome: options.chrome === false ? undefined : {},
	};
	if (options.presentation !== false) {
		win.PresentationRequest = class {
			constructor(url: string) {
				urls.push(url);
			}
			getAvailability() {
				if (options.availabilityError) return Promise.reject(new DOMException("no", options.availabilityError));
				if (options.freshAvailability) {
					const fresh = new FakeAvailability(availability.value);
					availability.addEventListener("change", () => fresh.set(availability.value));
					return Promise.resolve(fresh);
				}
				return Promise.resolve(availability);
			}
		};
	}
	const nav: any = { userAgent: options.userAgent ?? CHROME_UA, platform: "Linux x86_64", maxTouchPoints: 0 };
	if (options.presentation !== false) nav.presentation = {};
	const visibility = new Emitter();
	const document = {
		visibilityState: "visible",
		addEventListener: (type: string, l: Listener) => visibility.addEventListener(type, l),
		removeEventListener: (type: string, l: Listener) => visibility.removeEventListener(type, l),
		createElement: () => ({ src: "", async: false, onerror: null }),
		head: {
			append(script: FakePage["scripts"][number]) {
				scripts.push(script);
				setTimeout(() => {
					if (!options.tv || failures-- > 0) {
						script.onerror?.({});
						return;
					}
					win.cast = { framework: options.tv.framework };
					win.chrome.cast = options.tv.chromeCast;
					win.__onGCastApiAvailable?.(true);
				}, 1);
			},
		},
	};
	const setVisible = (visible: boolean) => {
		document.visibilityState = visible ? "visible" : "hidden";
		visibility.dispatch("visibilitychange");
	};
	return { env: { window: win, navigator: nav, document }, scripts, availability, urls, setVisible };
}

export type { DataChannelLike };
