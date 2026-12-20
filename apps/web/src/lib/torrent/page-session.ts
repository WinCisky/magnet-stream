import type { Metainfo } from "@magnet-stream/engine/metainfo";
import { ESCALATION, GATEWAY_URL, SEEDERS_API_URL, type TorrentFile, type TorrentMetadata } from "$lib/magnet/api";
import SessionWorker from "./session.worker.ts?worker&inline";
import type { StoreErrorCode } from "./piece-file.ts";
import type { LookupFailure, LookupProgress } from "./lookup-wait.ts";
import { onShareChange, readShare } from "$lib/settings/preferences";
import { RtcHost, canTransferDataChannels } from "./rtc-host.ts";
import { resolveIceServers } from "./webrtc-config.ts";
import {
	parseWorkerMessage,
	type EscalationStart,
	type MetadataOrigin,
	type PageMessage,
	type SessionDiag,
	type SessionListing,
	type SwarmHealth,
	type WorkerMessage,
} from "./session-protocol.ts";

export interface LookupResult {
	metadata: TorrentMetadata;
	meta: Metainfo;
	seeders: number;
	source: MetadataOrigin;
}

export class LookupFailedError extends Error {
	readonly reason: LookupFailure;
	readonly progress: LookupProgress;
	constructor(message: string, reason: LookupFailure, progress: LookupProgress) {
		super(message);
		this.name = "LookupFailedError";
		this.reason = reason;
		this.progress = progress;
	}
}

type Files = { listing: SessionListing; info: Uint8Array; source: MetadataOrigin };

export const IDLE_GRACE_MS = 15_000;

export type RecoveryProgress = Omit<Extract<WorkerMessage, { type: "progress" }>, "type" | "id">;

export interface RecoveryCallbacks {
	onPiece(piece: number, data: Uint8Array, stored: boolean): void;
	onStoreError?(code: StoreErrorCode): void;
	onProgress?(progress: RecoveryProgress): void;
	onDone?(): void;
}

export interface TunnelRecoveryHandle {
	seek(byte: number): void;
	setPosition(byte: number): void;
	lost(piece: number): void;
	stop(): void;
}

const ICE_SERVERS = (() => {
	try {
		return resolveIceServers(import.meta.env.PUBLIC_WEBRTC_ICE_SERVERS);
	} catch {
		return null;
	}
})();

const READ_TIMEOUT_MS = 15_000;
const RELEASE_TIMEOUT_MS = 2_000;

export class PageSession {
	private static readonly open = new Set<PageSession>();

	static async releaseStores(): Promise<void> {
		await Promise.all([...PageSession.open].map((s) => s.release()));
	}

	private readonly requests = new Map<number, (value: ArrayBuffer | null) => void>();
	private readonly worker: Worker;
	private readonly recoveries = new Map<number, RecoveryCallbacks>();
	private nextId = 1;
	private peerCount = 0;
	private files: { resolve(result: Files): void; reject(error: Error): void } | undefined;
	private known: Files | undefined;
	private broken: Error | undefined;
	private lastDiag: SessionDiag | undefined;
	private lastHealth: SwarmHealth | undefined;
	private lookupProgress: LookupProgress | undefined;
	private closed = false;
	onLookupProgress: ((progress: LookupProgress) => void) | undefined;
	onDiag: ((diag: SessionDiag) => void) | undefined;
	private holders = 0;
	private stats = { upgrades: 0, messages: 0 };
	private peers = { known: 0, delivered: 0 };
	private baselineTaken = false;
	private idleTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly unshare: () => void;
	private readonly rtc: RtcHost | undefined;

	constructor() {
		this.worker = new SessionWorker();
		PageSession.open.add(this);
		this.worker.onmessage = (event: MessageEvent) => this.onMessage(event.data);
		const ice = ICE_SERVERS;
		this.rtc = ice && canTransferDataChannels() ? new RtcHost({ iceServers: ice, post: (message, transfer) => this.post(message, transfer) }) : undefined;
		this.unshare = onShareChange((enabled) => this.post({ type: "upload", enabled }));
		this.worker.onerror = (event) => {
			const err = event as ErrorEvent;
			this.broken = new Error(err.message || "session worker failed");
			this.settle(this.broken);
		};
	}

