import {
	CLOSE_SLOT_GRACE_MS,
	DEFAULT_SOCKETS_PER_SESSION,
	FAILED_CONNECT_HOLD_MS,
	FailReason,
	MAX_CONNECTIONS_PER_SOCKET,
	PING_INTERVAL_MS,
	SessionCloseCode,
	Transport as TunnelTransportKind,
	formatAddress,
} from "@magnet-stream/tunnel-protocol";
import { Attribution, blockDigests, type AttributionOptions, type Verdict } from "./attribution.ts";
import type { MetadataMessage } from "./extension.ts";
import { HashFetcher } from "./hashes.ts";
import { bytesToHex } from "./magnet.ts";
import { Escalation, type EscalationConfig, type EscalationReason } from "./escalation.ts";
import { HolePuncher, type HolepunchConfig, type HolepunchMessage, type HolepunchStats } from "./holepunch.ts";
import { BLOCK_SIZE, geometryOf, type Metainfo } from "./metainfo.ts";
import { PeerBook, PexSource, type DialClass, type PeerEntry, type PeerOrigin } from "./peer-book.ts";
import type { ScoutFacts } from "./peers-stream.ts";
import { PeerConnection } from "./peer-connection.ts";
import { pieceSizeOf, type Geometry } from "./peer-wire.ts";
import { Picker, type BlockCancel, type PickedBlock, type PickerConfig, type PickerPeer } from "./picker.ts";
import { connectionScore, type ScoreFacts } from "./score.ts";
import { replacementVictim, requestAllowance, shouldAddSocket, type RateSample, type SlotView } from "./slots.ts";
import type { Transport } from "./transport.ts";
import {
	AnnounceStatus,
	TunnelAnnounceTimeoutError,
	TunnelClient,
	TunnelConnectError,
	TunnelOpenError,
	TunnelSessionError,
	failReasonName,
	type AcceptedPeer,
	type WebSocketFactory,
} from "./tunnel-client.ts";
import { UPLOAD_DEFAULTS, Uploader, type UploadOptions, type UploadStats } from "./upload.ts";
import { DEFAULT_BATCH_MS } from "./upstream.ts";
import { V2Verifier, verifierFor, type PieceVerifier } from "./verify.ts";
import { WebSeedTransport, webSeedUrls, type WebSeedPolicy } from "./webseed.ts";
import { WebPeers, type RtcTransport, type WebRtcOptions, type WebRtcStats } from "./webrtc.ts";

export const MAX_INFLIGHT_PER_SOCKET = 16 * 1024 * 1024;
export const MAX_UNTESTED_DIALS = 3;

const DEFAULT_WINDOW_MS = 30_000;
const DEFAULT_CHOKE_REPLACE_MS = 30_000;
const DEFAULT_DELIVERING_MS = 5_000;
const DEFAULT_RECONNECT_MS = 1_000;
const DEFAULT_STALL_MS = 60_000;
const DEFAULT_SWEEP_MS = 250;
const RATE_SAMPLE_MS = 1_000;
const DEFAULT_DIAL_INTERVAL_MS = 5_000;
const KEEPALIVE_AFTER_MS = 90_000;
const KEEPALIVE_ALONG_MS = 45_000;
const QUEUE_SECONDS = 8;
const INITIAL_DEPTH = 16;
const MIN_DEPTH = 4;
const ORPHAN_CACHE_BYTES = 32 * 1024 * 1024;
const USELESS_GRACE_MS = 3_000;
const RECYCLE_MIN_GAIN_MS = 5_000;
export const IDLE_SOCKET_MS = 25_000;
const ESCALATION_RATE_MS = 10_000;
const MAX_VPS_ATTEMPTS = 5;
const VPS_RETRY_MS = 5_000;

export interface EscalationOptions extends Partial<EscalationConfig> {
	gatewayUrl?: string;
	trackers?: readonly string[];
}

export type EscalationState = "off" | "idle" | "joining" | "joined" | "left" | "unavailable";

export interface SwarmHealth {
	escalation: EscalationState;
	reason: EscalationReason | null;
	belowBitrate: boolean;
	inbound: number;
	rate: number;
	bitrate: number;
}

export type GatewayPath = "cloudflare" | "vps";

export const GATEWAY_PATHS: readonly GatewayPath[] = ["cloudflare", "vps"];

export type DataPath = GatewayPath | "webseed" | "webrtc";

export const DATA_PATHS: readonly DataPath[] = ["cloudflare", "vps", "webseed", "webrtc"];

export interface WebSeedOptions {
	urls?: readonly string[];
	urlList?: boolean;
	httpsOnly?: boolean;
	fetch?: typeof fetch;
	concurrency?: number;
	maxRunBytes?: number;
	timeoutMs?: number;
	retryMs?: number;
	maxFailures?: number;
}

export interface WebSeedDiagnostics {
	sources: number;
	refused: number;
	connected: number;
	failures: Record<string, number>;
	dropped: Record<string, number>;
}

interface WebSeed {
	url: string;
	key: string;
	live: Live | undefined;
	transport: WebSeedTransport | undefined;
	failures: number;
	failuresTotal: number;
	retryAt: number;
	dropped: string | undefined;
	delivered: boolean;
}

const WEB_SEED_RETRY_MS = 5_000;
const WEB_SEED_MAX_FAILURES = 3;

export interface PathBytes {
	downloaded: number;
	uploaded: number;
	connections: number;
}

export interface ConnectionManagerOptions {
	gatewayUrl: string;
	gatewayPath?: GatewayPath;
	infoHash: Uint8Array;
	peerId?: Uint8Array;
	book?: PeerBook;
	allowPrivate?: boolean;
	batchMs?: number;
	pingIntervalMs?: number;
	rateThreshold?: number;
	socketRateFactor?: number;
	rateWindowMs?: number;
	maxSockets?: number;
	maxUntestedDials?: number;
	inflightLimit?: number;
	chokeReplaceAfterMs?: number;
	deliveringWindowMs?: number;
	reconnectDelayMs?: number;
	stallTimeoutMs?: number;
	sweepMs?: number;
	dialIntervalMs?: number;
	earlyWidth?: boolean;
	enoughDelivering?: number;
	maxRecycles?: number;
	recycleIntervalMs?: number;
	now?: () => number;
	factory?: WebSocketFactory;
	sessionId?: string;
	onExtensions?(conn: PeerConnection): void;
	onMetadata?(conn: PeerConnection, message: MetadataMessage): void;
	onPeerClose?(conn: PeerConnection): void;
	picker?: Partial<PickerConfig>;
	attribution?: AttributionOptions;
	onBan?(): void;
	upload?: UploadOptions;
	seedPatienceMs?: number;
	escalation?: EscalationOptions;
	holepunch?: Partial<HolepunchConfig> | false;
	webSeeds?: WebSeedOptions | false;
	webrtc?: WebRtcOptions;
}

export interface RecoverOptions {
	position?: number;
	windowBytes?: number;
	pieces?: readonly number[];
	have?: Iterable<number>;
	retries?: number;
	onPiece?(piece: number, data: Uint8Array): void;
}

export interface Recovery {
	readonly id: number;
	readonly firstPiece: number;
	readonly lastPiece: number;
	readonly done: Promise<boolean>;
	seek(byte: number): void;
	setPosition(byte: number): void;
	setWindowBytes(bytes: number | undefined): void;
	windowBytes(): number;
	assembling(): Array<[number, number, number]>;
	forget(piece: number): void;
	stop(): void;
}

interface RecoveryState {
	id: number;
	first: number;
	last: number;
	only: Set<number> | undefined;
	retries: number;
	onPiece: RecoverOptions["onPiece"];
	settle(complete: boolean): void;
}

export interface SessionDownloadOptions {
	pieces?: readonly number[];
	signal?: AbortSignal;
	onPiece?(piece: number, data: Uint8Array): void;
}

export interface SessionDownloadResult {
	verified: number[];
	corrupt: number[];
	missing: number[];
	bytes: number;
	messagesSent: number;
	inflightHighWater: number;
	sockets: number;
	hedges: number;
	duplicates: number;
	hashFailures: number;
	banned: number;
}

export interface BlockRequest {
	piece: number;
	begin: number;
	length: number;
}

type Block = BlockRequest;

interface PieceWork {
	buffer: Uint8Array;
	have: Uint8Array;
	got: number;
	attempts: number;
}

const DOWNLOAD_RETRIES = 3;

interface Sock {
	client: TunnelClient;
	path: GatewayPath;
	untested: number;
	untestedHeld: number[];
	emptySince: number;
	session: string;
}

function sessionTimedOut(error: Error | undefined): boolean {
	return error instanceof TunnelSessionError && error.code === SessionCloseCode.SESSION_TIMEOUT;
}

export interface DialCounts {
	attempted: number;
	succeeded: number;
	failed: Record<string, number>;
}

export interface ConnectionDiagnostics {
	dials: Record<DialClass, DialCounts>;
	connected: number;
	unchoked: number;
	delivering: number;
	seeds: number;
	firstUnchokeMs: number | null;
	metadata: { source: string; ms: number } | null;
	sockets: number;
	upgrades: number;
	messagesSent: number;
	untestedHighWater: number;
	recycles: number;
	upload: UploadDiagnostics;
	accepted: number;
	escalation: EscalationDiagnostics;
	holepunch: HolepunchStats;
	paths: Record<DataPath, PathBytes>;
	webseeds: WebSeedDiagnostics;
	webrtc: WebRtcStats;
}

export interface EscalationDiagnostics {
	state: EscalationState;
	reason: EscalationReason | null;
	afterMs: number | null;
	upgrades: number;
	belowBitrate: boolean;
	withdrawals: number;
	attempts: VpsAttempts;
}

export interface VpsAttempts {
	notOpened: Record<string, number>;
	closed: Record<string, number>;
	refused: Record<string, number>;
}

export type VpsAttemptOutcome = keyof VpsAttempts;

function closeCodeKey(code: number): string {
	return Number.isInteger(code) && code >= 1000 && code <= 4999 ? String(code) : "other";
}

export function announceStatusName(status: number): string {
	return (Object.entries(AnnounceStatus).find(([, v]) => v === status)?.[0] ?? "INTERNAL_ERROR").toLowerCase();
}

export function classifyVpsFailure(error: unknown): { outcome: "notOpened" | "closed"; key: string } {
	if (error instanceof TunnelConnectError) return { outcome: "notOpened", key: error.kind };
	if (error instanceof TunnelSessionError) return { outcome: "closed", key: closeCodeKey(error.code) };
	if (error instanceof TunnelAnnounceTimeoutError) return { outcome: "closed", key: "no_answer" };
	return { outcome: "notOpened", key: "error" };
}

export interface UploadDiagnostics {
	enabled: boolean;
	active: boolean;
	bytes: number;
	unchoked: number;
	messages: number;
	pieces: number;
	refused: number;
	metadataPieces: number;
}

const newDialCounts = (): DialCounts => ({ attempted: 0, succeeded: 0, failed: {} });

interface Live {
	key: string;
	sock: Sock | undefined;
	lane: object;
	path: DataPath;
	peer: PeerConnection;
	openedAt: number;
	unchokeMs: number | null;
	downloaded: number;
	lastBlockAt: number;
	rate: number;
	sampledBytes: number;
	failures: number;
}

const blockKey = (b: Block) => `${b.piece}:${b.begin}`;

