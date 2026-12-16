// Anonymous diagnostics: how each part of the app performs for this user,
// kept in this browser (IndexedDB) until they export it; nothing is sent
// anywhere. Recording only bumps in-memory counters, from events the app
// handles anyway (a request ending, the 200 ms progress snapshot). The
// visit record is written at most every 15 s, when the browser is idle,
// and when the page is hidden.

import type { EngineObserver, EngineSnapshot } from "$lib/torrent/engine";
import type { FileRange, Metainfo } from "@magnet-stream/engine/metainfo";
import type { LookupFailure, LookupProgress } from "$lib/torrent/lookup-wait";
import {
	ESCALATION_REASONS,
	ESCALATION_STATES,
	DATA_PATHS,
	VPS_ATTEMPT_OUTCOMES,
	emptyPaths,
	emptyWebSeeds,
	emptyVpsAttempts,
	parseVpsAttempts,
	type EscalationReasonName,
	type EscalationStateName,
	type MetadataOrigin,
	type PathsDiag,
	type SessionDiag,
	type VpsAttemptsDiag,
} from "$lib/torrent/session-protocol";
import type { PlayerEvent } from "$lib/player/player";
import { allVisits, clearVisits, countVisits, pruneVisits, putVisit } from "./db";
import { detectEnvironment } from "./env";
import { measurementRow, phaseMetrics, type PhaseMetrics } from "./phase";
import type { CastDiagEvent } from "$lib/cast/controller";
import {
	castTotals,
	newCastRecord,
	newId,
	newPlayback,
	newRecovery,
	newSession,
	newVisit,
	type CastRecord,
	type Milestone,
	type RecoveryRecord,
	type SessionRecord,
	type Timed,
	type VisitRecord,
} from "./records";
import { MS_BOUNDS, RATE_BOUNDS, add, bump, coarse, hist, scrub, type Counts } from "./stats";

const FLUSH_MS = 15_000;
const KEEP_VISITS = 300;
const KEEP_DAYS = 90;
const MAX_RECOVERIES_PER_VISIT = 40;
const MAX_SESSIONS_PER_VISIT = 40;
const MAX_ERRORS_PER_VISIT = 20;
/** Browser notices that aren't bugs. */
const HARMLESS_ERRORS = /ResizeObserver loop/;
/** No data for this long while recovering counts as a stall. */
const STALL_AFTER_MS = 5_000;
const WINDOW_MS = 10_000;
const MiB = 1024 * 1024;
/** A seek is over once this much is ready past it (as the startup's 4 MiB). */
const SEEK_READY_BYTES = 4 * MiB;
/**
 * Startup milestones count while the cursor is this close to the file's
 * start. Not "until the first seek": reading a container index at the end
 * (MKV cues, AVI idx1) moves the cursor there and back, and counted as a
 * seek it dropped the startup of most videos (M3-07 measurements).
 */
const START_REGION_BYTES = 16 * MiB;

export const BUILD: string = typeof __MW_BUILD__ === "string" ? __MW_BUILD__ : "dev";

export class Diagnostics {
	private visit: VisitRecord | null = null;
	/** Anything recorded this visit (it's only stored from then on). */
	private active = false;
	private dirty = false;
	private flushTimer: ReturnType<typeof setTimeout> | undefined;
	private identity: { installId: string; salt: string } | null = null;
	/** Recoveries still open: closing the page ends them. */
	private readonly live = new Set<RecoveryRecorder>();
	/** Sessions still open: closing the page ends them. */
	private readonly liveSessions = new Set<SessionRecorder>();
	/** The last successful lookup's time, for the next recovery (time from paste to first piece). */
	private lastLookupMs: number | null = null;

