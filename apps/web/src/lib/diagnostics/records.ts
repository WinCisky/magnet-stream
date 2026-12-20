import type { Environment } from "./env";
import {
	emptyPaths,
	emptyVpsAttempts,
	emptyWebSeeds,
	type DialClassName,
	type DialStats,
	type EscalationDiag,
	type GatewayPathName,
	type MetadataOrigin,
	type PathDiag,
	type ScoutStreamStats,
	type WebSeedDiag,
} from "$lib/torrent/session-protocol";
import { MS_BOUNDS, RATE_BOUNDS, hist, type Counts, type Hist } from "./stats";

export interface Timed {
	ok: number;
	fail: number;
	ms: Hist;
	errors: Counts;
}

export interface ErrorEntry {
	where: string;
	message: string;
	count: number;
	firstAt: number;
}

export interface VisitRecord {
	v: 1;
	id: string;
	build: string;
	startedAt: number;
	updatedAt: number;
	env: Environment;
	flow: Counts;
	metadataApi: Timed;
	errors: ErrorEntry[];
	sessions?: SessionRecord[];
	recoveries: RecoveryRecord[];
	droppedRecoveries: number;
	cast?: CastRecord;
}

export const CAST_FAILURES = ["connect_failed", "connect_timeout", "load_failed", "unsupported", "load_timeout", "receiver_lost"] as const;

export interface CastRecord {
	started: number;
	failures: Counts;
	fallbacks: number;
	endedElsewhere: number;
	stopped: number;
	cancelled: number;
	rejoins: number;
	rejoined: number;
}

export function newCastRecord(): CastRecord {
	return { started: 0, failures: {}, fallbacks: 0, endedElsewhere: 0, stopped: 0, cancelled: 0, rejoins: 0, rejoined: 0 };
}

export function parseCastRecord(value: unknown): CastRecord | null {
	if (typeof value !== "object" || value === null) return null;
	const v = value as Record<string, unknown>;
	const count = (n: unknown) => (Number.isSafeInteger(n) && (n as number) >= 0 ? (n as number) : 0);
	const failures: Counts = {};
	if (typeof v.failures === "object" && v.failures !== null) {
		for (const code of CAST_FAILURES) {
			const n = count((v.failures as Record<string, unknown>)[code]);
			if (n > 0) failures[code] = n;
		}
	}
	return {
		started: count(v.started),
		failures,
		fallbacks: count(v.fallbacks),
		endedElsewhere: count(v.endedElsewhere),
		stopped: count(v.stopped),
		cancelled: count(v.cancelled),
		rejoins: count(v.rejoins),
		rejoined: count(v.rejoined),
	};
}

export function castTotals(visits: readonly VisitRecord[]): CastRecord | null {
	let total: CastRecord | null = null;
	for (const visit of visits) {
		const c = parseCastRecord(visit.cast);
		if (!c) continue;
		total ??= newCastRecord();
		total.started += c.started;
		total.fallbacks += c.fallbacks;
		total.endedElsewhere += c.endedElsewhere;
		total.stopped += c.stopped;
		total.cancelled += c.cancelled;
		total.rejoins += c.rejoins;
		total.rejoined += c.rejoined;
		for (const [code, n] of Object.entries(c.failures)) total.failures[code] = (total.failures[code] ?? 0) + n;
	}
	return total;
}

export type Milestone =
	| "recovering"
	| "firstByte"
	| "firstPiece"
	| "ready1MiB"
	| "ready4MiB"
	| "ready16MiB"
	| "complete";

export interface RecoveryRecord {
	id: string;
	startedAt: number;
	durationMs: number;
	torrent: string;
	traits: {
		fileSize: number;
		torrentSize: number;
		pieceLength: number;
		files: number;
		videos: number;
		ext: string;
		resumed: number;
		freshStart: boolean | null;
	};
	outcome: "running" | "complete" | "left" | "error";
	error: string | null;
	milestones: Record<Milestone, number | null>;
	transfer: {
		bytes: number;
		recoveringMs: number;
		stallMs: number;
		stalls: number;
		windows: Hist;
	};
	seeks: {
		count: number;
		readyMs: Hist;
		abandoned: number;
	};
	integrity: { hashFailures: number; banned: number };
	storage: { kind: "opfs" | "cache" | "memory" | null; putErrors: number };
	peers: { known: number; reachable: number; usable: number; active: number; backedOff: number; banned: number };
	playback?: PlaybackRecord;
	lookupMs?: number | null;
	tunnel?: { upgrades: number; messages: number; known: number; delivered: number };
}

export interface PlaybackRecord {
	mode: "native" | "decode" | null;
	videoCodec: string | null;
	audioCodec: string | null;
	height: number | null;
	loadMs: number | null;
	startMs: number | null;
	playedMs: number;
	waits: Hist;
	seeks: Hist;
	videoStutters: number;
	audioStutters: number;
	error: string | null;
	tracks?: { audio: number; subtitles: number; imageSubtitles: number; external: number };
	trackChanges?: { audio: number; subtitle: number; external: number };
	subtitleLoads?: { ok: number; fail: number; ms: Hist; errors: Counts };
}