export function newSessionId(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function tunnelUrl(gatewayUrl: string, sessionId: string): string {
	const raw = /^https?:/.test(gatewayUrl) ? gatewayUrl.replace(/^http/, "ws") : gatewayUrl;
	const url = new URL(raw);
	if (!url.pathname.endsWith("/v1/tunnel")) url.pathname = `${url.pathname.replace(/\/$/, "")}/v1/tunnel`;
	url.searchParams.set("session", sessionId);
	return url.toString();
}

export class ConnectionManager {
	readonly book: PeerBook;
	private primarySession: string;
	private vpsSession: string;
	private renewals = 0;
	private readonly opts: Required<
		Pick<
			ConnectionManagerOptions,
			| "batchMs"
			| "pingIntervalMs"
			| "rateWindowMs"
			| "maxSockets"
			| "maxUntestedDials"
			| "inflightLimit"
			| "chokeReplaceAfterMs"
			| "deliveringWindowMs"
			| "reconnectDelayMs"
			| "stallTimeoutMs"
			| "sweepMs"
			| "dialIntervalMs"
			| "earlyWidth"
			| "enoughDelivering"
			| "maxRecycles"
			| "recycleIntervalMs"
		>
	> &
		ConnectionManagerOptions;
	private readonly peerId: Uint8Array;
	private readonly pex = new PexSource();
	private readonly sockets: Sock[] = [];
	private readonly lives = new Map<string, Live>();
	private readonly samples: RateSample[] = [];
	private wantedSockets = 1;
	private opening: Promise<void> | undefined;
	private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	private reconnects = 0;
	private disconnectedAt = 0;
	private sessionOpen = false;
	private suspended = false;
	private readonly externalQueue: Block[] = [];
	private readonly externalHandlers = new Map<string, Set<(data: Uint8Array) => void>>();
	private readonly externalRequests = new Set<() => void>();
	private readonly orphans = new Map<string, Uint8Array>();
	private orphanBytes = 0;
	private sweepTimer: ReturnType<typeof setInterval> | undefined;
	private stopped = false;
	private settled = false;
	private downloading = false;
	private info: Metainfo | undefined;
	private geometry: Geometry | undefined;
	private verifier: PieceVerifier | undefined;
	private hashes: HashFetcher | undefined;
	private picker: Picker | undefined;
	private readonly recoveries = new Map<number, RecoveryState>();
	private wanted: number[] = [];
	private readonly assigned = new Map<string, { block: Block; live: Live }>();
	private readonly work = new Map<number, PieceWork>();
	private readonly verified = new Set<number>();
	private readonly corrupt = new Set<number>();
	private verifying = 0;
	private downloaded = 0;
	private sampleBytes = 0;
	private sampleAt = 0;
	private lastProgress = 0;
	private sentBefore = 0;
	private highWater = 0;
	private untestedHigh = 0;
	private deliveringClosed = 0;
	private peakSockets = 0;
	private upgradeAttempts = 0;
	private lastDialAt = 0;
	private startedAt = 0;
	private firstUnchokeAt = 0;
	private metadataInfo: { source: string; ms: number } | null = null;
	private readonly dialCounts: Record<DialClass, DialCounts> = { known: newDialCounts(), scout: newDialCounts(), untried: newDialCounts() };
	private recycles = 0;
	private lastRecycleAt = -Infinity;
	private resolveDownload: ((r: SessionDownloadResult) => void) | undefined;
	private rejectDownload: ((e: Error) => void) | undefined;
	private cancelsSent = 0;
	private hashFailureCount = 0;
	private readonly attribution: Attribution;
	private videoBitrate = 0;
	private readonly uploader: Uploader;
	private lazyBefore = 0;
	private announceTrackers: string[] | undefined;
	private acceptedCount = 0;
	private readonly escalation: Escalation;
	private readonly vpsUrl: string | undefined;
	private readonly vpsIsPrimary: boolean;
	private escalationState: EscalationState;
	private escalatedAt = 0;
	private vps: Sock | undefined;
	private vpsOpening = false;
	private vpsAttempts = 0;
	private vpsRetryAt = 0;
	private vpsUpgrades = 0;
	private readonly vpsFailures: VpsAttempts = { notOpened: {}, closed: {}, refused: {} };
	private vpsAnnouncing: Sock | undefined;
	private discovering = false;
	private readonly punch: HolePuncher | undefined;
	private readonly utpKeys = new Set<string>();
	private readonly punchedIn = new Set<string>();
	private readonly punched = new Set<string>();
	private readonly primaryPath: GatewayPath;
	private readonly pathBytes: Record<DataPath, PathBytes> = {
		cloudflare: { downloaded: 0, uploaded: 0, connections: 0 },
		vps: { downloaded: 0, uploaded: 0, connections: 0 },
		webseed: { downloaded: 0, uploaded: 0, connections: 0 },
		webrtc: { downloaded: 0, uploaded: 0, connections: 0 },
	};
	private webSeeds: WebSeed[] = [];
	private webSeedsRefused = 0;
	private readonly webSeedFailures: Record<string, number> = {};
	private readonly webSeedDrops: Record<string, number> = {};
	private readonly web: WebPeers | undefined;

	constructor(options: ConnectionManagerOptions) {
		if (options.infoHash.length !== 20) throw new RangeError("info-hash must be 20 bytes");
		this.opts = {
			batchMs: DEFAULT_BATCH_MS,
			pingIntervalMs: PING_INTERVAL_MS,
			rateWindowMs: DEFAULT_WINDOW_MS,
			maxSockets: DEFAULT_SOCKETS_PER_SESSION,
			maxUntestedDials: MAX_UNTESTED_DIALS,
			inflightLimit: MAX_INFLIGHT_PER_SOCKET,
			chokeReplaceAfterMs: DEFAULT_CHOKE_REPLACE_MS,
			deliveringWindowMs: DEFAULT_DELIVERING_MS,
			reconnectDelayMs: DEFAULT_RECONNECT_MS,
			stallTimeoutMs: DEFAULT_STALL_MS,
			sweepMs: DEFAULT_SWEEP_MS,
			dialIntervalMs: DEFAULT_DIAL_INTERVAL_MS,
			earlyWidth: true,
			enoughDelivering: 3,
			maxRecycles: 4,
			recycleIntervalMs: 20_000,
			...options,
		};
		this.opts.inflightLimit = Math.min(Math.max(1, this.opts.inflightLimit), MAX_INFLIGHT_PER_SOCKET);
		this.opts.maxSockets = Math.min(Math.max(1, this.opts.maxSockets), DEFAULT_SOCKETS_PER_SESSION);
		this.opts.maxUntestedDials = Math.min(Math.max(1, this.opts.maxUntestedDials), MAX_UNTESTED_DIALS);
		this.book = options.book ?? new PeerBook({ allowPrivate: options.allowPrivate === true, ...(options.now ? { now: options.now } : {}) });
		this.pex.start(this.book.sink);
		this.primarySession = options.sessionId ?? newSessionId();
		this.vpsSession = this.primarySession;
		this.peerId = options.peerId ?? ourPeerId();
		this.attribution = new Attribution(options.attribution);
		this.uploader = new Uploader(options.upload, () => this.now());
		this.escalation = new Escalation(options.escalation);
		this.vpsUrl = validGatewayUrl(options.escalation?.gatewayUrl);
		this.vpsIsPrimary = this.vpsUrl !== undefined && sameGateway(this.vpsUrl, options.gatewayUrl);
		this.escalationState = this.vpsUrl ? "idle" : "off";
		this.primaryPath = options.gatewayPath === "vps" || options.gatewayPath === "cloudflare" ? options.gatewayPath : this.vpsIsPrimary ? "vps" : "cloudflare";
		this.uploader.onSent = (key, bytes) => {
			const live = this.lives.get(key);
			if (live) this.pathBytes[live.path].uploaded += bytes;
		};
		this.punch = options.holepunch === false ? undefined : new HolePuncher(options.holepunch);
		const web = options.webrtc
			? new WebPeers(options.webrtc, {
					infoHash: this.opts.infoHash,
					peerId: this.peerId,
					want: () => this.wantsWebPeers(),
					counters: () => this.transferCounters(),
					connected: (key, transport) => this.onWebPeer(key, transport),
				})
			: undefined;
		this.web = web?.enabled ? web : undefined;
	}

	get webrtcPending(): number {
		return this.web?.pending ?? 0;
	}

	get webrtcStats(): WebRtcStats {
		return (
			this.web?.stats ?? { trackers: 0, trackersDropped: 0, announces: 0, offersSent: 0, offersReceived: 0, answersReceived: 0, answersSent: 0, connected: 0, failed: 0, refused: 0 }
		);
	}

	private wantsWebPeers(): boolean {
		return !this.stopped && !this.settled && !this.suspended && this.needMorePeers(this.now());
	}

	private transferCounters(): { left?: number; uploaded: number; downloaded: number } {
		const uploaded = this.uploader.stats.bytes;
		if (!this.info) return { uploaded, downloaded: this.downloaded };
		const have = Math.min(this.info.totalLength, this.verified.size * this.info.pieceLength);
		return { left: this.info.totalLength - have, uploaded, downloaded: this.downloaded };
	}

	private onWebPeer(key: string, transport: RtcTransport): void {
		if (this.stopped || this.settled || this.suspended || this.lives.has(key)) {
			transport.close();
			return;
		}
		this.attach(undefined, key, transport, "webrtc");
	}

	private startWeb(): void {
		if (!this.stopped && !this.suspended) this.web?.start();
	}

	get liveCount(): number {
		return this.lives.size;
	}

	get socketsOpen(): number {
		return this.sockets.length;
	}

	get downloadedBytes(): number {
		return this.downloaded;
	}

	get upgrades(): number {
		return this.upgradeAttempts;
	}

	get messagesSent(): number {
		return this.sentBefore + this.sockets.reduce((n, s) => n + s.client.stats.messagesSent, 0);
	}

	get uploadMessages(): number {
		return this.lazyBefore + this.sockets.reduce((n, s) => n + s.client.stats.lazyMessages, 0);
	}

	get uploadStats(): UploadStats {
		const s = this.uploader.stats;
		return { ...s, refused: { ...s.refused } };
	}

	get uploadUnchoked(): number {
		return this.uploader.unchoked;
	}

	uploadedTo(key: string): number {
		return this.uploader.uploadedTo(key);
	}

	setUpload(enabled: boolean): void {
		this.uploader.setEnabled(enabled);
	}

	offerPieces(pieces: Iterable<number>): void {
		for (const piece of pieces) this.uploader.offer(piece);
	}

	get inflightHighWater(): number {
		return this.highWater;
	}

	get cancels(): number {
		return this.cancelsSent;
	}

	get hashFailures(): number {
		return this.hashFailureCount;
	}

	get bannedPeers(): number {
		return this.attribution.banned;
	}

	get attributionCounts(): Attribution["counts"] {
		return { ...this.attribution.counts };
	}

	get pathStats(): Record<DataPath, PathBytes> {
		return { cloudflare: { ...this.pathBytes.cloudflare }, vps: { ...this.pathBytes.vps }, webseed: { ...this.pathBytes.webseed }, webrtc: { ...this.pathBytes.webrtc } };
	}

	get webSeedStats(): WebSeedDiagnostics {
		return {
			sources: this.webSeeds.length,
			refused: this.webSeedsRefused,
			connected: this.webSeeds.filter((s) => s.live !== undefined && this.lives.get(s.key) === s.live).length,
			failures: { ...this.webSeedFailures },
			dropped: { ...this.webSeedDrops },
		};
	}

	get holepunchStats(): HolepunchStats {
		const s = this.punch?.stats ?? { attempted: 0, connected: 0, failed: {}, unsolicited: 0 };
		return { ...s, failed: { ...s.failed } };
	}

	strikesOf(key: string): number {
		return this.attribution.strikesOf(key);
	}

	get hedges(): number {
		return this.picker?.hedgesSent ?? 0;
	}

	get inflight(): number {
		return Math.max(0, ...this.sockets.map((s) => this.socketInflight(s)), 0);
	}

	get untestedHighWater(): number {
		return this.untestedHigh;
	}

	get deliveringDropped(): number {
		return this.deliveringClosed;
	}

	diagnostics(): ConnectionDiagnostics {
		const now = this.now();
		let unchoked = 0;
		let delivering = 0;
		let seeds = 0;
		for (const live of this.lives.values()) {
			if (!live.peer.peerChoking) unchoked++;
			if (this.isDelivering(live, now)) delivering++;
			if (live.peer.isSeed) seeds++;
		}
		const copy = (c: DialCounts): DialCounts => ({ attempted: c.attempted, succeeded: c.succeeded, failed: { ...c.failed } });
		return {
			dials: { known: copy(this.dialCounts.known), scout: copy(this.dialCounts.scout), untried: copy(this.dialCounts.untried) },
			connected: this.lives.size,
			unchoked,
			delivering,
			seeds,
			firstUnchokeMs: this.firstUnchokeAt > 0 ? this.firstUnchokeAt - this.startedAt : null,
			metadata: this.metadataInfo ? { ...this.metadataInfo } : null,
			sockets: this.sockets.length,
			upgrades: this.upgradeAttempts,
			messagesSent: this.messagesSent,
			untestedHighWater: this.untestedHigh,
			recycles: this.recycles,
			accepted: this.acceptedCount,
			escalation: {
				state: this.escalationState,
				reason: this.escalation.reason ?? null,
				afterMs: this.escalatedAt > 0 ? this.escalatedAt - this.startedAt : null,
				upgrades: this.vpsUpgrades,
				belowBitrate: this.escalation.belowBitrate,
				withdrawals: this.escalation.withdrawals,
				attempts: {
					notOpened: { ...this.vpsFailures.notOpened },
					closed: { ...this.vpsFailures.closed },
					refused: { ...this.vpsFailures.refused },
				},
			},
			holepunch: this.holepunchStats,
			paths: this.pathStats,
			webseeds: this.webSeedStats,
			webrtc: this.webrtcStats,
			upload: {
				enabled: this.uploader.on,
				active: this.uploader.isActive,
				bytes: this.uploader.stats.bytes,
				unchoked: this.uploader.unchoked,
				messages: this.uploadMessages,
				pieces: this.uploader.availableCount,
				refused: this.uploader.stats.rejected + this.uploader.stats.ignored,
				metadataPieces: this.uploader.stats.metadataPieces,
			},
		};
	}

	async announce(trackers: readonly string[] = []): Promise<number> {
		if (this.stopped) throw new Error("stopped");
		if (this.sockets.length === 0) await this.openSocket();
		this.announceTrackers = [...trackers];
		const sock = this.sockets.find((s) => !s.client.closed);
		if (!sock) throw new Error("no tunnel socket");
		return this.announceOn(sock);
	}

	withdraw(): void {
		this.announceTrackers = undefined;
		for (const sock of this.sockets) sock.client.withdraw(this.opts.infoHash);
	}

	private announceOn(sock: Sock): Promise<number> {
		return sock.client.announce({ infoHash: this.opts.infoHash, peerId: this.peerId, trackers: this.announceTrackers ?? [] });
	}

	private onAccepted(sock: Sock, peer: AcceptedPeer): void {
		const key = `in:${peer.address}`;
		const duplicate = this.lives.has(key) || this.lives.has(peer.address);
		if (this.stopped || this.settled || sock.client.closed || bytesToHex(peer.infoHash) !== bytesToHex(this.opts.infoHash) || duplicate) {
			peer.transport.close();
			return;
		}
		this.acceptedCount++;
		if (this.punch?.pending(peer.address)) {
			this.punch.succeeded(peer.address);
			this.punched.add(peer.address);
			this.punchedIn.add(peer.address);
			this.book.markConnected(peer.address);
		}
		if (peer.peerTransport === TunnelTransportKind.UTP) this.utpKeys.add(key);
		this.attach(sock, key, peer.transport);
	}

	private markStarted(): void {
		if (this.startedAt === 0) this.startedAt = this.now();
	}

	setDiscovering(running: boolean): void {
		this.discovering = running;
	}

	swarmHealth(): SwarmHealth {
		let inbound = 0;
		if (this.vps) for (const live of this.lives.values()) if (live.sock === this.vps) inbound++;
		if (this.vpsIsPrimary) for (const live of this.lives.values()) if (live.key.startsWith("in:")) inbound++;
		return {
			escalation: this.escalationState,
			reason: this.escalation.reason ?? null,
			belowBitrate: this.escalation.belowBitrate,
			inbound,
			rate: Math.round(this.recentRate(this.now()) || 0),
			bitrate: Math.round(this.videoBitrate),
		};
	}

	private scoutExhausted(): boolean {
		if (this.discovering) return false;
		for (const p of this.book.entries()) {
			if (p.banned || this.book.dialClass(p) !== "scout") continue;
			if (p.state === "connecting") return false;
		}
		return !this.book.candidates(Infinity).some((p) => this.book.dialClass(p) === "scout");
	}

	private recentRate(now: number): number {
		let sum = 0;
		let n = 0;
		for (const s of this.samples) {
			if (s.at <= now - ESCALATION_RATE_MS) continue;
			sum += s.rate;
			n++;
		}
		return n > 0 ? sum / n : Number.NaN;
	}

	private viaEscalation(live: Live): boolean {
		return live.key.startsWith("in:") || this.utpKeys.has(live.key) || (this.vps !== undefined && live.sock === this.vps);
	}

	private escalationTick(now: number): void {
		const active = !this.stopped && !this.settled && !this.suspended && (this.recoveries.size > 0 || this.downloading);
		let delivering = 0;
		let ownDelivering = 0;
		let ownRate = 0;
		if (active) {
			for (const live of this.lives.values()) {
				if (!this.isDelivering(live, now)) continue;
				delivering++;
				if (this.viaEscalation(live)) continue;
				ownDelivering++;
				ownRate += live.rate;
			}
		}
		const verdict = this.escalation.update({
			now,
			active,
			delivering,
			scoutExhausted: active && this.scoutExhausted(),
			rate: this.recentRate(now),
			bitrate: this.videoBitrate,
			ownDelivering,
			ownRate,
		});
		if (verdict.withdraw && (this.escalationState === "joined" || this.escalationState === "joining")) {
			this.leaveSwarm();
			return;
		}
		if (verdict.escalate && (this.escalationState === "idle" || this.escalationState === "left")) {
			if (this.escalatedAt === 0) this.escalatedAt = now;
			this.escalationState = "joining";
			this.joinSwarm();
			return;
		}
		if (this.escalationState === "left" && this.vps && ![...this.lives.values()].some((l) => l.sock === this.vps)) this.retireVps();
		const wanted = this.escalationState === "joining" || this.escalationState === "joined";
		if (active && wanted && !this.vpsIsPrimary && !this.vps && !this.vpsOpening && now >= this.vpsRetryAt) this.joinSwarm();
	}

	private leaveSwarm(): void {
		this.escalationState = "left";
		this.vpsAttempts = 0;
		if (this.vpsIsPrimary) {
			this.withdraw();
			return;
		}
		const sock = this.vps;
		if (!sock) return;
		if (![...this.lives.values()].some((l) => l.sock === sock)) this.retireVps();
		else sock.client.withdraw(this.opts.infoHash);
	}

	private joinSwarm(): void {
		const trackers = [...(this.opts.escalation?.trackers ?? [])];
		if (this.vps && !this.vps.client.closed && !this.vpsIsPrimary) {
			const sock = this.vps;
			sock.client.announce({ infoHash: this.opts.infoHash, peerId: this.peerId, trackers }).then(
				(status) => {
					if (this.vps !== sock || this.escalationState !== "joining") return;
					if (status !== AnnounceStatus.ACTIVE) this.noteVps("refused", announceStatusName(status));
					this.escalationState = status === AnnounceStatus.ACTIVE ? "joined" : "unavailable";
				},
				(e: unknown) => {
					if (this.vps !== sock || this.escalationState !== "joining") return;
					if (!sock.client.closed) this.noteVpsFailure(e);
					this.escalationState = "unavailable";
				},
			);
			return;
		}
		if (this.vpsIsPrimary) {
			this.announce(trackers).then(
				(status) => {
					if (this.escalationState !== "joining") return;
					if (status !== AnnounceStatus.ACTIVE) this.noteVps("refused", announceStatusName(status));
					this.escalationState = status === AnnounceStatus.ACTIVE ? "joined" : "unavailable";
				},
				(e: unknown) => {
					if (this.escalationState !== "joining") return;
					this.noteVpsFailure(e);
					this.escalationState = "unavailable";
				},
			);
			return;
		}
		void this.openVps(trackers);
	}

	private async openVps(trackers: string[]): Promise<void> {
		if (!this.vpsUrl || this.vpsOpening || this.vps) return;
		this.vpsOpening = true;
		this.vpsUpgrades++;
		let sock: Sock | undefined;
		const session = this.vpsSession;
		try {
			const client = await TunnelClient.connect(tunnelUrl(this.vpsUrl, session), {
				factory: this.opts.factory,
				batchMs: this.opts.batchMs,
				timeoutMs: 10_000,
				lazyMs: this.opts.upload?.flushMs ?? UPLOAD_DEFAULTS.flushMs,
			});
			if (this.stopped || this.settled || this.suspended) {
				client.close();
				return;
			}
			const opened: Sock = { client, path: "vps", untested: 0, untestedHeld: [], emptySince: this.now(), session };
			sock = opened;
			this.vps = opened;
			client.onClose = (error) => this.onVpsClosed(opened, error);
			client.onAccept = (peer) => this.onAccepted(opened, peer);
			client.onAnnounced = (_infoHash, status) => {
				const announcing = this.escalationState === "joined" || this.escalationState === "joining";
				if (this.vps === opened && announcing && status !== AnnounceStatus.ACTIVE) {
					this.noteVps("refused", announceStatusName(status));
					this.escalationState = "unavailable";
				}
			};
			this.vpsAnnouncing = opened;
			const status = await client.announce({ infoHash: this.opts.infoHash, peerId: this.peerId, trackers });
			if (this.vpsAnnouncing === opened) this.vpsAnnouncing = undefined;
			if (this.vps !== opened) return;
			if (status === AnnounceStatus.ACTIVE) {
				this.escalationState = "joined";
				this.vpsAttempts = 0;
			} else {
				this.noteVps("refused", announceStatusName(status));
				this.escalationState = "unavailable";
				this.retireVps();
			}
		} catch (e) {
			const failed = sock === undefined || this.vpsAnnouncing === sock;
			if (sock && this.vpsAnnouncing === sock) this.vpsAnnouncing = undefined;
			if (this.stopped) return;
			if (failed) this.noteVpsFailure(e);
			if (sock && this.vps === sock) this.retireVps();
			this.vpsFailed();
		} finally {
			this.vpsOpening = false;
		}
	}

	private noteVps(outcome: VpsAttemptOutcome, key: string): void {
		const counts = this.vpsFailures[outcome];
		if (counts[key] === undefined && Object.keys(counts).length >= 16) return;
		counts[key] = (counts[key] ?? 0) + 1;
	}

	private noteVpsFailure(error: unknown): void {
		const { outcome, key } = classifyVpsFailure(error);
		this.noteVps(outcome, key);
	}

	private vpsFailed(): void {
		this.vpsAttempts++;
		if (this.vpsAttempts >= MAX_VPS_ATTEMPTS) this.escalationState = "unavailable";
		else this.vpsRetryAt = this.now() + VPS_RETRY_MS * 2 ** (this.vpsAttempts - 1);
	}

	private onVpsClosed(sock: Sock, error?: Error): void {
		if (this.vps !== sock) return;
		this.vps = undefined;
		const announcing = this.vpsAnnouncing === sock;
		if (sessionTimedOut(error) && !announcing) {
			this.renewVpsSession(sock.session);
			this.dropLivesOf(sock);
			this.vpsRetryAt = this.now();
			return;
		}
		if (!announcing && !this.stopped) this.noteVpsFailure(error ?? new TunnelSessionError(1005, "closed"));
		this.dropLivesOf(sock);
		if (!announcing && (this.escalationState === "joined" || this.escalationState === "joining")) this.vpsFailed();
	}

	private retireVps(): void {
		const sock = this.vps;
		if (!sock) return;
		this.vps = undefined;
		if (this.vpsAnnouncing === sock) this.vpsAnnouncing = undefined;
		sock.client.onClose = undefined;
		sock.client.close();
		this.dropLivesOf(sock);
	}

	private dropLivesOf(sock: Sock): void {
		for (const [key, live] of [...this.lives]) {
			if (live.sock !== sock) continue;
			this.lives.delete(key);
			this.uploader.remove(key);
			this.requeue(live);
			this.book.markClosed(key);
			this.liveGone(key);
		}
	}

	private liveGone(key: string): void {
		this.utpKeys.delete(key);
		for (const p of this.punch?.forgetRelay(key) ?? []) this.book.markNotDialled(p.target);
		if (key.startsWith("in:") && this.punchedIn.delete(key.slice(3))) this.book.markClosed(key.slice(3));
	}

	addPeers(addresses: readonly string[], origin: PeerOrigin = "manual", scouts?: readonly (ScoutFacts | undefined)[]): number {
		const n = this.book.addMany(addresses, origin, undefined, scouts);
		if (!this.stopped && (this.downloading || this.sockets.length > 0)) this.fill();
		return n;
	}

	connect(): Promise<void> {
		if (this.stopped) return Promise.reject(new Error("stopped"));
		this.sessionOpen = true;
		this.markStarted();
		this.armSweep();
		this.startWeb();
		return this.openSocket().then(() => this.fill());
	}

	setInfo(meta: Metainfo, source = "unknown", infoDict?: Uint8Array): void {
		if (meta.infoHash !== bytesToHex(this.opts.infoHash)) throw new Error("metadata does not match the session info-hash");
		if (this.info) return;
		this.info = meta;
		this.markStarted();
		this.metadataInfo = { source: source.slice(0, 32), ms: this.now() - this.startedAt };
		this.geometry = geometryOf(meta);
		const verifier = verifierFor(meta);
		this.verifier = verifier;
		this.picker = new Picker(this.geometry, this.opts.picker, (piece) => verifier.canVerify(piece));
		if (this.videoBitrate > 0) this.picker.setBitrate(this.videoBitrate);
		if (verifier instanceof V2Verifier) {
			this.hashes = new HashFetcher(verifier, { onLayer: () => this.pipeline() });
			for (const live of this.lives.values()) this.hashes.offer(live.peer);
		}
		for (const live of this.lives.values()) live.peer.setGeometry(this.geometry);
		this.uploader.setInfo(this.geometry, infoDict);
		this.setWebSeeds(meta);
	}

	private setWebSeeds(meta: Metainfo): void {
		const o = this.opts.webSeeds;
		if (o === false) return;
		const raw = [...new Set([...(o?.urls ?? []), ...(o?.urlList === false ? [] : (meta.urlList ?? []))])];
		const urls = webSeedUrls(raw, this.webSeedPolicy());
		this.webSeedsRefused = raw.length - urls.length;
		this.webSeeds = urls.map((url, i) => ({ url, key: `webseed:${i}`, live: undefined, transport: undefined, failures: 0, failuresTotal: 0, retryAt: 0, dropped: undefined, delivered: false }));
	}

	private webSeedPolicy(): WebSeedPolicy {
		const o = this.opts.webSeeds || undefined;
		const page = (globalThis as { location?: { protocol?: unknown } }).location?.protocol;
		return { httpsOnly: o?.httpsOnly ?? page === "https:", allowPrivate: this.opts.allowPrivate === true };
	}

	private webSeedTick(now: number): void {
		if (this.webSeeds.length === 0 || !this.info || this.stopped || this.settled || this.suspended) return;
		const wanted = this.recoveries.size > 0 || this.downloading || this.externalQueue.length > 0;
		for (const seed of this.webSeeds) {
			if (seed.dropped !== undefined) continue;
			if (seed.live) {
				if (this.lives.get(seed.key) === seed.live && !seed.live.peer.closed) continue;
				this.webSeedGone(seed, now);
				if (seed.dropped !== undefined) continue;
			}
			if (this.attribution.isBanned(seed.key)) {
				this.dropWebSeed(seed, "corrupt");
				continue;
			}
			if (wanted && now >= seed.retryAt) this.attachWebSeed(seed);
		}
	}

	private attachWebSeed(seed: WebSeed): void {
		const o = this.opts.webSeeds || undefined;
		const transport = new WebSeedTransport({
			url: seed.url,
			meta: this.info!,
			policy: this.webSeedPolicy(),
			...(o?.fetch ? { fetch: o.fetch } : {}),
			...(o?.concurrency !== undefined ? { concurrency: o.concurrency } : {}),
			...(o?.maxRunBytes !== undefined ? { maxRunBytes: o.maxRunBytes } : {}),
			...(o?.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
		});
		seed.transport = transport;
		this.attach(undefined, seed.key, transport, "webseed");
		seed.live = this.lives.get(seed.key);
	}

	private webSeedGone(seed: WebSeed, now: number): void {
		const delivered = (seed.live?.downloaded ?? 0) > 0;
		const failure = seed.transport?.failure;
		if (delivered || (seed.transport?.bytesRead ?? 0) > 0) seed.delivered = true;
		seed.live = undefined;
		seed.transport = undefined;
		if (this.attribution.isBanned(seed.key)) {
			this.dropWebSeed(seed, "corrupt");
			return;
		}
		if (!failure) {
			seed.retryAt = now;
			return;
		}
		this.webSeedFailures[failure.reason] = (this.webSeedFailures[failure.reason] ?? 0) + 1;
		seed.failures = delivered ? 1 : seed.failures + 1;
		seed.failuresTotal++;
		const o = this.opts.webSeeds || undefined;
		const max = Math.max(1, Math.floor(o?.maxFailures ?? WEB_SEED_MAX_FAILURES));
		const neverServed = failure.reason === "network" && !seed.delivered && seed.failuresTotal === 1;
		if (failure.permanent || neverServed || seed.failures >= max || seed.failuresTotal >= 4 * max) {
			this.dropWebSeed(seed, failure.reason);
			return;
		}
		seed.retryAt = now + Math.max(0, o?.retryMs ?? WEB_SEED_RETRY_MS) * 3 ** (seed.failures - 1);
	}

	private dropWebSeed(seed: WebSeed, reason: string): void {
		seed.dropped = reason;
		this.webSeedDrops[reason] = (this.webSeedDrops[reason] ?? 0) + 1;
	}

	setBitrate(bytesPerSecond: number): void {
		if (!(bytesPerSecond > 0) || !Number.isFinite(bytesPerSecond)) return;
		this.videoBitrate = bytesPerSecond;
		this.picker?.setBitrate(bytesPerSecond);
		const factor = this.opts.socketRateFactor ?? 2;
		if (factor > 0 && Number.isFinite(factor)) this.opts.rateThreshold = bytesPerSecond * factor;
	}

	get bitrate(): number {
		return this.videoBitrate;
	}

	get rateThreshold(): number | undefined {
		return this.opts.rateThreshold;
	}

	recover(range: { offset: number; size: number }, options: RecoverOptions = {}): Recovery {
		const picker = this.picker;
		if (!picker || !this.verifier) throw new Error("metadata is not known yet");
		if (this.stopped) throw new Error("stopped");
		if (this.suspended) this.resume();
		this.markStarted();
		this.startWeb();
		const have = new Set(options.have ?? []);
		for (const piece of have) {
			if (!Number.isInteger(piece) || piece < 0 || piece >= this.geometry!.pieceCount) continue;
			picker.markVerified(piece);
			this.verified.add(piece);
			this.uploader.offer(piece);
		}
		const id = picker.addTarget(range, { position: options.position, windowBytes: options.windowBytes, pieces: options.pieces });
		const { first, last } = picker.pieceRange(id)!;
		const only = options.pieces ? new Set(options.pieces) : undefined;
		// The session keeps no bytes: a piece verified for another recovery (two files can share one) comes again, unless the caller has it.
		for (let p = first; p <= last; p++) if ((!only || only.has(p)) && !have.has(p) && this.verified.delete(p)) picker.reset(p);
		let settle!: (complete: boolean) => void;
		const done = new Promise<boolean>((resolve) => {
			settle = resolve;
		});
		const state: RecoveryState = {
			id,
			first,
			last,
			only,
			retries: options.retries ?? Infinity,
			onPiece: options.onPiece,
			settle: (complete) => {
				if (!this.recoveries.delete(id)) return;
				const withdrawn = picker.removeTarget(id);
				this.withdrawn(withdrawn.cancels, withdrawn.dropped, false);
				settle(complete);
			},
		};
		this.recoveries.set(id, state);
		if (this.hashes && this.verifier instanceof V2Verifier) {
			const pieces: number[] = [];
			for (let p = first; p <= last; p++) if (!state.only || state.only.has(p)) pieces.push(p);
			this.hashes.want(this.verifier.missingLayers(pieces));
		}
		this.armSweep();
		this.lastProgress = this.now();
		const handle: Recovery = {
			id,
			firstPiece: first,
			lastPiece: last,
			done,
			seek: (byte) => {
				if (!this.recoveries.has(id)) return;
				const r = picker.seek(id, byte);
				this.withdrawn(r.cancels, r.dropped, true);
				this.lastProgress = this.now();
				this.pipeline();
			},
			setPosition: (byte) => {
				if (!this.recoveries.has(id)) return;
				picker.setPosition(id, byte);
				this.pipeline();
			},
			setWindowBytes: (bytes) => {
				if (this.recoveries.has(id)) picker.setWindowBytes(bytes, id);
			},
			windowBytes: () => picker.windowBytesOf(id),
			assembling: () => {
				const out: Array<[number, number, number]> = [];
				for (const piece of this.work.keys()) if (piece >= first && piece <= last) out.push([piece, picker.receivedBlocks(piece), picker.blocks(piece)]);
				return out;
			},
			forget: (piece) => {
				if (!this.recoveries.has(id) || !covers(state, piece) || !this.verified.delete(piece)) return;
				picker.reset(piece);
				this.pipeline();
			},
			stop: () => state.settle(false),
		};
		queueMicrotask(() => this.checkRecoveries());
		if (this.sockets.length === 0 && !this.opening) void this.openSocket().catch(() => this.scheduleReconnect());
		this.webSeedTick(this.now());
		this.pipeline();
		return handle;
	}

	private withdrawn(cancels: readonly BlockCancel[], dropped: readonly number[], urgent: boolean): void {
		for (const c of cancels) if (this.lives.get(c.peer)?.peer.cancel(c.piece, c.begin, urgent)) this.cancelsSent++;
		for (const piece of dropped) {
			this.work.delete(piece);
			this.attribution.clear(piece);
		}
	}

	requestBlocks(
		blocks: readonly BlockRequest[],
		opts: { signal?: AbortSignal; timeoutMs?: number; onBlock(piece: number, begin: number, data: Uint8Array): void },
	): Promise<{ received: number; missing: number }> {
		if (!this.geometry) return Promise.reject(new Error("metadata is not known yet"));
		if (this.stopped) return Promise.resolve({ received: 0, missing: blocks.length });
		if (this.suspended) this.resume();
		const pending = new Map<string, (data: Uint8Array) => void>();
		let received = 0;
		return new Promise((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				this.externalRequests.delete(finish);
				opts.signal?.removeEventListener("abort", finish);
				for (const [key, handler] of pending) this.cancelExternal(key, handler);
				resolve({ received, missing: pending.size });
			};
			const timer = setTimeout(finish, opts.timeoutMs ?? 20_000);
			this.externalRequests.add(finish);
			opts.signal?.addEventListener("abort", finish, { once: true });
			for (const block of blocks) {
				const key = blockKey(block);
				if (pending.has(key)) continue;
				const handler = (data: Uint8Array) => {
					if (!pending.delete(key)) return;
					received++;
					opts.onBlock(block.piece, block.begin, data);
					if (pending.size === 0) finish();
				};
				pending.set(key, handler);
				const kept = this.orphans.get(key);
				if (kept) {
					this.orphans.delete(key);
					this.orphanBytes -= kept.length;
					queueMicrotask(() => handler(kept));
					continue;
				}
				let handlers = this.externalHandlers.get(key);
				if (!handlers) this.externalHandlers.set(key, (handlers = new Set()));
				handlers.add(handler);
				if (!this.externalQueue.some((b) => blockKey(b) === key) && !this.assigned.has(key)) this.externalQueue.push(block);
			}
			this.lastProgress = this.now();
			this.webSeedTick(this.now());
			this.pipeline();
			if (pending.size === 0 || opts.signal?.aborted) finish();
		});
	}

	private cancelExternal(key: string, handler: (data: Uint8Array) => void): void {
		const handlers = this.externalHandlers.get(key);
		handlers?.delete(handler);
		if (handlers && handlers.size > 0) return;
		this.externalHandlers.delete(key);
		const at = this.externalQueue.findIndex((b) => blockKey(b) === key);
		if (at >= 0) this.externalQueue.splice(at, 1);
	}

	private keepOrphan(key: string, data: Uint8Array): void {
		if (this.orphans.has(key) || data.length > ORPHAN_CACHE_BYTES) return;
		this.orphans.set(key, data);
		this.orphanBytes += data.length;
		for (const [k, d] of this.orphans) {
			if (this.orphanBytes <= ORPHAN_CACHE_BYTES) break;
			this.orphans.delete(k);
			this.orphanBytes -= d.length;
		}
	}

	private armSweep(): void {
		if (this.sweepTimer !== undefined) return;
		this.lastProgress = this.now();
		this.sampleAt = this.lastProgress;
		this.sweepTimer = setInterval(() => this.sweep(), this.opts.sweepMs);
	}

	download(meta: Metainfo, options: SessionDownloadOptions = {}): Promise<SessionDownloadResult> {
		if (this.downloading) return Promise.reject(new Error("a download is already running"));
		if (meta.infoHash !== bytesToHex(this.opts.infoHash)) return Promise.reject(new Error("metadata does not match the session info-hash"));
		if (options.signal?.aborted) return Promise.reject(new Error("aborted"));
		this.setInfo(meta);
		this.markStarted();
		this.downloading = true;
		this.wanted = [...new Set(options.pieces ?? Array.from({ length: meta.pieceCount }, (_, i) => i))].filter(
			(p) => Number.isInteger(p) && p >= 0 && p < meta.pieceCount,
		);
		options.signal?.addEventListener("abort", () => this.fail(new Error("aborted")), { once: true });
		return new Promise((resolve, reject) => {
			this.resolveDownload = resolve;
			this.rejectDownload = reject;
			this.armSweep();
			if (this.wanted.length === 0) {
				queueMicrotask(() => this.finish());
				return;
			}
			const recovery = this.recover({ offset: 0, size: meta.totalLength }, { pieces: this.wanted, retries: DOWNLOAD_RETRIES, onPiece: options.onPiece });
			void recovery.done.then((complete) => {
				if (complete) this.finish();
			});
			void this.openSocket().then(
				() => this.fill(),
				(e: unknown) => {
					if (this.webSeeds.length === 0) {
						this.fail(e instanceof Error ? e : new Error("tunnel failed to open"));
						return;
					}
					if (this.sockets.length === 0 && this.disconnectedAt === 0) this.disconnectedAt = this.now();
					this.scheduleReconnect();
				},
			);
		});
	}

	stop(): void {
		this.stopped = true;
		this.cleanup();
		this.finish();
		this.endExternalRequests();
	}

	suspend(): void {
		if (this.stopped || this.suspended || this.downloading || this.recoveries.size > 0) return;
		this.suspended = true;
		this.sessionOpen = false;
		this.endExternalRequests();
		this.closeConnections();
	}

	private resume(): void {
		this.suspended = false;
		this.sessionOpen = true;
		this.armSweep();
		this.startWeb();
		void this.openSocket().catch(() => this.scheduleReconnect());
	}

	private endExternalRequests(): void {
		for (const finish of [...this.externalRequests]) finish();
	}

	private now(): number {
		return this.opts.now?.() ?? Date.now();
	}

	private async openSocket(): Promise<void> {
		if (this.stopped || this.sockets.length >= this.wantedSockets) return;
		if (this.opening) {
			await this.opening;
			return this.openSocket();
		}
		let release!: () => void;
		this.opening = new Promise((r) => {
			release = r;
		});
		try {
			this.upgradeAttempts++;
			const session = this.primarySession;
			const client = await TunnelClient.connect(tunnelUrl(this.opts.gatewayUrl, session), {
				factory: this.opts.factory,
				batchMs: this.opts.batchMs,
				timeoutMs: 10_000,
				lazyMs: this.opts.upload?.flushMs ?? UPLOAD_DEFAULTS.flushMs,
			});
			if (this.stopped || this.suspended) {
				client.close();
				return;
			}
			const sock: Sock = { client, path: this.primaryPath, untested: 0, untestedHeld: [], emptySince: this.now(), session };
			client.onClose = (error) => this.onSocketClosed(sock, error);
			client.onAccept = (peer) => this.onAccepted(sock, peer);
			if (this.announceTrackers && !this.sockets.some((s) => !s.client.closed && s.client.announcing > 0)) {
				this.announceOn(sock).catch(() => {});
			}
			this.sockets.push(sock);
			if (this.sockets.length > this.peakSockets) this.peakSockets = this.sockets.length;
			this.reconnects = 0;
			this.disconnectedAt = 0;
			this.lastProgress = this.now();
			this.fill();
		} finally {
			this.opening = undefined;
			release();
		}
		this.widen();
	}

	get sessionId(): string {
		return this.primarySession;
	}

	get sessionRenewals(): number {
		return this.renewals;
	}

	private renewPrimarySession(ended: string): void {
		if (this.primarySession !== ended) return;
		const next = newSessionId();
		this.primarySession = next;
		this.renewals++;
	}

	private renewVpsSession(ended: string): void {
		if (this.vpsSession !== ended) return;
		this.vpsSession = newSessionId();
		this.renewals++;
	}

	private onSocketClosed(sock: Sock, error?: Error): void {
		if (sessionTimedOut(error)) this.renewPrimarySession(sock.session);
		this.sentBefore += sock.client.stats.messagesSent;
		this.lazyBefore += sock.client.stats.lazyMessages;
		const i = this.sockets.indexOf(sock);
		if (i >= 0) this.sockets.splice(i, 1);
		if (this.sockets.length === 0) this.disconnectedAt = this.now();
		this.dropLivesOf(sock);
		if (!this.stopped && !this.settled && !this.suspended && (this.downloading || this.sessionOpen || this.recoveries.size > 0)) this.scheduleReconnect();
	}

	private scheduleReconnect(): void {
		if (this.reconnectTimer !== undefined || this.stopped) return;
		const delay = Math.min(30_000, this.opts.reconnectDelayMs * 2 ** Math.min(this.reconnects, 5));
		this.reconnects++;
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined;
			if (this.stopped || this.settled || this.suspended) return;
			void this.openSocket().then(
				() => this.fill(),
				() => this.scheduleReconnect(),
			);
		}, delay);
	}

	private sweep(): void {
		if (this.stopped || this.settled) return;
		const now = this.now();
		this.keepAlives();
		for (const sock of this.sockets) sock.client.pingIfIdle(now, this.opts.pingIntervalMs);
		this.vps?.client.pingIfIdle(now, this.opts.pingIntervalMs);
		this.noteRate(now);
		this.escalationTick(now);
		this.recycle(now);
		this.closeIdleSockets(now);
		this.uploadTick(now);
		const quiet =
			this.sockets.length > 0 || this.lives.size > 0
				? now - this.lastProgress
				: this.disconnectedAt > 0
					? Math.min(now - this.disconnectedAt, now - this.lastProgress)
					: 0;
		if (this.resolveDownload && quiet >= this.opts.stallTimeoutMs) {
			this.fail(new Error(`no progress for ${this.opts.stallTimeoutMs} ms`));
			return;
		}
		this.replace();
		this.fill();
		this.holepunchTick(now);
		this.webSeedTick(now);
		this.pipeline();
		this.checkRecoveries();
	}

	private uploadTick(now: number): void {
		const active = !this.stopped && !this.settled && !this.suspended && this.recoveries.size > 0;
		this.uploader.tick(active, (key) => this.lives.get(key)?.downloaded ?? 0, now);
	}

	private noteRate(now: number): void {
		if (now - this.sampleAt < RATE_SAMPLE_MS) return;
		const seconds = Math.max(0.001, (now - this.sampleAt) / 1000);
		for (const live of this.lives.values()) {
			const sample = (live.downloaded - live.sampledBytes) / seconds;
			live.sampledBytes = live.downloaded;
			if (live.downloaded === 0) continue;
			live.rate = live.rate === 0 ? sample : live.rate * 0.7 + sample * 0.3;
		}
		const rate = ((this.downloaded - this.sampleBytes) * 1000) / Math.max(1, now - this.sampleAt);
		this.samples.push({ at: now, rate });
		this.sampleAt = now;
		this.sampleBytes = this.downloaded;
		const cutoff = now - this.opts.rateWindowMs * 2;
		while (this.samples.length > 0 && this.samples[0].at < cutoff) this.samples.shift();
		const threshold = this.opts.rateThreshold;
		if (threshold === undefined) return;
		if (
			shouldAddSocket(this.samples, now, this.opts.rateWindowMs, threshold, this.wantedSockets, this.opts.maxSockets) &&
			this.sockets.length >= this.wantedSockets &&
			this.candidatesExceedSlots()
		) {
			this.wantedSockets++;
			void this.openSocket().catch(() => this.scheduleReconnect());
		}
	}

	private fill(): void {
		if (this.stopped || this.settled || this.suspended) return;
		const now = this.now();
		if (this.anyDelivering(now) && now - this.lastDialAt < this.opts.dialIntervalMs) return;
		let dialled = false;
		const exploring = this.exploringSockets(now);
		const untried = (p: PeerEntry) => this.book.dialClass(p) === "untried";
		for (;;) {
			const open = this.sockets.filter((s) => !s.client.closed && this.room(s) > 0);
			if (open.length === 0) break;
			const explorers = open.filter((s) => exploring.has(s) && this.untestedLoad(s, now) < this.opts.maxUntestedDials);
			const next = this.book.candidates(1, explorers.length > 0 ? undefined : untried)[0];
			if (!next) break;
			const pool = untried(next) ? explorers : open;
			const sock = pool.reduce((best, s) => {
				const by = this.untestedLoad(s, now) - this.untestedLoad(best, now);
				if (!untried(next) && by !== 0) return by < 0 ? s : best;
				return this.room(s) > this.room(best) ? s : best;
			});
			this.dial(sock, next);
			dialled = true;
		}
		if (dialled) this.lastDialAt = now;
		this.widen();
	}

	private needMorePeers(now: number): boolean {
		if (!this.info || this.downloaded === 0) return true;
		let delivering = 0;
		for (const live of this.lives.values()) if (this.isDelivering(live, now)) delivering++;
		if (delivering < this.opts.enoughDelivering) return true;
		const threshold = this.opts.rateThreshold;
		if (threshold === undefined) return false;
		const last = this.samples[this.samples.length - 1]?.rate ?? 0;
		const since = ((this.downloaded - this.sampleBytes) * 1000) / Math.max(1, now - this.sampleAt);
		return Math.max(last, since) < threshold;
	}

	private carrying(sock: Sock): boolean {
		for (const live of this.lives.values()) if (live.sock === sock && !live.peer.peerChoking) return true;
		return false;
	}

	private exploringSockets(now: number): Set<Sock> {
		if (!this.needMorePeers(now)) return new Set();
		const open = this.sockets.filter((s) => !s.client.closed);
		const idle = open.filter((s) => !this.carrying(s));
		if (idle.length > 0) return new Set(idle);
		let best: Sock | undefined;
		let fewest = Infinity;
		for (const s of open) {
			let n = 0;
			for (const live of this.lives.values()) if (live.sock === s && !live.peer.peerChoking) n++;
			if (n < fewest) {
				fewest = n;
				best = s;
			}
		}
		return new Set(best ? [best] : []);
	}

	private recycle(now: number): void {
		if (this.recycles >= this.opts.maxRecycles || this.opening || now - this.lastRecycleAt < this.opts.recycleIntervalMs) return;
		if (!this.needMorePeers(now)) return;
		const exploring = this.exploringSockets(now);
		for (const s of exploring) if (this.untestedLoad(s, now) < this.opts.maxUntestedDials && this.room(s) > 0) return;
		for (const sock of exploring) {
			if (sock.client.closed || sock.untested > 0) continue;
			if ([...this.lives.values()].some((l) => l.sock === sock)) continue;
			if (sock.client.connections - sock.client.heldSlots(now) > 0) continue;
			if (this.untestedLoad(sock, now) < this.opts.maxUntestedDials) continue;
			if (Math.min(...sock.untestedHeld) - now < RECYCLE_MIN_GAIN_MS) continue;
			if (!this.book.candidates(Infinity).some((p) => this.book.dialClass(p) === "untried")) return;
			this.recycles++;
			this.lastRecycleAt = now;
			this.retire(sock);
			void this.openSocket().catch(() => this.scheduleReconnect());
			return;
		}
	}

	private closeIdleSockets(now: number): void {
		for (const sock of [...this.sockets]) {
			if (sock.client.closed) continue;
			if (sock.client.connections > 0 || sock.client.accepted > 0 || sock.client.announcing > 0) {
				sock.emptySince = now;
				continue;
			}
			if (this.sockets.length <= 1 || this.opening || now - sock.emptySince < IDLE_SOCKET_MS) continue;
			this.retire(sock);
			this.wantedSockets = Math.max(1, Math.min(this.wantedSockets, this.sockets.length));
		}
	}

	private retire(sock: Sock): void {
		const i = this.sockets.indexOf(sock);
		if (i >= 0) this.sockets.splice(i, 1);
		this.sentBefore += sock.client.stats.messagesSent;
		this.lazyBefore += sock.client.stats.lazyMessages;
		sock.client.onClose = undefined;
		sock.client.close();
	}

	private untestedLoad(sock: Sock, now = this.now()): number {
		if (sock.untestedHeld.length > 0) sock.untestedHeld = sock.untestedHeld.filter((until) => until > now);
		return sock.untested + sock.untestedHeld.length;
	}

	private notDialableOn(sock: Sock, now = this.now()): ((p: PeerEntry) => boolean) | undefined {
		if (this.exploringSockets(now).has(sock) && this.untestedLoad(sock, now) < this.opts.maxUntestedDials) return undefined;
		return (p) => this.book.dialClass(p) === "untried";
	}

	private widen(): void {
		if (!this.opts.earlyWidth || this.opening || this.stopped || this.settled || this.suspended) return;
		if (this.sockets.length === 0 || this.sockets.length >= this.opts.maxSockets) return;
		const wantsData = !this.info || this.downloading || this.recoveries.size > 0 || this.externalQueue.length > 0;
		if (!wantsData || this.downloaded > 0) return;
		if (!this.candidatesExceedSlots()) return;
		this.wantedSockets = Math.max(this.wantedSockets, this.sockets.length + 1);
		void this.openSocket().catch(() => this.scheduleReconnect());
	}

	private candidatesExceedSlots(): boolean {
		const now = this.now();
		const exploring = this.exploringSockets(now);
		let free = 0;
		let untriedFree = 0;
		for (const sock of this.sockets) {
			if (sock.client.closed) continue;
			const room = this.room(sock);
			free += room;
			if (exploring.has(sock)) untriedFree += Math.min(room, Math.max(0, this.opts.maxUntestedDials - this.untestedLoad(sock, now)));
		}
		let others = 0;
		let untried = 0;
		for (const p of this.book.candidates(Infinity)) {
			if (this.book.dialClass(p) === "untried") untried++;
			else others++;
		}
		if (others > free) return true;
		return untried > Math.min(untriedFree, free - others);
	}

	private anyDelivering(now: number): boolean {
		for (const live of this.lives.values()) if (this.isDelivering(live, now)) return true;
		return false;
	}

	private keepAlives(): void {
		const now = Date.now();
		let due = false;
		for (const live of this.lives.values()) if (live.path !== "webseed" && now - live.peer.lastSentAt >= KEEPALIVE_AFTER_MS) due = true;
		if (!due) return;
		for (const live of this.lives.values()) if (live.path !== "webseed" && now - live.peer.lastSentAt >= KEEPALIVE_ALONG_MS) live.peer.sendKeepAlive();
	}

	private room(sock: Sock): number {
		return Math.max(0, Math.min(sock.client.maxConnections, MAX_CONNECTIONS_PER_SOCKET) - sock.client.connections);
	}

	private dial(sock: Sock, entry: PeerEntry): void {
		const kind = this.book.dialClass(entry);
		const untested = kind === "untried";
		const counts = this.dialCounts[kind];
		const failed = (why: string) => (counts.failed[why] = (counts.failed[why] ?? 0) + 1);
		this.book.markConnecting(entry.key);
		if (untested) {
			sock.untested++;
			const load = this.untestedLoad(sock);
			if (load > this.untestedHigh) this.untestedHigh = load;
		}
		const address = this.book.addressForOpen(entry.key);
		if (!address || sock.client.closed) {
			if (untested) sock.untested--;
			this.book.markFailed(entry.key, "forbidden_address");
			return;
		}
		counts.attempted++;
		const startedAt = this.now();
		void sock.client
			.open({ address, infoHash: this.opts.infoHash, peerId: this.peerId, timeoutMs: 20_000 })
			.then(
				(transport) => {
					counts.succeeded++;
					if (this.stopped || sock.client.closed || this.lives.has(entry.key)) {
						transport.close();
						if (!this.lives.has(entry.key)) this.book.markClosed(entry.key);
						return;
					}
					this.attach(sock, entry.key, transport);
				},
				(e: unknown) => {
					if (sock.client.closed) {
						failed("closed");
						this.book.markClosed(entry.key);
					} else if (e instanceof TunnelOpenError && e.reason === FailReason.TOO_MANY_CONNECTIONS) {
						failed("busy");
						this.book.markNotDialled(entry.key);
					} else {
						const reason = e instanceof TunnelOpenError ? failReasonName(e.reason) : "timeout";
						failed(reason);
						if (untested && reason === "timeout") sock.untestedHeld.push(startedAt + FAILED_CONNECT_HOLD_MS + CLOSE_SLOT_GRACE_MS);
						this.book.markFailed(entry.key, reason);
					}
				},
			)
			.finally(() => {
				if (untested) sock.untested = Math.max(0, sock.untested - 1);
			});
	}

	private utpSockets(): Sock[] {
		const all = this.vps ? [...this.sockets, this.vps] : this.sockets;
		return all.filter((s) => !s.client.closed && s.client.isAnnounced(this.opts.infoHash));
	}

	private isRelay(key: string, utp: readonly Sock[]): boolean {
		const live = this.lives.get(key);
		if (!live || live.peer.closed || !live.peer.supports("ut_holepunch")) return false;
		return (key.startsWith("in:") || this.utpKeys.has(key)) && live.sock !== undefined && utp.includes(live.sock);
	}

	private isPunchTarget(key: string): boolean {
		const entry = this.book.get(key);
		if (!entry || entry.banned || entry.reachableHint) return false;
		if (entry.connectedBefore && !this.punched.has(key)) return false;
		if (entry.state === "connecting" || entry.state === "connected") return false;
		if (this.lives.has(key) || this.lives.has(`in:${key}`)) return false;
		return this.book.addressForOpen(key) !== undefined;
	}

	private holepunchTick(now: number): void {
		const punch = this.punch;
		if (!punch) return;
		for (const p of punch.expired(now)) this.punchFailed(p.target, "timeout");
		const active = !this.stopped && !this.settled && !this.suspended && (this.recoveries.size > 0 || this.downloading);
		if (!active || !this.needMorePeers(now)) return;
		const utp = this.utpSockets();
		if (!utp.some((s) => this.room(s) > 0)) return;
		for (;;) {
			const p = punch.next(
				now,
				(relay) => this.isRelay(relay, utp),
				(target) => this.isPunchTarget(target),
			);
			if (!p) return;
			const address = this.book.addressForOpen(p.target)!;
			this.book.markConnecting(p.target);
			if (!this.lives.get(p.relay)!.peer.sendHolepunch({ type: "rendezvous", address })) this.punchFailed(p.target, "no_support");
		}
	}

	private onHolepunch(live: Live, message: HolepunchMessage): void {
		const punch = this.punch;
		if (!punch || this.stopped || this.settled) return;
		const target = formatAddress(message.address);
		if (message.type === "error") {
			const reason = punch.onError(live.key, target, message.error);
			if (reason !== undefined) this.markPunchFailed(target, reason);
			return;
		}
		if (message.type !== "connect" || !punch.onConnect(live.key, target, this.now())) return;
		const address = this.book.addressForOpen(target);
		const utp = this.utpSockets().filter((s) => this.room(s) > 0);
		const sock = utp.find((s) => s === live.sock) ?? utp[0];
		if (!address || !sock) {
			punch.fail(target, address ? "busy" : "forbidden_address");
			this.book.markNotDialled(target);
			return;
		}
		void sock.client
			.open({ address, infoHash: this.opts.infoHash, peerId: this.peerId, transport: TunnelTransportKind.UTP, urgent: true, timeoutMs: 20_000 })
			.then(
				(transport) => {
					const mine = punch.pending(target)?.phase === "dialling";
					if (!mine || this.stopped || this.settled || sock.client.closed || this.lives.has(target) || this.lives.has(`in:${target}`)) {
						transport.close();
						if (mine) {
							punch.fail(target, "closed");
							this.book.markNotDialled(target);
						}
						return;
					}
					punch.succeeded(target);
					this.punched.add(target);
					this.utpKeys.add(target);
					this.attach(sock, target, transport);
				},
				(e: unknown) => {
					if (punch.pending(target)?.phase !== "dialling") return;
					this.punchFailed(target, `open_${e instanceof TunnelOpenError ? failReasonName(e.reason) : "timeout"}`);
				},
			);
	}

	private punchFailed(target: string, reason: string): void {
		this.punch?.fail(target, reason);
		this.markPunchFailed(target, reason);
	}

	private markPunchFailed(target: string, reason: string): void {
		if (this.book.get(target)?.state !== "connecting") return;
		if (reason === "relay_closed" || reason === "busy") this.book.markNotDialled(target);
		else this.book.markFailed(target, `hp_${reason}`.slice(0, 32));
	}

	private attach(sock: Sock | undefined, key: string, transport: Transport, direct?: "webseed" | "webrtc"): void {
		const path: DataPath = sock?.path ?? direct ?? "webrtc";
		const live: Live = {
			key,
			sock,
			lane: undefined as unknown as object,
			path,
			peer: undefined as unknown as PeerConnection,
			openedAt: this.now(),
			unchokeMs: null,
			downloaded: 0,
			lastBlockAt: 0,
			rate: 0,
			sampledBytes: 0,
			failures: 0,
		};
		live.lane = sock ?? live;
		this.pathBytes[live.path].connections++;
		const peer = new PeerConnection(transport, {
			geometry: this.geometry,
			keepAliveMs: 0,
			reqq: this.opts.upload?.maxQueuedRequests ?? UPLOAD_DEFAULTS.maxQueuedRequests,
			bitfield: this.uploader.bitfield(),
			metadataSize: this.uploader.metadataSize,
			events: {
				request: (piece, begin, length) => {
					if (this.lives.get(key) === live) this.uploader.onRequest(key, piece, begin, length);
				},
				cancelRequest: (piece, begin, length) => this.uploader.onCancel(key, piece, begin, length),
				metadataRequest: (piece) => this.uploader.onMetadataRequest(key, piece),
				have: () => this.pipeline(),
				extensions: () => this.opts.onExtensions?.(peer),
				metadata: (message) => this.opts.onMetadata?.(peer, message),
				unchoke: () => {
					if (live.unchokeMs === null) live.unchokeMs = this.now() - live.openedAt;
					if (this.firstUnchokeAt === 0) this.firstUnchokeAt = this.now();
					this.lastProgress = this.now();
					this.pipeline();
				},
				choke: () => {
					if (this.lives.get(key) !== live) return;
					if (!peer.fast) this.requeue(live);
				},
				block: (piece, begin, data) => {
					if (this.lives.get(key) !== live) return;
					this.onBlock(live, piece, begin, data.slice());
				},
				reject: (piece, begin, length) => {
					if (this.lives.get(key) !== live) return;
					live.failures++;
					if (!this.requeueBlock({ piece, begin, length }, live)) this.withdrawn([], this.picker?.onReject(key, piece, begin, this.now()) ?? [], false);
					this.pipeline();
				},
				pex: (message) => {
					this.pex.ingest(message);
					this.punch?.learn(key, message.added, message.dropped);
					if (live.downloaded > 0) for (const a of message.added.slice(0, 100)) this.book.vouch(formatAddress({ family: a.family, ip: a.ip, port: a.port }));
					this.fill();
				},
				holepunch: (message) => {
					if (this.lives.get(key) === live) this.onHolepunch(live, message);
				},
				hashes: (request, hashes) => void this.hashes?.onHashes(peer, request, hashes),
				hashReject: (request) => this.hashes?.onReject(peer, request),
				close: () => {
					if (this.lives.get(key) !== live) return;
					this.lives.delete(key);
					this.uploader.remove(key);
					this.requeue(live);
					if (sock?.client.closed) this.book.markClosed(key);
					else if (live.path === "webseed") queueMicrotask(() => this.webSeedTick(this.now()));
					else this.book.markFailed(key, "remote_closed");
					this.liveGone(key);
					this.hashes?.onClose(peer);
					this.opts.onPeerClose?.(peer);
					if (sock && !sock.client.closed) this.fill();
				},
			},
		});
		live.peer = peer;
		this.lives.set(key, live);
		if (live.path !== "webseed") {
			this.uploader.add(key, peer, live.openedAt);
			this.book.markConnected(key);
		}
		this.hashes?.offer(peer);
		peer.interested();
		this.pipeline();
	}

	private replace(): void {
		if (this.book.candidates(1).length === 0) return;
		const now = this.now();
		for (const sock of this.sockets) {
			if (sock.client.closed || this.room(sock) > 0) continue;
			if (this.book.candidates(1, this.notDialableOn(sock, now)).length === 0) continue;
			const views = [...this.lives.values()].filter((l) => l.sock === sock).map((l) => this.view(l, now));
			const patience = this.opts.seedPatienceMs ?? 4 * this.opts.chokeReplaceAfterMs;
			const victim = replacementVictim(views, now, this.opts.chokeReplaceAfterMs, patience);
			if (!victim) continue;
			const live = this.lives.get(victim.key);
			if (!live || this.isDelivering(live, now)) continue;
			this.drop(live, victim.useless ? "useless" : live.peer.peerChoking ? "choked" : "slow");
			return;
		}
	}

	private isUseless(live: Live, now: number): boolean {
		if (!this.picker || now - live.openedAt < USELESS_GRACE_MS) return false;
		return this.picker.servesWanted((p) => live.peer.has(p)) === false;
	}

	private view(live: Live, now: number): SlotView {
		const delivering = this.isDelivering(live, now);
		const facts = this.facts(live);
		return {
			key: live.key,
			delivering,
			choked: live.peer.peerChoking,
			useless: !delivering && this.isUseless(live, now),
			slow: !delivering && !live.peer.peerChoking && live.downloaded > 0 && live.rate > 0 && live.rate < this.bestRate() / 4,
			downloaded: live.downloaded,
			score: connectionScore(facts, now),
			openedAt: live.openedAt,
			chokedSince: Math.max(live.openedAt, live.lastBlockAt),
			patient: live.peer.peerChoking && live.peer.isSeed,
		};
	}

	private facts(live: Live): ScoreFacts {
		const entry = this.book.get(live.key);
		return {
			reachable: true,
			seed: live.peer.isSeed || entry?.seedHint === true,
			unchokeMs: live.unchokeMs,
			rate: live.rate,
			blocks: Math.floor(live.downloaded / BLOCK_SIZE),
			lastBlockAt: live.lastBlockAt,
			consecutiveFailures: live.failures,
			pieces: live.peer.pieceCount,
			pieceCount: this.geometry?.pieceCount ?? 0,
			reqq: live.peer.reqq,
			rejects: live.peer.rejects,
		};
	}

	private bestRate(): number {
		let best = 0;
		for (const live of this.lives.values()) if (live.rate > best) best = live.rate;
		return best;
	}

	private isDelivering(live: Live, now = this.now()): boolean {
		return live.downloaded > 0 && now - live.lastBlockAt < this.opts.deliveringWindowMs;
	}

	private drop(live: Live, reason?: string): void {
		if (this.isDelivering(live) && reason !== "corrupt") this.deliveringClosed++;
		this.lives.delete(live.key);
		this.uploader.remove(live.key);
		this.requeue(live);
		if (reason) this.book.markFailed(live.key, reason);
		else this.book.markClosed(live.key);
		this.liveGone(live.key);
		live.peer.close();
	}

	private pipeline(): void {
		if (!this.geometry) return;
		if (this.externalQueue.length > 0) this.pipelineExternal();
		this.pipelinePicker();
	}

	private pipelineExternal(): void {
		for (const live of this.lives.values()) {
			if (live.peer.closed || live.peer.peerChoking) continue;
			const depth = queueDepth(live.rate, live.peer.reqq, this.opts.inflightLimit);
			const outstanding = live.peer.outstandingRequests;
			if (!needsRefill(outstanding, depth)) continue;
			const allowance = Math.min(
				requestAllowance({
					socketInflight: this.socketInflight(live.lane),
					limit: this.opts.inflightLimit,
					peerOutstanding: outstanding,
					peerReqq: live.peer.reqq,
					blockLength: BLOCK_SIZE,
				}),
				(depth - outstanding) * BLOCK_SIZE,
			);
			if (allowance < 1) continue;
			const queue = this.externalQueue;
			const batch: Block[] = [];
			let bytes = 0;
			for (let i = 0; i < queue.length; i++) {
				const block = queue[i];
				if (!live.peer.has(block.piece)) continue;
				if (bytes + block.length > allowance) break;
				batch.push(block);
				bytes += block.length;
				queue.splice(i, 1);
				i--;
			}
			if (batch.length === 0) continue;
			for (const block of batch) this.assigned.set(blockKey(block), { block, live });
			live.peer.request(batch.map((b) => [b.piece, b.begin, b.length]));
			this.noteInflight(live.lane);
		}
	}

	private pipelinePicker(): void {
		const picker = this.picker;
		if (!picker || picker.targetCount === 0 || this.lives.size === 0) return;
		const views: PickerPeer[] = [];
		const byKey = new Map<string, Live>();
		const remaining = new Map<object, number>();
		for (const live of this.lives.values()) {
			if (live.peer.closed) continue;
			byKey.set(live.key, live);
			views.push({ id: live.key, has: (p) => live.peer.has(p), rate: live.rate, reqq: live.peer.reqq, unchoked: !live.peer.peerChoking });
			if (!remaining.has(live.lane)) remaining.set(live.lane, Math.max(0, this.opts.inflightLimit - this.socketInflight(live.lane)));
		}
		const budget = (id: string) => {
			const live = byKey.get(id)!;
			const byQueue = Math.max(0, live.peer.reqq - live.peer.outstandingRequests) * BLOCK_SIZE;
			return Math.min(remaining.get(live.lane) ?? 0, byQueue);
		};
		const spent = (id: string, bytes: number) => {
			const lane = byKey.get(id)!.lane;
			remaining.set(lane, (remaining.get(lane) ?? 0) - bytes);
		};
		const now = this.now();
		const first = picker.plan(views, now, { budget, spent });
		const all = new Map<string, PickedBlock[]>(first);
		if (first.size > 0) {
			const touched = new Set([...first.keys()].map((id) => byKey.get(id)!.lane));
			const second = picker.plan(views, now, { budget, spent, eager: (id) => touched.has(byKey.get(id)!.lane) });
			for (const [id, blocks] of second) all.set(id, [...(all.get(id) ?? []), ...blocks]);
		}
		for (const [id, blocks] of all) {
			const live = byKey.get(id)!;
			live.peer.request(blocks.map((b) => [b.piece, b.begin, b.length]));
			this.noteInflight(live.lane);
		}
	}

	private socketInflight(lane: object): number {
		let n = 0;
		for (const live of this.lives.values()) if (live.lane === lane) n += live.peer.outstandingBytes;
		return n;
	}

	private noteInflight(lane: object): void {
		const n = this.socketInflight(lane);
		if (n > this.highWater) this.highWater = n;
	}

	private onBlock(live: Live, piece: number, begin: number, data: Uint8Array): void {
		const key = `${piece}:${begin}`;
		const external = this.assigned.get(key);
		const now = this.now();
		const ours = external?.live === live;
		const fromPicker = !ours && this.picker?.isRequested(live.key, piece, begin) === true;
		if (!ours && !fromPicker) return;
		this.lastProgress = now;
		live.downloaded += data.length;
		live.lastBlockAt = now;
		live.failures = 0;
		this.downloaded += data.length;
		this.pathBytes[live.path].downloaded += data.length;
		this.book.markDelivered(live.key, data.length);
		if (ours) {
			this.assigned.delete(key);
			const handlers = this.externalHandlers.get(key);
			this.externalHandlers.delete(key);
			if (!handlers || handlers.size === 0) this.keepOrphan(key, data);
			for (const handler of handlers ?? []) handler(data);
			this.pipeline();
			return;
		}
		const r = this.picker!.onBlock(live.key, piece, begin, data.length);
		this.withdrawn(r.cancels, [], false);
		if (r.fresh) {
			this.attribution.record(piece, begin / BLOCK_SIZE, this.picker!.blocks(piece), live.key);
			this.store(piece, begin, data);
		}
		this.pipeline();
	}

	private store(piece: number, begin: number, data: Uint8Array): void {
		const size = pieceSizeOf(this.geometry!, piece);
		let work = this.work.get(piece);
		if (!work) {
			work = { buffer: new Uint8Array(size), have: new Uint8Array(Math.ceil(size / BLOCK_SIZE)), got: 0, attempts: 0 };
			this.work.set(piece, work);
		}
		const index = Math.floor(begin / BLOCK_SIZE);
		if (work.have[index]) return;
		work.buffer.set(data.subarray(0, Math.min(data.length, size - begin)), begin);
		work.have[index] = 1;
		work.got += data.length;
		if (work.got >= size) void this.verify(piece, work);
	}

	private async verify(piece: number, work: PieceWork): Promise<void> {
		this.verifying++;
		const sources = this.attribution.take(piece);
		let ok: boolean;
		try {
			ok = (await this.verifier?.verify(piece, work.buffer)) === true;
		} catch {
			ok = false;
		}
		this.verifying--;
		if (this.settled || this.work.get(piece) !== work) return;
		this.work.delete(piece);
		const picker = this.picker!;
		if (ok) {
			this.verified.add(piece);
			this.withdrawn(picker.markVerified(piece), [], false);
			if (this.attribution.suspected(piece)) void this.settleSuspects(piece, work.buffer);
			for (const rec of [...this.recoveries.values()]) if (covers(rec, piece)) rec.onPiece?.(piece, work.buffer);
			this.uploader.offer(piece);
		} else {
			this.hashFailureCount++;
			const verdict = this.attribution.failed(piece, sources);
			const attempts = verdict.banned.length > 0 ? work.attempts : work.attempts + 1;
			const retries = Math.max(0, ...[...this.recoveries.values()].filter((r) => covers(r, piece)).map((r) => r.retries));
			if (attempts > retries) {
				this.corrupt.add(piece);
				picker.abandon(piece);
			} else {
				picker.reset(piece);
				if (verdict.isolate || picker.isolation(piece)) picker.isolate(piece, verdict.culprits);
				const again: PieceWork = { buffer: new Uint8Array(work.buffer.length), have: new Uint8Array(work.have.length), got: 0, attempts };
				this.work.set(piece, again);
			}
			if (verdict.attempt !== undefined) void this.investigate(piece, work.buffer, sources, verdict.attempt);
			this.applyVerdict(verdict);
		}
		this.checkRecoveries();
		this.pipeline();
	}

	private async investigate(piece: number, data: Uint8Array, sources: (string | undefined)[], attempt: number): Promise<void> {
		try {
			this.attribution.setDigests(piece, attempt, await blockDigests(data));
		} catch {
		}
		const verifier = this.verifier;
		const request = verifier instanceof V2Verifier ? verifier.leafRequest(piece) : undefined;
		if (!request || !this.hashes || !(verifier instanceof V2Verifier)) return;
		let bad: number[] | undefined;
		await this.hashes.fetch(request, async (hashes) => {
			bad = await verifier.badBlocks(piece, data, hashes);
			return bad !== undefined;
		});
		if (this.settled || !bad) return;
		const verdict = this.attribution.blame(piece, sources, bad, attempt);
		if (!this.verified.has(piece) && this.picker?.isolation(piece)?.owner === undefined) this.picker?.unisolate(piece);
		this.applyVerdict(verdict);
		this.pipeline();
	}

	private async settleSuspects(piece: number, data: Uint8Array): Promise<void> {
		let digests: Uint8Array[];
		try {
			digests = await blockDigests(data);
		} catch {
			return;
		}
		if (this.settled) return;
		this.applyVerdict(this.attribution.passed(piece, digests));
	}

	private applyVerdict(verdict: Verdict): void {
		if (verdict.banned.length === 0 || this.settled) return;
		const picker = this.picker;
		for (const key of verdict.banned) {
			this.book.ban(key, "corrupt");
			this.web?.ban(key);
			const live = this.lives.get(key);
			if (live) this.drop(live, "corrupt");
			this.withdrawn([], picker?.removePeer(key) ?? [], false);
			for (const piece of this.attribution.piecesFrom(key)) {
				const work = this.work.get(piece);
				if (!work || work.got >= work.buffer.length) continue;
				for (const block of this.attribution.forget(piece, key)) {
					if (!work.have[block] || !picker?.unreceive(piece, block)) continue;
					work.have[block] = 0;
					work.got -= Math.min(BLOCK_SIZE, work.buffer.length - block * BLOCK_SIZE);
				}
			}
			this.opts.onBan?.();
		}
		this.pipeline();
	}

	private requeue(live: Live): void {
		this.withdrawn([], this.picker?.releasePeer(live.key) ?? [], false);
		const external: Block[] = [];
		for (const [k, a] of this.assigned) {
			if (a.live !== live) continue;
			this.assigned.delete(k);
			if (!this.externalHandlers.get(k)?.size) continue;
			external.push(a.block);
		}
		if (external.length > 0) this.externalQueue.unshift(...external);
	}

	private requeueBlock(block: Block, live: Live): boolean {
		const k = blockKey(block);
		const a = this.assigned.get(k);
		if (!a || a.live !== live) return false;
		this.assigned.delete(k);
		if (this.externalHandlers.get(k)?.size) this.externalQueue.unshift(block);
		return true;
	}

	private checkRecoveries(): void {
		const picker = this.picker;
		if (!picker) return;
		for (const rec of [...this.recoveries.values()]) if (picker.targetDone(rec.id)) rec.settle(true);
	}

	private fail(error: Error): void {
		if (this.settled) return;
		this.settled = true;
		this.cleanup();
		this.rejectDownload?.(error);
	}

	private finish(): void {
		if (this.settled) return;
		this.settled = true;
		const wanted = new Set(this.wanted);
		const missing = this.wanted.filter((p) => !this.verified.has(p) && !this.corrupt.has(p));
		const result: SessionDownloadResult = {
			verified: [...this.verified].filter((p) => wanted.has(p)).sort((a, b) => a - b),
			corrupt: [...this.corrupt].filter((p) => wanted.has(p)).sort((a, b) => a - b),
			missing,
			bytes: this.downloaded,
			messagesSent: this.messagesSent,
			inflightHighWater: this.highWater,
			sockets: this.peakSockets,
			hedges: this.picker?.hedgesSent ?? 0,
			duplicates: this.picker?.duplicatesDiscarded ?? 0,
			hashFailures: this.hashFailureCount,
			banned: this.attribution.banned,
		};
		this.cleanup();
		this.resolveDownload?.(result);
	}

	private cleanup(): void {
		for (const rec of [...this.recoveries.values()]) rec.settle(false);
		this.hashes?.stop();
		this.pex.stop();
		this.closeConnections();
	}

	private closeConnections(): void {
		if (this.sweepTimer !== undefined) clearInterval(this.sweepTimer);
		this.sweepTimer = undefined;
		if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer);
		this.reconnectTimer = undefined;
		this.uploader.reset();
		this.web?.stop();
		const lives = [...this.lives.values()];
		this.lives.clear();
		for (const live of lives) {
			this.requeue(live);
			this.book.markClosed(live.key);
			this.liveGone(live.key);
			live.peer.close();
		}
		this.retireVps();
		for (const sock of this.sockets.splice(0)) {
			this.sentBefore += sock.client.stats.messagesSent;
			this.lazyBefore += sock.client.stats.lazyMessages;
			sock.client.onClose = undefined;
			sock.client.close();
		}
	}
}