	/** Start recording this visit. Safe to call more than once. */
	start(): void {
		if (this.visit || typeof window === "undefined") return;
		this.visit = newVisit(detectEnvironment(), BUILD);
		window.addEventListener("error", (e) => {
			if (!HARMLESS_ERRORS.test(e.message)) this.error("uncaught", describeError(e));
		});
		window.addEventListener("unhandledrejection", (e) => this.error("unhandled rejection", describeReason(e.reason)));
		document.addEventListener("visibilitychange", () => {
			if (document.visibilityState === "hidden") void this.flush();
		});
		window.addEventListener("pagehide", () => {
			for (const recorder of [...this.live]) recorder.end();
			for (const recorder of [...this.liveSessions]) recorder.end();
			void this.flush();
		});
		setTimeout(
			() => idle(() => void pruneVisits(newId(Date.now() - KEEP_DAYS * 86_400_000), KEEP_VISITS).catch(() => {})),
			10_000,
		);
	}

	/** One magnet → file list lookup (error null: it worked). */
	metadataApi(ms: number, error: string | null): void {
		this.lastLookupMs = error === null ? Math.round(ms) : null;
		if (!this.visit) return;
		note(this.visit.metadataApi, ms, error);
		this.touch();
	}

	/** Diagnostics for one torrent session (a magnet pasted): feed it the session's counters. */
	session(): SessionRecorder {
		const record = newSession();
		if (this.visit) {
			const sessions = (this.visit.sessions ??= []);
			if (sessions.length < MAX_SESSIONS_PER_VISIT) sessions.push(record);
		}
		const recorder = new SessionRecorder(
			record,
			() => this.touch(),
			() => {
				this.liveSessions.delete(recorder);
				void this.flush();
			},
		);
		this.liveSessions.add(recorder);
		return recorder;
	}

	/** Something the user did ("magnet_submitted", "file_picked"…). */
	count(event: string): void {
		if (!this.visit) return;
		bump(this.visit.flow, event, 1, 40);
		this.touch();
	}

	/** A Cast counter (U4-05): counter names and the machine's error codes only. */
	cast(event: CastDiagEvent): void {
		if (!this.visit) return;
		const c = (this.visit.cast ??= newCastRecord());
		switch (event.type) {
			case "started":
				c.started++;
				break;
			case "failed":
				bump(c.failures, event.code);
				break;
			case "fallback":
				c.fallbacks++;
				break;
			case "endedElsewhere":
				c.endedElsewhere++;
				break;
			case "stopped":
				c.stopped++;
				break;
			case "cancelled":
				c.cancelled++;
				break;
			case "rejoin":
				c.rejoins++;
				break;
			case "rejoined":
				c.rejoined++;
				break;
			default:
				return;
		}
		this.touch();
	}

	/** The cast counters over everything recorded, for the Diagnostics menu (null: never cast). */
	async castTotals(): Promise<CastRecord | null> {
		await this.flush();
		let visits = await allVisits().catch(() => [] as VisitRecord[]);
		const current = this.visit;
		if (current && this.active) visits = [...visits.filter((v) => v.id !== current.id), current];
		return castTotals(visits);
	}

	error(where: string, message: string): void {
		const visit = this.visit;
		if (!visit) return;
		const text = scrub(message, 300);
		const known = visit.errors.find((e) => e.where === where && e.message === text);
		if (known) known.count++;
		else if (visit.errors.length < MAX_ERRORS_PER_VISIT) visit.errors.push({ where, message: text, count: 1, firstAt: Date.now() });
		this.touch();
	}

	/** Diagnostics for one video's recovery: pass it to the engine as its observer. */
	recovery(init: { infoHash: string; path: string; fileSize: number; videos: number }): RecoveryRecorder {
		const record = newRecovery({ fileSize: coarse(init.fileSize), videos: init.videos, ext: extensionOf(init.path) });
		// The lookup counts once: a second video opened later starts from its own click.
		record.lookupMs = this.lastLookupMs;
		this.lastLookupMs = null;
		if (this.visit) {
			if (this.visit.recoveries.length < MAX_RECOVERIES_PER_VISIT) this.visit.recoveries.push(record);
			else this.visit.droppedRecoveries++;
		}
		void this.torrentId(init.infoHash)
			.then((id) => (record.torrent = id))
			.catch(() => {});
		const recorder = new RecoveryRecorder(
			record,
			() => this.touch(),
			() => {
				this.live.delete(recorder);
				void this.flush();
			},
		);
		this.live.add(recorder);
		return recorder;
	}

