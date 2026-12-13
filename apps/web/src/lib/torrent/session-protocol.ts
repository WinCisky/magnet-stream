// Messages between the page and the session worker. Both sides validate
// before trusting anything: a bad message is ignored, never interpreted.

import { validSdp } from "@magnet-stream/engine/ws-tracker";
import type { StoreErrorCode } from "./piece-file.ts";
import { MAX_LOOKUP_CAP_MS, MIN_LOOKUP_CAP_MS, type LookupFailure, type LookupProgress } from "./lookup-wait.ts";

const STORE_ERRORS: readonly StoreErrorCode[] = ["quota", "unverified", "range", "io", "unavailable", "busy"];

/** Largest piece a recovery accepts (the page keys blocks in 12 bits: 4096 × 16 KiB). */
export const MAX_PIECE = 64 * 1024 * 1024;
/** Stored pieces named in one `recover`. */
export const MAX_HAVE = 1_000_000;
/** Pieces being assembled reported in one `progress`. */
export const MAX_ASSEMBLING = 4096;
const MAX_BYTE = Number.MAX_SAFE_INTEGER;
/** Video bitrates accepted, bytes per second: 1 kB/s to 1 GB/s. */
export const MIN_BITRATE = 1_000;
export const MAX_BITRATE = 1_000_000_000;

export interface SessionFile {
	path: string;
	size: number;
	offset: number;
}

export interface SessionListing {
	infoHash: string;
	name: string;
	size: number;
	pieceLength: number;
	files: SessionFile[];
}

/** Where the verified info dict came from: session memory, the `/peers` stream's `info` line, a peer (BEP 9), or a .torrent file the user gave. */
export type MetadataOrigin = "cache" | "vps" | "peer" | "file";
const METADATA_ORIGINS: readonly MetadataOrigin[] = ["cache", "vps", "peer", "file"];

/** Largest .torrent file a `start` may carry (the engine's MAX_TORRENT_FILE_SIZE: the metadata cap plus 256 KiB). */
export const MAX_TORRENT_BYTES = 16 * 1024 * 1024 + 256 * 1024;

/** Dials of one class (ConnectionManager.diagnostics), failures by reason name. */
export interface DialStats {
	attempted: number;
	succeeded: number;
	failed: Record<string, number>;
}

export const DIAL_CLASSES = ["scout", "untried", "known"] as const;
export type DialClassName = (typeof DIAL_CLASSES)[number];

/** The `/peers` stream as the session read it (no addresses). */
export interface ScoutStreamStats {
	/** "idle": not asked (yet); "open": reading; "done": ended; "failed": the request failed. */
	state: "idle" | "open" | "done" | "failed";
	/** Streams read this session (a retry asks again). */
	streams: number;
	peers: number;
	/** What the scout said: alive (of which seeds), dead, not probed in time. */
	alive: number;
	seeds: number;
	dead: number;
	unknown: number;
	/** Lines dropped as malformed or out of range. */
	rejected: number;
	/** The `info` line: none yet, accepted (it ended the search), rejected (did not hash right), or late (the metadata was known already). */
	info: "none" | "accepted" | "rejected" | "late";
	/** Ms from the first request to its first peer line (null: none yet). */
	firstPeerMs: number | null;
}

/** What the session uploaded (M3-12): counts only. */
export interface UploadDiag {
	/** The "Share with peers" setting is on (and the engine can read the store). */
	enabled: boolean;
	/** Piece bytes sent to peers. */
	bytes: number;
	/** Peers we unchoke now. */
	unchoked: number;
	/** Upstream messages that carried only upload traffic. */
	messages: number;
}

/** The gateways a session's bytes go through (M4-08): the Cloudflare Durable Object, the VPS. */
export const GATEWAY_PATHS = ["cloudflare", "vps"] as const;
export type GatewayPathName = (typeof GATEWAY_PATHS)[number];
/** Where a session's bytes come from: a gateway, web seeds fetched directly (M5-02, BEP 19), or WebRTC peers (M5-03). */
export const DATA_PATHS = [...GATEWAY_PATHS, "webseed", "webrtc"] as const;
export type DataPathName = (typeof DATA_PATHS)[number];

/** Bytes through one gateway (or from web seeds) this session (counts only). */
export interface PathDiag {
	/** Block bytes received through it. */
	downloaded: number;
	/** Piece bytes sent to peers through it. */
	uploaded: number;
	/** Connections that came up on it. */
	connections: number;
}