export interface SessionRecord {
	id: string;
	startedAt: number;
	lookup: "running" | "listed" | "failed" | "left";
	lookupMs: number | null;
	failures: Counts;
	retries: number;
	progress: { found: number; tried: number; connected: number };
	metadata: { source: MetadataOrigin; ms: number } | null;
	tunnel: {
		dials: Record<DialClassName, DialStats>;
		connected: number;
		unchoked: number;
		delivering: number;
		seeds: number;
		firstUnchokeMs: number | null;
		sockets: number;
		upgrades: number;
		messages: number;
		recycles: number;
		untestedHighWater: number;
		upload?: { enabled: boolean; bytes: number; unchoked: number; messages: number };
		escalation?: EscalationDiag;
		paths?: StoredPaths;
		webseeds?: WebSeedDiag;
	};
	scout: ScoutStreamStats;
}

export type StoredPaths = Record<GatewayPathName, PathDiag> & { webseed?: PathDiag; webrtc?: PathDiag };

export function newSession(now = Date.now()): SessionRecord {
	const dials = (): DialStats => ({ attempted: 0, succeeded: 0, failed: {} });
	return {
		id: newId(now),
		startedAt: now,
		lookup: "running",
		lookupMs: null,
		failures: {},
		retries: 0,
		progress: { found: 0, tried: 0, connected: 0 },
		metadata: null,
		tunnel: {
			dials: { scout: dials(), untried: dials(), known: dials() },
			connected: 0,
			unchoked: 0,
			delivering: 0,
			seeds: 0,
			firstUnchokeMs: null,
			sockets: 0,
			upgrades: 0,
			messages: 0,
			recycles: 0,
			untestedHighWater: 0,
			upload: { enabled: false, bytes: 0, unchoked: 0, messages: 0 },
			escalation: { state: "idle", reason: null, afterMs: null, upgrades: 0, accepted: 0, attempts: emptyVpsAttempts() },
			paths: emptyPaths(),
			webseeds: emptyWebSeeds(),
		},
		scout: { state: "idle", streams: 0, peers: 0, alive: 0, seeds: 0, dead: 0, unknown: 0, rejected: 0, info: "none", firstPeerMs: null },
	};
}

export function newPlayback(): PlaybackRecord {
	return {
		mode: null,
		videoCodec: null,
		audioCodec: null,
		height: null,
		loadMs: null,
		startMs: null,
		playedMs: 0,
		waits: hist(MS_BOUNDS),
		seeks: hist(MS_BOUNDS),
		videoStutters: 0,
		audioStutters: 0,
		error: null,
		tracks: { audio: 0, subtitles: 0, imageSubtitles: 0, external: 0 },
		trackChanges: { audio: 0, subtitle: 0, external: 0 },
		subtitleLoads: { ok: 0, fail: 0, ms: hist(MS_BOUNDS), errors: {} },
	};
}

export function timed(): Timed {
	return { ok: 0, fail: 0, ms: hist(MS_BOUNDS), errors: {} };
}

export function newId(now = Date.now()): string {
	const random = Math.floor(Math.random() * 36 ** 6)
		.toString(36)
		.padStart(6, "0");
	return `${now.toString(36).padStart(9, "0")}-${random}`;
}

export function newVisit(env: Environment, build: string, now = Date.now()): VisitRecord {
	return {
		v: 1,
		id: newId(now),
		build,
		startedAt: now,
		updatedAt: now,
		env,
		flow: {},
		metadataApi: timed(),
		errors: [],
		sessions: [],
		recoveries: [],
		droppedRecoveries: 0,
	};
}

export function newRecovery(init: { fileSize: number; videos: number; ext: string }, now = Date.now()): RecoveryRecord {
	return {
		id: newId(now),
		startedAt: now,
		durationMs: 0,
		torrent: "",
		traits: {
			fileSize: init.fileSize,
			torrentSize: 0,
			pieceLength: 0,
			files: 0,
			videos: init.videos,
			ext: init.ext,
			resumed: 0,
			freshStart: null,
		},
		outcome: "running",
		error: null,
		milestones: {
			recovering: null,
			firstByte: null,
			firstPiece: null,
			ready1MiB: null,
			ready4MiB: null,
			ready16MiB: null,
			complete: null,
		},
		transfer: { bytes: 0, recoveringMs: 0, stallMs: 0, stalls: 0, windows: hist(RATE_BOUNDS) },
		seeks: { count: 0, readyMs: hist(MS_BOUNDS), abandoned: 0 },
		integrity: { hashFailures: 0, banned: 0 },
		storage: { kind: null, putErrors: 0 },
		peers: { known: 0, reachable: 0, usable: 0, active: 0, backedOff: 0, banned: 0 },
	};
}