	/** Write the visit now if anything changed. */
	async flush(): Promise<void> {
		clearTimeout(this.flushTimer);
		this.flushTimer = undefined;
		if (!this.visit || !this.dirty) return;
		this.dirty = false;
		this.visit.updatedAt = Date.now();
		try {
			await putVisit(this.visit);
		} catch {
			// Storage full or gone: diagnostics aren't worth an error.
		}
	}

	/** How many visits are recorded (for the export menu). */
	async visits(): Promise<number> {
		await this.flush();
		const stored = await countVisits().catch(() => 0);
		return Math.max(stored, this.active ? 1 : 0);
	}

	/** Everything recorded, with a verdict per part of the app, as JSON. */
	async exportJson(): Promise<string> {
		await this.flush();
		let visits = await allVisits().catch(() => [] as VisitRecord[]);
		const current = this.visit;
		if (current && this.active) visits = [...visits.filter((v) => v.id !== current.id), current];
		const { buildReport } = await import("./report");
		const report = buildReport({
			visits,
			installId: this.ids().installId,
			build: BUILD,
			environment: detectEnvironment(),
			storage: await storageEstimate(),
			now: Date.now(),
		});
		return JSON.stringify(report, null, 1);
	}

	/**
	 * The three phase numbers over everything recorded, and the measurement
	 * row of the latest finished video (for docs/measurements.md).
	 */
	async phase(): Promise<{ metrics: PhaseMetrics; lastRow: string | null }> {
		await this.flush();
		let visits = await allVisits().catch(() => [] as VisitRecord[]);
		const current = this.visit;
		if (current && this.active) visits = [...visits.filter((v) => v.id !== current.id), current];
		const recoveries = visits.sort((a, b) => a.startedAt - b.startedAt).flatMap((v) => v.recoveries);
		const finished = recoveries.filter((r) => r.outcome !== "running" || r.milestones.complete !== null);
		const last = finished.at(-1) ?? recoveries.at(-1);
		return { metrics: phaseMetrics(recoveries), lastRow: last ? measurementRow(last, BUILD) : null };
	}

	/** What the latest torrent session uploaded (null: none recorded). */
	async lastUpload(): Promise<NonNullable<SessionRecord["tunnel"]["upload"]> | null> {
		await this.flush();
		let visits = await allVisits().catch(() => [] as VisitRecord[]);
		const current = this.visit;
		if (current && this.active) visits = [...visits.filter((v) => v.id !== current.id), current];
		const sessions = visits.sort((a, b) => a.startedAt - b.startedAt).flatMap((v) => v.sessions ?? []);
		const last = sessions.sort((a, b) => a.startedAt - b.startedAt).findLast((s) => s.tunnel.upload !== undefined);
		return last?.tunnel.upload ? { ...last.tunnel.upload } : null;
	}

	/** Bytes by path (the gateways, WebRTC) of the latest torrent session that received any (null: none recorded). */
	async lastPaths(): Promise<PathsDiag | null> {
		await this.flush();
		let visits = await allVisits().catch(() => [] as VisitRecord[]);
		const current = this.visit;
		if (current && this.active) visits = [...visits.filter((v) => v.id !== current.id), current];
		const sessions = visits.flatMap((v) => v.sessions ?? []).sort((a, b) => a.startedAt - b.startedAt);
		const received = (p: SessionRecord["tunnel"]["paths"]) => (p ? DATA_PATHS.reduce((n, name) => n + (p[name]?.downloaded ?? 0), 0) : 0);
		const last = sessions.findLast((s) => received(s.tunnel.paths) > 0)?.tunnel.paths;
		if (!last) return null;
		const out = emptyPaths();
		for (const name of DATA_PATHS) {
			const p = last[name];
			if (p) out[name] = { ...p };
		}
		return out;
	}