/** By data path. (Records stored before M5-02 / M5-03 have no `webseed` / `webrtc`: read them with `?.`.) */
export type PathsDiag = Record<DataPathName, PathDiag>;

export function emptyPaths(): PathsDiag {
	return {
		cloudflare: { downloaded: 0, uploaded: 0, connections: 0 },
		vps: { downloaded: 0, uploaded: 0, connections: 0 },
		webseed: { downloaded: 0, uploaded: 0, connections: 0 },
		webrtc: { downloaded: 0, uploaded: 0, connections: 0 },
	};
}

/** Web seeds of a session (M5-02): counts and reason names only, never a URL. */
export interface WebSeedDiag {
	/** Web seeds accepted (http(s), public host, at most 4). */
	sources: number;
	/** URLs refused (scheme, host, credentials, over the limit). */
	refused: number;
	/** Attached now. */
	connected: number;
	/** Failures by reason (`network`: no CORS among others, `http_4xx`, `no_range`, …). */
	failures: Record<string, number>;
	/** Dropped for the session, by reason (`corrupt`: banned for bad data). */
	dropped: Record<string, number>;
}

export function emptyWebSeeds(): WebSeedDiag {
	return { sources: 0, refused: 0, connected: 0, failures: {}, dropped: {} };
}

/** Escalation to the VPS gateway (M4-06): `off` (no VPS gateway), `idle`, `joining`, `joined`, `unavailable`. */
export const ESCALATION_STATES = ["off", "idle", "joining", "joined", "left", "unavailable"] as const;
export type EscalationStateName = (typeof ESCALATION_STATES)[number];
export const ESCALATION_REASONS = ["few_peers", "slow"] as const;
export type EscalationReasonName = (typeof ESCALATION_REASONS)[number];

/** The escalation as the diagnostics keep it (counts only). */
export interface EscalationDiag {
	state: EscalationStateName;
	reason: EscalationReasonName | null;
	/** Ms from the session start to the escalation (null: none). */
	afterMs: number | null;
	/** WebSockets opened to the VPS gateway for it. */
	upgrades: number;
	/** Inbound peers it handed over this session. */
	accepted: number;
	/**
	 * The failed attempts on the VPS gateway, by outcome (M4-10). Required
	 * from the worker; absent in records from before it.
	 */
	attempts?: VpsAttemptsDiag;
}

/** The outcomes a failed attempt on the VPS gateway can have (M4-10). */
export const VPS_ATTEMPT_OUTCOMES = ["notOpened", "closed", "refused"] as const;
export type VpsAttemptOutcomeName = (typeof VPS_ATTEMPT_OUTCOMES)[number];

/**
 * Failed attempts on the VPS gateway (counts by cause, M4-10):
 * `notOpened` by why the WebSocket never opened (`error`, `timeout`,
 * `subprotocol`), `closed` (opened, then closed) by WebSocket close code
 * or `no_answer`, `refused` (the announce) by AnnounceStatus name.
 */
export type VpsAttemptsDiag = Record<VpsAttemptOutcomeName, Record<string, number>>;

export function emptyVpsAttempts(): VpsAttemptsDiag {
	return { notOpened: {}, closed: {}, refused: {} };
}

/** A cause name or a close code: lower-case letters, digits, `_` (never an address, nor `__proto__`). */
const ATTEMPT_KEY = /^[a-z0-9][a-z0-9_]{0,31}$/;
const MAX_ATTEMPT_KEYS = 16;

/**
 * Validate failed-attempt counts (from the worker or read back from
 * IndexedDB): the three outcomes, each at most 16 keys of the shape above
 * with non-negative integer counts. Anything else: null.
 */
export function parseVpsAttempts(value: unknown): VpsAttemptsDiag | null {
	const a = record(value);
	if (!a) return null;
	const out = emptyVpsAttempts();
	for (const outcome of VPS_ATTEMPT_OUTCOMES) {
		const counts = record(a[outcome]);
		if (!counts || Array.isArray(counts)) return null;
		const entries = Object.entries(counts);
		if (entries.length > MAX_ATTEMPT_KEYS) return null;
		for (const [k, v] of entries) {
			// (`constructor` fits the shape, but would read as inherited when merged.)
			if (!ATTEMPT_KEY.test(k) || k in Object.prototype || !count(v)) return null;
			out[outcome][k] = v as number;
		}
	}
	return out;
}

