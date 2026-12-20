import { fileRange, type FileRange, type Metainfo } from "@magnet-stream/engine/metainfo";
import { libraryAvailable, rememberFile } from "./library";
import type { StoreErrorCode } from "./piece-file.ts";
import { PieceState } from "./piece-state";
import { MemoryPieceStore, SessionPieceStore, readableWhileStoring, type PieceStore } from "./store";
import { fileBytes } from "./download";
import { FileStream } from "./stream";
import type { PageSession, RecoveryProgress, TunnelRecoveryHandle } from "./page-session";
import { PieceTracker } from "./tracker";
import { MAX_BITRATE, MIN_BITRATE, type SwarmHealth } from "./session-protocol";

const SNAPSHOT_MS = 200;
const POSITION_MS = 1_000;
const MAX_PIECE_LENGTH = 64 * 1024 * 1024;

export type EnginePhase = "metadata" | "peers" | "recovering" | "complete" | "error";

export interface EngineSnapshot {
	phase: EnginePhase;
	message: string | null;
	firstPiece: number;
	pieceLength: number;
	fileOffset: number;
	fileSize: number;
	states: Uint8Array;
	progress: Uint8Array;
	availability: Uint16Array;
	cursor: number;
	front: number;
	seeks: number;
	wrapped: boolean;
	verifiedPieces: number;
	verifiedBytes: number;
	contiguousBytes: number;
	rate: number;
	bytesReceived: number;
	etaSeconds: number | null;
	activeRequests: number;
	requests: number;
	hashFailures: number;
	storeErrors: number;
	storageError: string | null;
	peers: {
		known: number;
		reachable: number;
		seeds: number;
		active: number;
		connections: number;
		usable: number;
		backedOff: number;
		banned: number;
	};
	storage: "opfs" | "memory" | null;
	swarmError: string | null;
	tunnel: { upgrades: number; messages: number; known: number; delivered: number } | null;
	bitrate: number;
	windowBytes: number;
	rateThreshold: number;
	health: SwarmHealth | null;
}

export interface EngineOptions {
	infoHash: string;
	magnet: string;
	file: { index?: number; path: string; offset: number; size: number };
	onSnapshot: (snapshot: EngineSnapshot) => void;
	store?: PieceStore;
	debug?: (line: string) => void;
	observer?: EngineObserver;
	session?: PageSession;
	knownMeta?: Metainfo;
}

export interface EngineObserver {
	ready?(meta: Metainfo, range: FileRange, verifiedPieces: number): void;
}

export class RecoveryEngine {
	readonly stream = new FileStream();
	private phase: EnginePhase = "metadata";
	private message: string | null = null;
	private meta: Metainfo | null = null;
	private range: FileRange | null = null;
	private store: PieceStore | null = null;
	private readable: PieceStore | null = null;
	private tracker: PieceTracker | null = null;
	private recovery: TunnelRecoveryHandle | null = null;
	private progress: RecoveryProgress | null = null;
	private bytesBase: number | null = null;
	private storeErrors = 0;
	private storageError: string | null = null;
	private rate = 0;
	private lastBytes = 0;
	private lastSampleAt = 0;
	private lastPosition = -1;
	private lastPositionAt = 0;
	private timer: ReturnType<typeof setInterval> | undefined;
	private stopped = false;
	private tunnelBase: { upgrades: number; messages: number } | null = null;
	private bitrate = 0;
	private release: ((completed: boolean) => void) | null = null;
	private ephemeral = false;

	constructor(private readonly opts: EngineOptions) {}

	async start(opts: { ephemeral?: boolean } = {}): Promise<void> {
		if (this.stopped) return;
		this.ephemeral = opts.ephemeral === true;
		this.tunnelBase = this.opts.session?.baseline() ?? null;
		this.timer = setInterval(() => this.emit(), SNAPSHOT_MS);
		this.emit();
		const session = this.opts.session;
		const meta = this.opts.knownMeta;
		if (!session || !meta) {
			this.phase = "error";
			this.message = "No torrent session";
			this.stream.close();
			this.emit();
			return;
		}
		await this.startFromSession(meta);
	}

	stop(): void {
		this.stopped = true;
		clearInterval(this.timer);
		this.recovery?.stop();
		this.recovery = null;
		this.stream.close();
		this.unhold(false);
	}

	private hold(): void {
		if (!this.release && !this.stopped) this.release = this.opts.session?.acquire() ?? null;
	}

	private unhold(completed: boolean): void {
		this.release?.(completed);
		this.release = null;
	}

	fileBytes(): ReadableStream<Uint8Array> | null {
		const { meta, range, readable, tracker } = this;
		if (!meta || !range || !readable || !tracker?.complete) return null;
		return fileBytes(
			(piece) => (this.stopped ? Promise.reject(new Error("The video was closed: the download stopped")) : readable.get(piece)),
			range,
			meta.pieceLength,
		);
	}