function covers(rec: RecoveryState, piece: number): boolean {
	return piece >= rec.first && piece <= rec.last && (!rec.only || rec.only.has(piece));
}

export function queueDepth(rate: number, reqq: number, inflightLimit = MAX_INFLIGHT_PER_SOCKET): number {
	const cap = Math.max(1, Math.min(reqq, Math.floor(inflightLimit / BLOCK_SIZE)));
	const wanted = rate > 0 ? Math.round((rate * QUEUE_SECONDS) / BLOCK_SIZE) : INITIAL_DEPTH;
	return Math.min(cap, Math.max(MIN_DEPTH, wanted));
}

export function needsRefill(outstanding: number, depth: number): boolean {
	return outstanding <= Math.floor(Math.max(1, depth) / 2);
}

function validGatewayUrl(raw: string | undefined): string | undefined {
	if (typeof raw !== "string" || raw.trim() === "") return undefined;
	try {
		const url = new URL(tunnelUrl(raw.trim(), "x"));
		return url.protocol === "ws:" || url.protocol === "wss:" ? raw.trim() : undefined;
	} catch {
		return undefined;
	}
}

function sameGateway(a: string, b: string): boolean {
	try {
		return tunnelUrl(a, "x") === tunnelUrl(b, "x");
	} catch {
		return false;
	}
}

function ourPeerId(): Uint8Array {
	const id = new Uint8Array(20);
	const prefix = new TextEncoder().encode("-MS0001-");
	id.set(prefix);
	crypto.getRandomValues(id.subarray(prefix.length));
	return id;
}