/** The session on a thin swarm, for the page (no addresses). */
export interface SwarmHealth {
	escalation: EscalationStateName;
	reason: EscalationReasonName | null;
	/** The rate has stayed under the video's bitrate for the notice delay. */
	belowBitrate: boolean;
	/** Peers connected now through the VPS gateway (inbound). */
	inbound: number;
	/** Bytes/s now, and the video's (0: not known). */
	rate: number;
	bitrate: number;
}

/** Where and when the session escalates (gateway-config.ts resolveEscalation). */
export interface EscalationStart {
	/** The VPS gateway; null: escalation off. */
	gatewayUrl: string | null;
	minDelivering: number;
	escalateAfterMs: number;
	warnAfterMs: number;
	/** Escalated, and the session's own peers enough this long: withdraw (absent: the engine's 10 min). */
	withdrawAfterMs?: number;
}

/** Session counters for the page's diagnostics (anonymous: counts and reason names only). */
export interface SessionDiag {
	dials: Record<DialClassName, DialStats>;
	connected: number;
	unchoked: number;
	delivering: number;
	seeds: number;
	firstUnchokeMs: number | null;
	metadata: { source: MetadataOrigin; ms: number } | null;
	sockets: number;
	upgrades: number;
	messages: number;
	recycles: number;
	untestedHighWater: number;
	scout: ScoutStreamStats;
	upload: UploadDiag;
	escalation: EscalationDiag;
	/** Bytes by the path that carried them: a gateway (M4-08), web seeds (M5-02) or WebRTC peers (M5-03). */
	paths: PathsDiag;
	/** Web seeds (M5-02). */
	webseeds: WebSeedDiag;
}

/** Ids of the page's RTCPeerConnections (one per offer or answer the engine asks for). */
const MAX_RTC_ID = 2 ** 31 - 1;

export type PageMessage =
	/**
	 * `capMs`: the lookup's hard cap (lookup-wait.ts; default 120 s).
	 * `upload`: the "Share with peers" setting (default off).
	 * `escalation`: the VPS gateway and thresholds (absent: escalation off).
	 * `webrtc`: the page makes RTCPeerConnections for the session (rtc-host.ts; absent: no WebRTC peers).
	 */
	| {
			type: "start";
			magnet: string;
			gatewayUrl: string;
			seedersUrl: string;
			capMs?: number;
			upload?: boolean;
			escalation?: EscalationStart;
			webrtc?: boolean;
			/** The bytes of the .torrent file the session was started from (IMP-01; `magnet` is the page's magnet of it). */
			torrent?: ArrayBuffer;
	  }
	/**
	 * WebRTC (M5-03): the data channel of RTCPeerConnection `rtc`, transferred
	 * to the worker (it opens there), the connection's local description
	 * once its ICE candidates are gathered, or its failure.
	 */
	| { type: "rtc-channel"; rtc: number; channel: RTCDataChannel }
	| { type: "rtc-local"; rtc: number; sdp: string }
	| { type: "rtc-failed"; rtc: number }
	/** The "Share with peers" setting changed. */
	| { type: "upload"; enabled: boolean }
	/** Look for the file list again after a failed lookup, in the same session. */
	| { type: "retry" }
	/**
	 * Recover torrent bytes [offset, offset + size) with the engine's
	 * deadline picker, from `position` (bytes into the range). `have`: pieces
	 * already stored. `save`: the worker stores verified pieces in OPFS.
	 */
	| { type: "recover"; id: number; offset: number; size: number; position: number; have: number[]; save: boolean }
	/** Bytes of a stored piece (answered by `read-result`). */
	| { type: "read"; req: number; piece: number }
	/** Close the store's files if nothing is being saved (a delete needs them), then answer `released`. */
	| { type: "release"; req: number }
	/** The viewer jumped to `byte` (into the range): requests outside the new window are cancelled. */
	| { type: "seek"; id: number; byte: number }
	/** Playback reached `byte`: the window follows (nothing is cancelled). */
	| { type: "position"; id: number; byte: number }
	/** A verified piece was lost from storage: fetch it again. */
	| { type: "lost"; id: number; piece: number }
	/**
	 * The video's average bitrate (bytes per second), once the player parsed
	 * the container: it sizes the picker's window and the socket threshold.
	 */
	| { type: "bitrate"; bytesPerSecond: number }
	/** Stop a recovery. */
	| { type: "end"; id: number }
	/** Nothing is being recovered: close the WebSockets, keep metadata and peers for a later want. */
	| { type: "idle" }
	| { type: "stop" };