	setBitrate(bytesPerSecond: number): void {
		if (this.stopped || !Number.isFinite(bytesPerSecond)) return;
		const rounded = Math.round(bytesPerSecond);
		if (rounded < MIN_BITRATE || rounded > MAX_BITRATE) return;
		if (rounded === this.bitrate) return;
		this.bitrate = rounded;
		this.opts.session?.setBitrate(rounded);
		this.opts.debug?.(`bitrate ${rounded} B/s`);
	}

	seek(fileByte: number): void {
		const { meta, range, tracker } = this;
		if (!meta || !range || !tracker) return;
		const byte = Math.max(0, Math.min(range.size, Math.floor(fileByte)));
		tracker.setCursor(Math.floor((range.offset + byte) / meta.pieceLength));
		this.lastPosition = byte;
		this.lastPositionAt = Date.now();
		this.recovery?.seek(byte);
		this.opts.debug?.(`seek to piece ${tracker.cursor}`);
	}

	private demand(piece: number): void {
		const { meta, range, tracker } = this;
		if (this.stopped || !meta || !range || !tracker || tracker.isVerified(piece) || tracker.inWindow(piece)) return;
		this.seek(Math.max(0, piece * meta.pieceLength - range.offset));
	}

	private lost(piece: number): void {
		const tracker = this.tracker;
		if (this.stopped || !tracker?.forget(piece)) return;
		if (this.recovery) {
			this.recovery.lost(piece);
			return;
		}
		this.phase = "recovering";
		this.hold();
		this.startRecovery();
		this.emit();
	}

	private observe(report: (observer: EngineObserver) => void): void {
		if (!this.opts.observer) return;
		try {
			report(this.opts.observer);
		} catch {
		}
	}

	private finishIfComplete(): void {
		if (!this.tracker?.complete || this.phase === "complete") return;
		this.phase = "complete";
		this.message = null;
		this.recovery?.stop();
		this.recovery = null;
		this.unhold(true);
		this.emit();
	}

	private async startFromSession(meta: Metainfo): Promise<void> {
		try {
			if (meta.pieceLength > MAX_PIECE_LENGTH) throw new Error("Pieces larger than 64 MiB aren't supported");
			this.meta = meta;
			this.range = fileRange(meta, this.opts.file);
			const session = this.opts.session!;
			this.store = this.opts.store ?? (libraryAvailable() ? new SessionPieceStore(session, meta.infoHash) : new MemoryPieceStore());
			if (this.store.kind === "memory" && !this.opts.store) this.storageError = describeStoreError("unavailable");
			const { index, path } = this.opts.file;
			const recorded = this.store.kind === "opfs" && index !== undefined;
			let remembered: Promise<{ ephemeral: boolean } | undefined> = Promise.resolve(undefined);
			if (recorded) {
				const { offset, size } = this.range;
				const torrent = { name: meta.name, magnet: this.opts.magnet, pieceLength: meta.pieceLength, totalLength: meta.totalLength };
				remembered = rememberFile(meta.infoHash, torrent, { index, path, offset, size }, { ephemeral: this.ephemeral }).catch(() => undefined);
			}
			const [listed, record] = await Promise.all([this.store.list().catch(() => [] as number[]), remembered]);
			let stored = listed;
			if (recorded && this.ephemeral && !record) {
				this.store = new MemoryPieceStore();
				stored = [];
			}
			this.phase = "recovering";
			this.message = null;
			const store = readableWhileStoring(this.store);
			this.readable = store;
			const tracker = new PieceTracker(this.range, meta.pieceLength);
			this.tracker = tracker;
			for (const piece of stored) tracker.markVerified(piece);
			const range = this.range;
			this.stream.attach({
				pieceLength: meta.pieceLength,
				range,
				isVerified: (piece) => tracker.isVerified(piece),
				load: (piece) => store.get(piece),
				demand: (piece) => this.demand(piece),
				lost: (piece) => this.lost(piece),
			});
			this.observe((o) => o.ready?.(meta, range, tracker.verifiedCount));
			if (tracker.complete) {
				this.finishIfComplete();
				return;
			}
			if (this.stopped) return;
			this.hold();
			this.startRecovery();
		} catch (e) {
			if (this.stopped) return;
			this.phase = "error";
			this.message = e instanceof Error ? e.message : "Something went wrong";
			this.stream.close();
			this.emit();
		}
	}

	private startRecovery(): void {
		const { range, tracker, readable, store } = this;
		const session = this.opts.session;
		if (!range || !tracker || !readable || !store || !session || this.stopped) return;
		const position = Math.max(0, this.lastPosition);
		const recovery = session.recover(
			{ offset: range.offset, size: range.size },
			{ position, have: tracker.verifiedPieces(), save: store.kind === "opfs" },
			{
				onPiece: (piece, data, stored) => {
					if (this.recovery !== recovery || !tracker.markVerified(piece)) return;
					if (!stored) readable.put(piece, data).catch(() => this.storeErrors++);
					if (!stored && store.kind === "opfs") this.storeErrors++;
					this.stream.verified(piece, data);
				},
				onStoreError: (code) => {
					if (this.recovery === recovery) this.storageError = describeStoreError(code);
				},
				onProgress: (progress) => {
					if (this.recovery !== recovery) return;
					this.bytesBase ??= progress.bytes;
					this.progress = progress;
					tracker.setAssembling(progress.assembling);
				},
				onDone: () => {
					if (this.recovery === recovery) this.recovery = null;
					this.emit();
				},
			},
		);
		this.recovery = recovery;
	}