	/**
	 * The escalation of the latest torrent session that escalated (M4-10;
	 * null: none recorded): its state and its failed attempts on the VPS
	 * gateway, read back from IndexedDB and checked.
	 */
	async lastEscalation(): Promise<LastEscalation | null> {
		await this.flush();
		let visits = await allVisits().catch(() => [] as VisitRecord[]);
		const current = this.visit;
		if (current && this.active) visits = [...visits.filter((v) => v.id !== current.id), current];
		const sessions = visits.flatMap((v) => v.sessions ?? []).sort((a, b) => a.startedAt - b.startedAt);
		for (const s of sessions.reverse()) {
			const e = lastEscalationOf(s);
			if (e) return e;
		}
		return null;
	}

	async clear(): Promise<void> {
		await clearVisits().catch(() => {});
		if (this.visit) this.visit = newVisit(this.visit.env, BUILD);
		this.active = false;
		this.dirty = false;
	}

	private touch(): void {
		if (!this.visit) return;
		this.active = true;
		this.dirty = true;
		this.flushTimer ??= setTimeout(() => {
			this.flushTimer = undefined;
			idle(() => void this.flush());
		}, FLUSH_MS);
	}

	/**
	 * A random id for this browser (so one user's exports can be told
	 * apart) and a secret salt for torrent ids, which is never exported.
	 */
	private ids(): { installId: string; salt: string } {
		if (this.identity) return this.identity;
		const stored = (key: string) => {
			const fresh = randomHex();
			try {
				const value = localStorage.getItem(key);
				if (value) return value;
				localStorage.setItem(key, fresh);
			} catch {
				// No localStorage: this visit gets its own.
			}
			return fresh;
		};
		this.identity = { installId: stored("mw-diag-id"), salt: stored("mw-diag-salt") };
		return this.identity;
	}

	private async torrentId(infoHash: string): Promise<string> {
		const data = new TextEncoder().encode(`${this.ids().salt}:${infoHash.toLowerCase()}`);
		return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", data))).slice(0, 12);
	}
}

/** The escalation of one session, for the Diagnostics menu (M4-10). */
export interface LastEscalation {
	state: EscalationStateName;
	reason: EscalationReasonName | null;
	/** WebSockets opened to the VPS gateway. */
	upgrades: number;
	/** Inbound peers it handed over. */
	accepted: number;
	/** Failed attempts by outcome (empty in records from before M4-10). */
	attempts: VpsAttemptsDiag;
}

/** A session's escalation, if it escalated, checked field by field (records come from IndexedDB). */
export function lastEscalationOf(s: SessionRecord): LastEscalation | null {
	const e = s?.tunnel?.escalation as Record<string, unknown> | undefined;
	if (!e || typeof e !== "object") return null;
	const state = ESCALATION_STATES.find((x) => x === e.state);
	const reason = ESCALATION_REASONS.find((x) => x === e.reason) ?? null;
	const upgrades = Number.isSafeInteger(e.upgrades) && (e.upgrades as number) >= 0 ? (e.upgrades as number) : 0;
	const accepted = Number.isSafeInteger(e.accepted) && (e.accepted as number) >= 0 ? (e.accepted as number) : 0;
	if (!state || (reason === null && upgrades === 0)) return null;
	return { state, reason, upgrades, accepted, attempts: parseVpsAttempts(e.attempts) ?? emptyVpsAttempts() };
}

/**
 * One video's recovery: engine hooks (a request finished) and the engine's
 * progress snapshots become milestones, stall and seek timings, and
 * per-service counters. Each call is a handful of comparisons.
 */
export class RecoveryRecorder implements EngineObserver {
	private readonly started: number;
	private ended = false;
	private phase: EngineSnapshot["phase"] | null = null;
	private lastAt: number;
	/** Verified pieces when the engine first knew (saved earlier). */
	private baseline: number | null = null;
	/** Pieces already verified (from storage) when the recovery started; null until `ready`. */
	private startVerified: number | null = null;
	private lastBytes = 0;
	private lastBytesAt: number;
	private stallFrom: number | null = null;
	private windowFrom: number | null = null;
	private windowBytes = 0;
	/** The engine's seek count at the last snapshot. */
	private seeks: number | null = null;
	private seekFrom: number | null = null;