export type WorkerMessage =
	| { type: "files"; listing: SessionListing; info: ArrayBuffer; source: MetadataOrigin }
	/** The lookup is still waiting: what it has tried so far. */
	| { type: "lookup"; progress: LookupProgress }
	/** The lookup gave up (the session stays: `retry` carries on). */
	| { type: "lookup-failed"; reason: LookupFailure; message: string; progress: LookupProgress }
	| { type: "diag"; diag: SessionDiag }
	| { type: "peers"; count: number }
	/** A verified piece of recovery `id`; `stored`: it is in OPFS too. */
	| { type: "piece"; id: number; piece: number; data: ArrayBuffer; stored: boolean }
	/** A stored piece's bytes, or null if it isn't stored. */
	| { type: "read-result"; req: number; piece: number; data: ArrayBuffer | null }
	| { type: "released"; req: number }
	/** Recovery `id` couldn't store a piece: "quota", "unavailable", "busy" or "io". */
	| { type: "store-error"; id: number; code: StoreErrorCode }
	/** Every piece of recovery `id` is verified. */
	| { type: "recovered"; id: number }
	/**
	 * Recovery `id` so far: pieces being assembled as flat
	 * [piece, blocks received, blocks] triples, session bytes received,
	 * peers connected, pieces that failed verification, duplicate requests
	 * and cancels sent, the picker's playback window in bytes and the rate
	 * under which another socket opens (0: none).
	 */
	| {
			type: "progress";
			id: number;
			assembling: number[];
			bytes: number;
			live: number;
			hashFailures: number;
			banned: number;
			hedges: number;
			cancels: number;
			windowBytes: number;
			rateThreshold: number;
	  }
	/**
	 * The tunnel so far: upgrades attempted and WebSocket messages sent
	 * (billing), peers known and peers that delivered data.
	 */
	| { type: "stats"; upgrades: number; messages: number; known: number; delivered: number }
	/** The session on a thin swarm: escalation, a rate under the bitrate (while recovering). */
	| { type: "health"; health: SwarmHealth }
	/**
	 * WebRTC (M5-03): make RTCPeerConnection `rtc` (an offer of ours, or the
	 * answer to a peer's `offer`), give it the peer's answer, close it.
	 */
	| { type: "rtc-create"; rtc: number; offer?: string }
	| { type: "rtc-remote"; rtc: number; sdp: string }
	| { type: "rtc-close"; rtc: number }
	| { type: "error"; message: string };

function record(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

/** A non-negative safe integer. */
function count(value: unknown): boolean {
	return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_BYTE;
}

function httpUrl(value: unknown): string | null {
	if (typeof value !== "string" || value.length > 2048) return null;
	try {
		const url = new URL(value);
		if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "ws:" && url.protocol !== "wss:") return null;
		return value;
	} catch {
		return null;
	}
}

const rtcId = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_RTC_ID;

/** A transferred RTCDataChannel (where the type exists: an instance of it). */
function dataChannel(value: unknown): value is RTCDataChannel {
	const RTC = (globalThis as { RTCDataChannel?: abstract new () => unknown }).RTCDataChannel;
	if (RTC) return value instanceof RTC;
	const c = record(value);
	return c !== null && typeof c.send === "function" && typeof c.close === "function" && typeof c.addEventListener === "function";
}