	private followPlayback(now: number): void {
		const read = this.stream.lastRead;
		if (!this.recovery || !this.meta || read < 0 || read === this.lastPosition || now - this.lastPositionAt < POSITION_MS) return;
		if (Math.abs(read - this.lastPosition) < this.meta.pieceLength) return;
		this.lastPosition = read;
		this.lastPositionAt = now;
		this.recovery.setPosition(read);
	}

	private emit(): void {
		const now = Date.now();
		const tracker = this.tracker;
		const meta = this.meta;
		const range = this.range;
		if (tracker && this.phase === "recovering") {
			this.finishIfComplete();
			this.followPlayback(now);
		}
		const bytesReceived = this.progress && this.bytesBase !== null ? Math.max(0, this.progress.bytes - this.bytesBase) : 0;

		if (tracker) {
			const elapsed = (now - this.lastSampleAt) / 1000;
			if (this.lastSampleAt && elapsed > 0) {
				const sample = (bytesReceived - this.lastBytes) / elapsed;
				this.rate = this.rate === 0 ? sample : this.rate * 0.8 + sample * 0.2;
			}
			this.lastBytes = bytesReceived;
			this.lastSampleAt = now;
		}

		const count = range ? range.lastPiece - range.firstPiece + 1 : 0;
		const states = new Uint8Array(count);
		const progress = new Uint8Array(count);
		tracker?.fillStates(states, progress, now);

		let verifiedBytes = 0;
		if (meta && range) {
			const fileEnd = range.offset + range.size;
			for (let i = 0; i < count; i++) {
				if (states[i] !== PieceState.Verified) continue;
				const start = (range.firstPiece + i) * meta.pieceLength;
				verifiedBytes += Math.max(0, Math.min(start + meta.pieceLength, fileEnd) - Math.max(start, range.offset));
			}
		}
		const remaining = range ? range.size - verifiedBytes : 0;
		const diag = this.opts.session?.diag;
		const live = this.recovery ? (this.progress?.live ?? 0) : (diag?.connected ?? 0);
		const sessionPeers = this.opts.session?.peerStats ?? { known: 0, delivered: 0 };

		this.opts.onSnapshot({
			phase: this.phase,
			message: this.message,
			firstPiece: range?.firstPiece ?? 0,
			pieceLength: meta?.pieceLength ?? 0,
			fileOffset: range?.offset ?? this.opts.file.offset,
			fileSize: range?.size ?? this.opts.file.size,
			states,
			progress,
			availability: new Uint16Array(count),
			cursor: tracker?.cursor ?? 0,
			front: tracker?.front ?? 0,
			seeks: tracker?.seeks ?? 0,
			wrapped: false,
			verifiedPieces: tracker?.verifiedCount ?? 0,
			verifiedBytes,
			contiguousBytes: tracker?.contiguousFromStart() ?? 0,
			rate: this.phase === "recovering" ? this.rate : 0,
			bytesReceived,
			etaSeconds: this.phase === "recovering" && this.rate > 1024 ? remaining / this.rate : null,
			activeRequests: tracker?.active ?? 0,
			requests: this.progress?.hedges ?? 0,
			hashFailures: this.progress?.hashFailures ?? 0,
			storeErrors: this.storeErrors,
			storageError: this.storageError,
			peers: {
				known: sessionPeers.known,
				reachable: live,
				seeds: Math.min(live, diag?.seeds ?? 0),
				active: Math.min(live, diag?.delivering ?? sessionPeers.delivered),
				connections: live,
				usable: Math.min(live, diag?.unchoked ?? live),
				backedOff: 0,
				banned: this.progress?.banned ?? 0,
			},
			storage: this.store?.kind ?? null,
			swarmError: null,
			tunnel: this.tunnelShare(),
			bitrate: this.bitrate,
			windowBytes: this.progress?.windowBytes ?? 0,
			rateThreshold: this.progress?.rateThreshold ?? 0,
			health: this.phase === "recovering" ? (this.opts.session?.health ?? null) : null,
		});
	}

	private tunnelShare(): EngineSnapshot["tunnel"] {
		const session = this.opts.session;
		const base = this.tunnelBase;
		if (!session || !base) return null;
		const now = session.tunnelStats;
		return {
			upgrades: Math.max(0, now.upgrades - base.upgrades),
			messages: Math.max(0, now.messages - base.messages),
			...session.peerStats,
		};
	}
}

function describeStoreError(code: StoreErrorCode): string {
	switch (code) {
		case "quota":
			return "The browser's storage is full: new pieces are kept in memory only and won't be saved. Delete saved videos to make room.";
		case "unavailable":
			return "This browser doesn't let the page save anything (a private window?): the video won't be saved.";
		case "busy":
			return "The saved copy of this torrent is in use elsewhere: new pieces won't be saved.";
		default:
			return "Pieces couldn't be saved: they're kept in memory only.";
	}
}