	lookup(
		magnet: string,
		opts: { gateway?: string; seeders?: string; capMs?: number; escalation?: EscalationStart; torrent?: ArrayBuffer } = {},
	): Promise<LookupResult> {
		const done = this.waitFiles();
		const torrent = opts.torrent;
		this.post(
			{
			type: "start",
			magnet,
			gatewayUrl: opts.gateway ?? GATEWAY_URL,
			seedersUrl: opts.seeders ?? SEEDERS_API_URL,
			...(opts.capMs !== undefined ? { capMs: opts.capMs } : {}),
			upload: readShare(),
			escalation: opts.escalation ?? ESCALATION,
			webrtc: this.rtc !== undefined,
				...(torrent ? { torrent } : {}),
			},
			torrent ? [torrent] : [],
		);
		return done;
	}

	retry(): Promise<LookupResult> {
		const done = this.waitFiles();
		if (!this.known) this.post({ type: "retry" });
		return done;
	}

	get retryable(): boolean {
		return !this.closed && !this.broken;
	}

	get diag(): SessionDiag | undefined {
		return this.lastDiag;
	}

	get health(): SwarmHealth | undefined {
		return this.lastHealth;
	}

	get progress(): LookupProgress | undefined {
		return this.lookupProgress;
	}

	private waitFiles(): Promise<LookupResult> {
		this.files?.reject(new Error("lookup replaced"));
		this.files = undefined;
		const files = new Promise<Files>((resolve, reject) => {
			if (this.known) return resolve(this.known);
			if (this.broken) return reject(this.broken);
			this.files = { resolve, reject };
		});
		return files.then(async ({ listing, info, source }) => {
			const { parseInfoDict } = await import("@magnet-stream/engine/metainfo");
			const meta = await parseInfoDict(info, listing.infoHash);
			return {
				meta,
				seeders: this.peerCount,
				source,
				metadata: { info_hash: listing.infoHash, name: listing.name, size: listing.size, files: listing.files },
			};
		});
	}

	private settle(result: Files | Error): void {
		const files = this.files;
		this.files = undefined;
		if (!files) return;
		if (result instanceof Error) files.reject(result);
		else files.resolve(result);
	}

	recover(
		range: { offset: number; size: number },
		opts: { position?: number; have?: readonly number[]; save?: boolean },
		callbacks: RecoveryCallbacks,
	): TunnelRecoveryHandle {
		const id = this.nextId++;
		this.recoveries.set(id, callbacks);
		const whole = (n: number) => Math.max(0, Math.floor(n));
		this.post({
			type: "recover",
			id,
			offset: whole(range.offset),
			size: whole(range.size),
			position: whole(opts.position ?? 0),
			have: [...(opts.have ?? [])],
			save: opts.save === true,
		});
		return {
			seek: (byte) => {
				if (this.recoveries.has(id)) this.post({ type: "seek", id, byte: whole(byte) });
			},
			setPosition: (byte) => {
				if (this.recoveries.has(id)) this.post({ type: "position", id, byte: whole(byte) });
			},
			lost: (piece) => {
				if (this.recoveries.has(id)) this.post({ type: "lost", id, piece: whole(piece) });
			},
			stop: () => {
				if (!this.recoveries.delete(id)) return;
				this.post({ type: "end", id });
			},
		};
	}

	setBitrate(bytesPerSecond: number): void {
		this.post({ type: "bitrate", bytesPerSecond });
	}

	readPiece(piece: number): Promise<Uint8Array | undefined> {
		if (this.closed) return Promise.resolve(undefined);
		const req = this.nextId++;
		return new Promise((resolve) => {
			const timer = setTimeout(() => done(null), READ_TIMEOUT_MS);
			const done = (data: ArrayBuffer | null) => {
				clearTimeout(timer);
				this.requests.delete(req);
				resolve(data ? new Uint8Array(data) : undefined);
			};
			this.requests.set(req, done);
			this.post({ type: "read", req, piece: Math.max(0, Math.floor(piece)) });
		});
	}