	constructor(
		readonly record: RecoveryRecord,
		private readonly changed: () => void,
		private readonly finished: () => void = () => {},
		private readonly clock: () => number = () => performance.now(),
	) {
		this.started = clock();
		this.lastAt = this.started;
		this.lastBytesAt = this.started;
	}

	ready(meta: Metainfo, range: FileRange, verifiedPieces: number): void {
		if (this.ended) return;
		const traits = this.record.traits;
		traits.pieceLength = meta.pieceLength;
		traits.torrentSize = coarse(meta.totalLength);
		traits.files = meta.files.length;
		traits.resumed = Math.round((100 * verifiedPieces) / (range.lastPiece - range.firstPiece + 1)) / 100;
		this.startVerified = verifiedPieces;
		this.changed();
	}

	/** The engine's progress snapshot (every 200 ms). */
	sample(s: EngineSnapshot): void {
		if (this.ended) return;
		const now = this.clock();
		const at = Math.round(now - this.started);
		const r = this.record;
		const recovering = s.phase === "recovering";
		if (this.phase === "recovering") r.transfer.recoveringMs += Math.round(now - this.lastAt);
		this.lastAt = now;
		r.durationMs = at;

		if (s.phase !== this.phase) {
			if (recovering) {
				this.mark("recovering", at);
				this.lastBytesAt = now;
				this.windowFrom = now;
				this.windowBytes = s.bytesReceived;
			} else {
				this.closeStall(now);
			}
			if (s.phase === "complete") {
				this.mark("complete", at);
				r.outcome = "complete";
			} else if (s.phase === "error") {
				r.outcome = "error";
				r.error = scrub(s.message ?? "error");
			}
			this.phase = s.phase;
		}

		if (s.bytesReceived > this.lastBytes) {
			this.mark("firstByte", at);
			this.closeStall(now);
			this.lastBytes = s.bytesReceived;
			this.lastBytesAt = now;
		} else if (recovering && this.stallFrom === null && now - this.lastBytesAt >= STALL_AFTER_MS) {
			this.stallFrom = this.lastBytesAt;
			r.transfer.stalls++;
		}
		if (recovering && this.windowFrom !== null && now - this.windowFrom >= WINDOW_MS) {
			add(r.transfer.windows, RATE_BOUNDS, ((s.bytesReceived - this.windowBytes) * 1000) / (now - this.windowFrom));
			this.windowFrom = now;
			this.windowBytes = s.bytesReceived;
		}

		r.transfer.bytes = s.bytesReceived;
		if (s.tunnel) {
			const t = (r.tunnel ??= { upgrades: 0, messages: 0, known: 0, delivered: 0 });
			t.upgrades = Math.max(t.upgrades, s.tunnel.upgrades);
			t.messages = Math.max(t.messages, s.tunnel.messages);
			t.known = Math.max(t.known, s.tunnel.known);
			t.delivered = Math.max(t.delivered, s.tunnel.delivered);
		}
		r.integrity.hashFailures = s.hashFailures;
		r.integrity.banned = Math.max(r.integrity.banned, s.peers.banned);
		r.storage.kind = s.storage;
		r.storage.putErrors = s.storeErrors;
		const peers = r.peers;
		peers.known = s.peers.known;
		peers.reachable = s.peers.reachable;
		peers.usable = s.peers.usable;
		peers.active = s.peers.active;
		peers.backedOff = s.peers.backedOff;
		peers.banned = s.peers.banned;

		// The rest needs the scheduler (it exists from the "peers" phase on).
		if (s.states.length > 0 && s.phase !== "metadata" && s.phase !== "error") this.front(s, now, at);
		this.changed();
	}