export function parsePageMessage(value: unknown): PageMessage | null {
	const msg = record(value);
	if (!msg) return null;
	if (msg.type === "rtc-channel") return rtcId(msg.rtc) && dataChannel(msg.channel) ? { type: "rtc-channel", rtc: msg.rtc as number, channel: msg.channel } : null;
	if (msg.type === "rtc-local") return rtcId(msg.rtc) && validSdp(msg.sdp) ? { type: "rtc-local", rtc: msg.rtc as number, sdp: msg.sdp } : null;
	if (msg.type === "rtc-failed") return rtcId(msg.rtc) ? { type: "rtc-failed", rtc: msg.rtc as number } : null;
	if (msg.type === "stop") return { type: "stop" };
	if (msg.type === "idle") return { type: "idle" };
	if (msg.type === "retry") return { type: "retry" };
	if (msg.type === "upload") return typeof msg.enabled === "boolean" ? { type: "upload", enabled: msg.enabled } : null;
	if (msg.type === "seek" || msg.type === "position") {
		if (!count(msg.id) || !count(msg.byte)) return null;
		return { type: msg.type, id: msg.id as number, byte: msg.byte as number };
	}
	if (msg.type === "lost") return count(msg.id) && count(msg.piece) ? { type: "lost", id: msg.id as number, piece: msg.piece as number } : null;
	if (msg.type === "end") return count(msg.id) ? { type: "end", id: msg.id as number } : null;
	if (msg.type === "bitrate") {
		const b = msg.bytesPerSecond;
		if (typeof b !== "number" || !Number.isFinite(b) || b < MIN_BITRATE || b > MAX_BITRATE) return null;
		return { type: "bitrate", bytesPerSecond: b };
	}
	if (msg.type === "start") {
		if (typeof msg.magnet !== "string" || msg.magnet.length === 0 || msg.magnet.length > 8 * 1024) return null;
		const gatewayUrl = httpUrl(msg.gatewayUrl);
		const seedersUrl = httpUrl(msg.seedersUrl);
		if (!gatewayUrl || !seedersUrl) return null;
		if (msg.upload !== undefined && typeof msg.upload !== "boolean") return null;
		if (msg.webrtc !== undefined && typeof msg.webrtc !== "boolean") return null;
		if (msg.torrent !== undefined && (!(msg.torrent instanceof ArrayBuffer) || msg.torrent.byteLength < 1 || msg.torrent.byteLength > MAX_TORRENT_BYTES)) return null;
		const upload = {
			...(msg.upload === undefined ? {} : { upload: msg.upload }),
			...(msg.webrtc === undefined ? {} : { webrtc: msg.webrtc }),
			...(msg.torrent === undefined ? {} : { torrent: msg.torrent as ArrayBuffer }),
		};
		let escalation = {};
		if (msg.escalation !== undefined) {
			const e = parseEscalationStart(msg.escalation);
			if (!e) return null;
			escalation = { escalation: e };
		}
		if (msg.capMs === undefined) return { type: "start", magnet: msg.magnet, gatewayUrl, seedersUrl, ...upload, ...escalation };
		const cap = msg.capMs;
		if (!Number.isInteger(cap) || (cap as number) < MIN_LOOKUP_CAP_MS || (cap as number) > MAX_LOOKUP_CAP_MS) return null;
		return { type: "start", magnet: msg.magnet, gatewayUrl, seedersUrl, capMs: cap as number, ...upload, ...escalation };
	}
	if (msg.type === "recover") {
		if (![msg.id, msg.offset, msg.size, msg.position].every(count)) return null;
		if (!Array.isArray(msg.have) || msg.have.length > MAX_HAVE || !msg.have.every(count)) return null;
		if (typeof msg.save !== "boolean") return null;
		return { type: "recover", id: msg.id as number, offset: msg.offset as number, size: msg.size as number, position: msg.position as number, have: msg.have as number[], save: msg.save };
	}
	if (msg.type === "read") return count(msg.req) && count(msg.piece) ? { type: "read", req: msg.req as number, piece: msg.piece as number } : null;
	if (msg.type === "release") return count(msg.req) ? { type: "release", req: msg.req as number } : null;
	return null;
}