	release(): Promise<void> {
		if (this.closed) return Promise.resolve();
		const req = this.nextId++;
		return new Promise((resolve) => {
			const timer = setTimeout(() => done(), RELEASE_TIMEOUT_MS);
			const done = () => {
				clearTimeout(timer);
				this.requests.delete(req);
				resolve();
			};
			this.requests.set(req, done);
			this.post({ type: "release", req });
		});
	}

	acquire(): (completed: boolean) => void {
		this.holders++;
		this.clearIdle();
		let released = false;
		return (completed) => {
			if (released) return;
			released = true;
			this.holders--;
			if (this.holders > 0 || this.closed) return;
			this.clearIdle();
			if (completed) this.post({ type: "idle" });
			else this.idleTimer = setTimeout(() => this.post({ type: "idle" }), IDLE_GRACE_MS);
		};
	}

	get tunnelStats(): { upgrades: number; messages: number } {
		return { ...this.stats };
	}

	get peerStats(): { known: number; delivered: number } {
		return { ...this.peers };
	}

	baseline(): { upgrades: number; messages: number } {
		if (this.baselineTaken) return this.tunnelStats;
		this.baselineTaken = true;
		return { upgrades: 0, messages: 0 };
	}

	private clearIdle(): void {
		if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
	}

	close(): void {
		if (this.closed) return;
		this.clearIdle();
		this.post({ type: "stop" });
		this.closed = true;
		this.rtc?.close();
		this.worker.terminate();
		this.broken ??= new Error("session closed");
		this.settle(this.broken);
		this.recoveries.clear();
		PageSession.open.delete(this);
		this.unshare();
		for (const done of [...this.requests.values()]) done(null);
	}

	private post(message: PageMessage, transfer: Transferable[] = []): void {
		if (!this.closed) this.worker.postMessage(message, transfer);
	}

	private onMessage(data: unknown): void {
		const msg = parseWorkerMessage(data);
		if (!msg) return;
		if (msg.type === "rtc-create" || msg.type === "rtc-remote" || msg.type === "rtc-close") this.rtc?.handle(msg);
		else if (msg.type === "peers") this.peerCount = msg.count;
		else if (msg.type === "stats") {
			this.stats = { upgrades: msg.upgrades, messages: msg.messages };
			this.peers = { known: msg.known, delivered: msg.delivered };
		}
		else if (msg.type === "health") this.lastHealth = msg.health;
		else if (msg.type === "diag") {
			this.lastDiag = msg.diag;
			this.onDiag?.(msg.diag);
		}
		else if (msg.type === "lookup") {
			this.lookupProgress = msg.progress;
			this.onLookupProgress?.(msg.progress);
		} else if (msg.type === "lookup-failed") {
			this.lookupProgress = msg.progress;
			this.settle(new LookupFailedError(msg.message, msg.reason, msg.progress));
		} else if (msg.type === "error") {
			if (!this.known) {
				this.broken = new Error(msg.message);
				this.settle(this.broken);
			}
		} else if (msg.type === "files") {
			this.known = { listing: msg.listing, info: new Uint8Array(msg.info), source: msg.source };
			this.settle(this.known);
		}
		else if (msg.type === "piece") this.recoveries.get(msg.id)?.onPiece(msg.piece, new Uint8Array(msg.data), msg.stored);
		else if (msg.type === "store-error") this.recoveries.get(msg.id)?.onStoreError?.(msg.code);
		else if (msg.type === "read-result") this.requests.get(msg.req)?.(msg.data);
		else if (msg.type === "released") this.requests.get(msg.req)?.(null);
		else if (msg.type === "progress") {
			const { assembling, bytes, live, hashFailures, banned, hedges, cancels, windowBytes, rateThreshold } = msg;
			this.recoveries.get(msg.id)?.onProgress?.({ assembling, bytes, live, hashFailures, banned, hedges, cancels, windowBytes, rateThreshold });
		} else if (msg.type === "recovered") {
			const recovery = this.recoveries.get(msg.id);
			this.recoveries.delete(msg.id);
			recovery?.onDone?.();
		}
	}
}

export type { TorrentFile };