	/** Startup milestones and seek timings, from how much is ready past the cursor. */
	private front(s: EngineSnapshot, now: number, at: number): void {
		const r = this.record;
		if (this.baseline === null) {
			// Nothing stored when the recovery started: a fresh start, even when the first
			// snapshot comes after the first pieces are in (a fast swarm, a slow page: seen in CI).
			const fresh = this.startVerified === 0;
			this.baseline = fresh ? 0 : s.verifiedPieces;
			r.traits.freshStart = fresh || s.front === s.cursor;
		}
		if (s.verifiedPieces > this.baseline) this.mark("firstPiece", at);
		const last = s.firstPiece + s.states.length - 1;
		// Wrapped: the front went back to the start with everything past the
		// seek in (the wrap itself is no seek).
		const ahead = s.front > last || s.wrapped ? Infinity : (s.front - s.cursor) * s.pieceLength;
		// Seeks once everything is in measure nothing.
		if (this.seeks !== null && s.seeks !== this.seeks && s.phase !== "complete") {
			r.seeks.count++;
			if (this.seekFrom !== null) r.seeks.abandoned++;
			this.seekFrom = now;
		}
		this.seeks = s.seeks;
		if (this.seekFrom !== null && ahead >= SEEK_READY_BYTES) {
			add(r.seeks.readyMs, MS_BOUNDS, now - this.seekFrom);
			this.seekFrom = null;
		}
		// Startup: verified from the cursor while it is at the start (after a
		// wrap too: the front counts from the start then, not "everything in").
		if ((s.cursor - s.firstPiece) * s.pieceLength < START_REGION_BYTES) {
			const fromStart = s.front > last ? Infinity : (s.front - s.cursor) * s.pieceLength;
			if (fromStart >= MiB) this.mark("ready1MiB", at);
			if (fromStart >= 4 * MiB) this.mark("ready4MiB", at);
			if (fromStart >= 16 * MiB) this.mark("ready16MiB", at);
		}
	}

	/** What the player reported: no per-frame hooks, a handful of events per video. */
	playback(event: PlayerEvent): void {
		// The player closes after the recovery has ended (it unmounts last):
		// its last totals still count.
		if (this.ended && event.type !== "stats") return;
		const p = (this.record.playback ??= newPlayback());
		switch (event.type) {
			case "loaded":
				p.loadMs = Math.round(event.ms);
				p.videoCodec = event.videoCodec;
				p.audioCodec = event.audioCodec;
				p.height = heightStep(event.height);
				break;
			case "started":
				p.startMs ??= Math.round(event.ms);
				p.mode = event.mode;
				break;
			case "waited":
				add(p.waits, MS_BOUNDS, event.ms);
				break;
			case "seeked":
				add(p.seeks, MS_BOUNDS, event.ms);
				break;
			case "error":
				p.error ??= scrub(`${event.stage}: ${event.message}`, 160);
				break;
			case "tracks":
				p.tracks = { audio: event.audio, subtitles: event.subtitles, imageSubtitles: event.imageSubtitles, external: event.external };
				break;
			case "trackChanged": {
				const changes = (p.trackChanges ??= { audio: 0, subtitle: 0, external: 0 });
				if (event.kind === "audio") changes.audio++;
				else if (event.external) changes.external++;
				else changes.subtitle++;
				break;
			}
			case "subtitleLoad": {
				const loads = (p.subtitleLoads ??= { ok: 0, fail: 0, ms: hist(MS_BOUNDS), errors: {} });
				if (event.ok) {
					loads.ok++;
					add(loads.ms, MS_BOUNDS, event.ms);
				} else {
					loads.fail++;
					bump(loads.errors, scrub(event.message ?? "failed", 120));
				}
				break;
			}
			case "stats":
				// Running totals of this video's player.
				p.playedMs = Math.max(p.playedMs, Math.round(event.playedMs));
				p.videoStutters = Math.max(p.videoStutters, event.videoStutters);
				p.audioStutters = Math.max(p.audioStutters, event.audioStutters);
				break;
		}
		this.changed();
	}

	end(): void {
		if (this.ended) return;
		const now = this.clock();
		const r = this.record;
		if (this.phase === "recovering") r.transfer.recoveringMs += Math.round(now - this.lastAt);
		this.closeStall(now);
		r.durationMs = Math.round(now - this.started);
		if (r.outcome === "running") r.outcome = "left";
		this.ended = true;
		this.changed();
		this.finished();
	}

	private mark(milestone: Milestone, at = Math.round(this.clock() - this.started)): void {
		this.record.milestones[milestone] ??= at;
	}