export function parseWorkerMessage(value: unknown): WorkerMessage | null {
	const msg = record(value);
	if (!msg || typeof msg.type !== "string") return null;
	if (msg.type === "error") return typeof msg.message === "string" && msg.message.length < 300 ? { type: "error", message: msg.message } : null;
	if (msg.type === "rtc-create") {
		if (!rtcId(msg.rtc)) return null;
		if (msg.offer === undefined) return { type: "rtc-create", rtc: msg.rtc as number };
		return validSdp(msg.offer) ? { type: "rtc-create", rtc: msg.rtc as number, offer: msg.offer } : null;
	}
	if (msg.type === "rtc-remote") return rtcId(msg.rtc) && validSdp(msg.sdp) ? { type: "rtc-remote", rtc: msg.rtc as number, sdp: msg.sdp } : null;
	if (msg.type === "rtc-close") return rtcId(msg.rtc) ? { type: "rtc-close", rtc: msg.rtc as number } : null;
	if (msg.type === "peers") return Number.isInteger(msg.count) && (msg.count as number) >= 0 ? { type: "peers", count: msg.count as number } : null;
	if (msg.type === "stats") {
		const counts = [msg.upgrades, msg.messages, msg.known, msg.delivered];
		if (!counts.every((n) => Number.isInteger(n) && (n as number) >= 0)) return null;
		const [upgrades, messages, known, delivered] = counts as number[];
		return { type: "stats", upgrades, messages, known, delivered };
	}
	if (msg.type === "recovered") return count(msg.id) ? { type: "recovered", id: msg.id as number } : null;
	if (msg.type === "piece") {
		if (!count(msg.id) || !count(msg.piece)) return null;
		if (!(msg.data instanceof ArrayBuffer) || msg.data.byteLength < 1 || msg.data.byteLength > MAX_PIECE || typeof msg.stored !== "boolean") return null;
		return { type: "piece", id: msg.id as number, piece: msg.piece as number, data: msg.data, stored: msg.stored };
	}
	if (msg.type === "read-result") {
		if (!count(msg.req) || !count(msg.piece)) return null;
		if (msg.data !== null && (!(msg.data instanceof ArrayBuffer) || msg.data.byteLength < 1 || msg.data.byteLength > MAX_PIECE)) return null;
		return { type: "read-result", req: msg.req as number, piece: msg.piece as number, data: msg.data as ArrayBuffer | null };
	}
	if (msg.type === "released") return count(msg.req) ? { type: "released", req: msg.req as number } : null;
	if (msg.type === "store-error") {
		if (!count(msg.id) || !STORE_ERRORS.includes(msg.code as StoreErrorCode)) return null;
		return { type: "store-error", id: msg.id as number, code: msg.code as StoreErrorCode };
	}
	if (msg.type === "progress") {
		const counts = [msg.id, msg.bytes, msg.live, msg.hashFailures, msg.banned, msg.hedges, msg.cancels, msg.windowBytes, msg.rateThreshold];
		if (!counts.every(count)) return null;
		const a = msg.assembling;
		if (!Array.isArray(a) || a.length % 3 !== 0 || a.length > 3 * MAX_ASSEMBLING || !a.every(count)) return null;
		const [id, bytes, live, hashFailures, banned, hedges, cancels, windowBytes, rateThreshold] = counts as number[];
		return { type: "progress", id, assembling: a as number[], bytes, live, hashFailures, banned, hedges, cancels, windowBytes, rateThreshold };
	}
	if (msg.type === "files") {
		const listing = parseListing(msg.listing);
		if (!listing || !(msg.info instanceof ArrayBuffer) || msg.info.byteLength < 1 || msg.info.byteLength > 16 * 1024 * 1024) return null;
		if (!METADATA_ORIGINS.includes(msg.source as MetadataOrigin)) return null;
		return { type: "files", listing, info: msg.info, source: msg.source as MetadataOrigin };
	}
	if (msg.type === "lookup") {
		const progress = parseProgress(msg.progress);
		return progress ? { type: "lookup", progress } : null;
	}
	if (msg.type === "lookup-failed") {
		const progress = parseProgress(msg.progress);
		if (!progress || (msg.reason !== "exhausted" && msg.reason !== "cap" && msg.reason !== "tunnel")) return null;
		if (typeof msg.message !== "string" || msg.message.length > 300) return null;
		return { type: "lookup-failed", reason: msg.reason, message: msg.message, progress };
	}
	if (msg.type === "diag") {
		const diag = parseDiag(msg.diag);
		return diag ? { type: "diag", diag } : null;
	}
	if (msg.type === "health") {
		const health = parseHealth(msg.health);
		return health ? { type: "health", health } : null;
	}
	return null;
}

/** Longest escalation delay a start message may carry (1 h). */
const MAX_ESCALATION_MS = 3_600_000;

function parseEscalationStart(value: unknown): EscalationStart | null {
	const e = record(value);
	if (!e) return null;
	const gatewayUrl = e.gatewayUrl === null ? null : httpUrl(e.gatewayUrl);
	if (gatewayUrl === null && e.gatewayUrl !== null) return null;
	const ms = (v: unknown) => Number.isFinite(v) && (v as number) >= 0 && (v as number) <= MAX_ESCALATION_MS;
	if (!Number.isInteger(e.minDelivering) || (e.minDelivering as number) < 1 || (e.minDelivering as number) > 64) return null;
	if (!ms(e.escalateAfterMs) || !ms(e.warnAfterMs)) return null;
	if (e.withdrawAfterMs !== undefined && !ms(e.withdrawAfterMs)) return null;
	const withdraw = e.withdrawAfterMs === undefined ? {} : { withdrawAfterMs: e.withdrawAfterMs as number };
	return { gatewayUrl, minDelivering: e.minDelivering as number, escalateAfterMs: e.escalateAfterMs as number, warnAfterMs: e.warnAfterMs as number, ...withdraw };
}