	private closeStall(now: number): void {
		if (this.stallFrom === null) return;
		this.record.transfer.stallMs += Math.round(now - this.stallFrom);
		this.stallFrom = null;
	}
}

/**
 * One torrent session: the lookup's outcome (and retries), and the
 * session worker's counters (dials by class and outcome, peers, metadata
 * source, the scout's stream) as it reports them every few seconds.
 */
export class SessionRecorder {
	private ended = false;
	private readonly started: number;

	constructor(
		readonly record: SessionRecord,
		private readonly changed: () => void,
		private readonly finished: () => void = () => {},
		private readonly clock: () => number = () => performance.now(),
	) {
		this.started = clock();
	}

	/** The file list arrived (from the cache, the VPS or a peer). */
	listed(source: MetadataOrigin): void {
		if (this.ended || this.record.lookup === "listed") return;
		this.record.lookup = "listed";
		this.record.lookupMs = Math.round(this.clock() - this.started);
		this.record.metadata ??= { source, ms: this.record.lookupMs };
		this.changed();
	}

	/** The lookup gave up (the session stays for a retry). */
	failed(reason: LookupFailure, progress: LookupProgress): void {
		if (this.ended) return;
		this.record.lookup = "failed";
		bump(this.record.failures, reason, 1, 8);
		this.progress(progress);
		this.changed();
	}

	retried(): void {
		if (this.ended) return;
		this.record.retries++;
		this.record.lookup = "running";
		this.changed();
	}

	progress(p: LookupProgress): void {
		const r = this.record.progress;
		r.found = Math.max(r.found, p.found);
		r.tried = Math.max(r.tried, p.tried);
		r.connected = Math.max(r.connected, p.connected);
	}

	/** The session worker's counters (running totals; peers at once: the most seen). */
	update(d: SessionDiag): void {
		if (this.ended) return;
		const t = this.record.tunnel;
		t.dials = { scout: copyDials(d.dials.scout), untried: copyDials(d.dials.untried), known: copyDials(d.dials.known) };
		t.connected = Math.max(t.connected, d.connected);
		t.unchoked = Math.max(t.unchoked, d.unchoked);
		t.delivering = Math.max(t.delivering, d.delivering);
		t.seeds = Math.max(t.seeds, d.seeds);
		t.firstUnchokeMs ??= d.firstUnchokeMs;
		t.sockets = Math.max(t.sockets, d.sockets);
		t.upgrades = Math.max(t.upgrades, d.upgrades);
		t.messages = Math.max(t.messages, d.messages);
		t.recycles = Math.max(t.recycles, d.recycles);
		t.untestedHighWater = Math.max(t.untestedHighWater, d.untestedHighWater);
		const u = (t.upload ??= { enabled: false, bytes: 0, unchoked: 0, messages: 0 });
		u.enabled = d.upload.enabled;
		u.bytes = Math.max(u.bytes, d.upload.bytes);
		u.unchoked = Math.max(u.unchoked, d.upload.unchoked);
		u.messages = Math.max(u.messages, d.upload.messages);
		const e = d.escalation;
		const kept = t.escalation;
		t.escalation = {
			state: e.state,
			reason: e.reason ?? kept?.reason ?? null,
			afterMs: e.afterMs ?? kept?.afterMs ?? null,
			upgrades: Math.max(kept?.upgrades ?? 0, e.upgrades),
			accepted: Math.max(kept?.accepted ?? 0, e.accepted),
			attempts: mergeAttempts(kept?.attempts, e.attempts),
		};
		// Running totals: the most seen, so a late update never lowers them.
		const paths = (t.paths ??= emptyPaths());
		for (const name of DATA_PATHS) {
			const p = (paths[name] ??= { downloaded: 0, uploaded: 0, connections: 0 });
			const q = d.paths[name];
			p.downloaded = Math.max(p.downloaded, q.downloaded);
			p.uploaded = Math.max(p.uploaded, q.uploaded);
			p.connections = Math.max(p.connections, q.connections);
		}
		const w = (t.webseeds ??= emptyWebSeeds());
		w.sources = Math.max(w.sources, d.webseeds.sources);
		w.refused = Math.max(w.refused, d.webseeds.refused);
		w.connected = Math.max(w.connected, d.webseeds.connected);
		for (const [k, v] of Object.entries(d.webseeds.failures)) w.failures[k] = Math.max(w.failures[k] ?? 0, v);
		for (const [k, v] of Object.entries(d.webseeds.dropped)) w.dropped[k] = Math.max(w.dropped[k] ?? 0, v);
		if (d.metadata) this.record.metadata = { ...d.metadata };
		this.record.scout = { ...d.scout };
		this.changed();
	}