function parseHealth(value: unknown): SwarmHealth | null {
	const h = record(value);
	if (!h) return null;
	if (!ESCALATION_STATES.includes(h.escalation as EscalationStateName)) return null;
	if (h.reason !== null && !ESCALATION_REASONS.includes(h.reason as EscalationReasonName)) return null;
	if (typeof h.belowBitrate !== "boolean" || ![h.inbound, h.rate, h.bitrate].every(count)) return null;
	return {
		escalation: h.escalation as EscalationStateName,
		reason: h.reason as EscalationReasonName | null,
		belowBitrate: h.belowBitrate,
		inbound: h.inbound as number,
		rate: h.rate as number,
		bitrate: h.bitrate as number,
	};
}

function parseEscalationDiag(value: unknown): EscalationDiag | null {
	const e = record(value);
	if (!e) return null;
	if (!ESCALATION_STATES.includes(e.state as EscalationStateName)) return null;
	if (e.reason !== null && !ESCALATION_REASONS.includes(e.reason as EscalationReasonName)) return null;
	if (!nullableCount(e.afterMs) || !count(e.upgrades) || !count(e.accepted)) return null;
	const attempts = parseVpsAttempts(e.attempts);
	if (!attempts) return null;
	return {
		state: e.state as EscalationStateName,
		reason: e.reason as EscalationReasonName | null,
		afterMs: e.afterMs as number | null,
		upgrades: e.upgrades as number,
		accepted: e.accepted as number,
		attempts,
	};
}

export function parsePaths(value: unknown): PathsDiag | null {
	const p = record(value);
	if (!p) return null;
	const out = emptyPaths();
	for (const name of DATA_PATHS) {
		const one = record(p[name]);
		if (!one || ![one.downloaded, one.uploaded, one.connections].every(count)) return null;
		out[name] = { downloaded: one.downloaded as number, uploaded: one.uploaded as number, connections: one.connections as number };
	}
	return out;
}

function parseProgress(value: unknown): LookupProgress | null {
	const p = record(value);
	if (!p) return null;
	const counts = [p.found, p.tried, p.connected, p.elapsedMs];
	if (!counts.every(count) || typeof p.discovering !== "boolean") return null;
	const [found, tried, connected, elapsedMs] = counts as number[];
	return { found, tried, connected, elapsedMs, discovering: p.discovering };
}

/** Reason names: what the engine and the gateway call a failure (never an address). */
const REASON = /^[a-z_]{1,32}$/;
const MAX_REASONS = 16;

function parseDials(value: unknown): DialStats | null {
	const d = record(value);
	if (!d || !count(d.attempted) || !count(d.succeeded)) return null;
	const failed = record(d.failed);
	if (!failed) return null;
	const entries = Object.entries(failed);
	if (entries.length > MAX_REASONS) return null;
	const out: Record<string, number> = {};
	for (const [k, v] of entries) {
		if (!REASON.test(k) || !count(v)) return null;
		out[k] = v as number;
	}
	return { attempted: d.attempted as number, succeeded: d.succeeded as number, failed: out };
}

const nullableCount = (v: unknown) => v === null || count(v);

function parseScout(value: unknown): ScoutStreamStats | null {
	const s = record(value);
	if (!s) return null;
	if (s.state !== "idle" && s.state !== "open" && s.state !== "done" && s.state !== "failed") return null;
	if (s.info !== "none" && s.info !== "accepted" && s.info !== "rejected" && s.info !== "late") return null;
	const counts = [s.streams, s.peers, s.alive, s.seeds, s.dead, s.unknown, s.rejected];
	if (!counts.every(count) || !nullableCount(s.firstPeerMs)) return null;
	const [streams, peers, alive, seeds, dead, unknown, rejected] = counts as number[];
	return { state: s.state, streams, peers, alive, seeds, dead, unknown, rejected, info: s.info, firstPeerMs: s.firstPeerMs as number | null };
}

export function parseDiag(value: unknown): SessionDiag | null {
	const d = record(value);
	if (!d) return null;
	const dialsIn = record(d.dials);
	if (!dialsIn) return null;
	const dials = {} as Record<DialClassName, DialStats>;
	for (const kind of DIAL_CLASSES) {
		const parsed = parseDials(dialsIn[kind]);
		if (!parsed) return null;
		dials[kind] = parsed;
	}
	const counts = [d.connected, d.unchoked, d.delivering, d.seeds, d.sockets, d.upgrades, d.messages, d.recycles, d.untestedHighWater];
	if (!counts.every(count) || !nullableCount(d.firstUnchokeMs)) return null;
	let metadata: SessionDiag["metadata"] = null;
	if (d.metadata !== null) {
		const m = record(d.metadata);
		if (!m || !METADATA_ORIGINS.includes(m.source as MetadataOrigin) || !count(m.ms)) return null;
		metadata = { source: m.source as MetadataOrigin, ms: m.ms as number };
	}
	const scout = parseScout(d.scout);
	if (!scout) return null;
	const u = record(d.upload);
	if (!u || typeof u.enabled !== "boolean" || ![u.bytes, u.unchoked, u.messages].every(count)) return null;
	const upload: UploadDiag = { enabled: u.enabled, bytes: u.bytes as number, unchoked: u.unchoked as number, messages: u.messages as number };
	const escalation = parseEscalationDiag(d.escalation);
	if (!escalation) return null;
	const paths = parsePaths(d.paths);
	if (!paths) return null;
	const webseeds = parseWebSeeds(d.webseeds);
	if (!webseeds) return null;
	const [connected, unchoked, delivering, seeds, sockets, upgrades, messages, recycles, untestedHighWater] = counts as number[];
	return {
		dials,
		connected,
		unchoked,
		delivering,
		seeds,
		firstUnchokeMs: d.firstUnchokeMs as number | null,
		metadata,
		sockets,
		upgrades,
		messages,
		recycles,
		untestedHighWater,
		scout,
		upload,
		escalation,
		paths,
		webseeds,
	};
}

/** Web seed counters (M5-02): counts, and reason names (never a URL), at most 16 each. */
export function parseWebSeeds(value: unknown): WebSeedDiag | null {
	const w = record(value);
	if (!w || ![w.sources, w.refused, w.connected].every(count)) return null;
	const failures = parseReasons(w.failures);
	const dropped = parseReasons(w.dropped);
	if (!failures || !dropped) return null;
	return { sources: w.sources as number, refused: w.refused as number, connected: w.connected as number, failures, dropped };
}

/** A web seed failure reason (`network`, `http_4xx`, …): lower-case letters, digits, `_`. */
export const WEB_SEED_REASON = /^[a-z][a-z0-9_]{0,31}$/;

function parseReasons(value: unknown): Record<string, number> | null {
	const r = record(value);
	if (!r) return null;
	const entries = Object.entries(r);
	if (entries.length > MAX_REASONS) return null;
	const out: Record<string, number> = {};
	for (const [k, v] of entries) {
		// (`constructor` fits the shape, but would read as inherited when merged.)
		if (!WEB_SEED_REASON.test(k) || k in Object.prototype || !count(v)) return null;
		out[k] = v as number;
	}
	return out;
}

function parseListing(value: unknown): SessionListing | null {
	const listing = record(value);
	if (!listing) return null;
	if (typeof listing.infoHash !== "string" || !/^[0-9a-f]{40}$/.test(listing.infoHash)) return null;
	if (typeof listing.name !== "string" || listing.name.length > 1024) return null;
	if (!Number.isInteger(listing.size) || (listing.size as number) < 0) return null;
	if (!Number.isInteger(listing.pieceLength) || (listing.pieceLength as number) < 1) return null;
	if (!Array.isArray(listing.files) || listing.files.length > 100_000) return null;
	const files: SessionFile[] = [];
	for (const raw of listing.files) {
		const file = record(raw);
		if (!file || typeof file.path !== "string" || file.path.length > 4096) return null;
		if (!Number.isInteger(file.size) || !Number.isInteger(file.offset)) return null;
		if ((file.size as number) < 0 || (file.offset as number) < 0) return null;
		files.push({ path: file.path, size: file.size as number, offset: file.offset as number });
	}
	return { infoHash: listing.infoHash, name: listing.name, size: listing.size as number, pieceLength: listing.pieceLength as number, files };
}