	/** The session closed (another magnet, the page left, inactivity). */
	end(): void {
		if (this.ended) return;
		if (this.record.lookup === "running") this.record.lookup = "left";
		this.ended = true;
		this.changed();
		this.finished();
	}
}

/**
 * Failed VPS attempts (M4-10): the engine's running totals, so the most
 * seen per key (a late update never lowers them).
 */
function mergeAttempts(kept: VpsAttemptsDiag | undefined, next: VpsAttemptsDiag | undefined): VpsAttemptsDiag {
	const out = parseVpsAttempts(kept) ?? emptyVpsAttempts();
	const add = parseVpsAttempts(next);
	if (!add) return out;
	for (const outcome of VPS_ATTEMPT_OUTCOMES) {
		for (const [k, v] of Object.entries(add[outcome])) {
			if (out[outcome][k] === undefined && Object.keys(out[outcome]).length >= 16) continue;
			out[outcome][k] = Math.max(out[outcome][k] ?? 0, v);
		}
	}
	return out;
}

function copyDials(d: SessionDiag["dials"]["scout"]): SessionDiag["dials"]["scout"] {
	const failed: Counts = {};
	for (const [k, v] of Object.entries(d.failed).slice(0, 16)) failed[scrub(k, 32)] = v;
	return { attempted: d.attempted, succeeded: d.succeeded, failed };
}

const HEIGHTS = [240, 360, 480, 576, 720, 1080, 1440, 2160, 4320];

/** 800 (a cropped 1080p) → 1080: common steps only. */
function heightStep(height: number | null): number | null {
	if (!height || height <= 0) return null;
	return HEIGHTS.find((h) => height <= h) ?? HEIGHTS[HEIGHTS.length - 1];
}

/** Latency counts successes only: a failure's time is mostly its timeout. */
function note(t: Timed, ms: number, error: string | null): void {
	if (error === null) {
		t.ok++;
		add(t.ms, MS_BOUNDS, Math.round(ms));
	} else {
		t.fail++;
		bump(t.errors, scrub(error, 120), 1, 10);
	}
}

function extensionOf(path: string): string {
	const ext = path.split(".").pop()?.toLowerCase() ?? "";
	return /^[a-z0-9]{1,5}$/.test(ext) ? ext : "other";
}

function describeError(e: ErrorEvent): string {
	let where = "";
	try {
		const script = e.filename ? new URL(e.filename).pathname.split("/").pop() : "";
		if (script && e.lineno) where = ` @ ${script}:${e.lineno}:${e.colno}`;
	} catch {
		// Not a URL: leave the location out.
	}
	return `${e.message || "error"}${where}`;
}

function describeReason(reason: unknown): string {
	return reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
}

function idle(run: () => void): void {
	if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 5_000 });
	else setTimeout(run, 0);
}

async function storageEstimate(): Promise<{ usageMb: number; quotaMb: number; persisted: boolean } | null> {
	try {
		const { usage = 0, quota = 0 } = await navigator.storage.estimate();
		const persisted = (await navigator.storage.persisted?.()) ?? false;
		return { usageMb: Math.round(usage / MiB), quotaMb: Math.round(quota / MiB), persisted };
	} catch {
		return null;
	}
}

function randomHex(): string {
	return toHex(crypto.getRandomValues(new Uint8Array(16)));
}

function toHex(bytes: Uint8Array): string {
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export const diagnostics = new Diagnostics();
