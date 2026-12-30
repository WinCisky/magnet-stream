import {
	ConnectionManager,
	MetadataFetcher,
	MAX_TORRENT_TRACKERS,
	TorrentFileError,
	listing,
	magnetOf,
	magnetUri as magnetLink,
	parseMagnet,
	parseTorrentFile,
	pieceSize,
	readPeerBody,
	type Metainfo,
	type MetadataResult,
	type PeerBook,
	type ParsedTorrentFile,
	type PieceSource,
	type Recovery,
	type VpsAttempts,
} from "@magnet-stream/engine";
import { MetadataRace } from "./metadata-race.ts";
import { LookupWait, failureMessage, type LookupFacts, type LookupFailure, type LookupProgress } from "./lookup-wait.ts";
import { sessionMemory } from "./memory-db.ts";
import { openOpfsStore } from "./opfs-store.ts";
import { BridgedRtcProvider } from "./rtc-bridge.ts";
import { allowLocalTrackers } from "./webrtc-config.ts";
import { piecesOf, takeStored, toStoreError, type PieceFile, type StoreErrorCode } from "./piece-file.ts";
import {
	DIAL_CLASSES,
	WEB_SEED_REASON,
	parsePageMessage,
	type EscalationStart,
	type MetadataOrigin,
	type ScoutStreamStats,
	type SessionDiag,
	type VpsAttemptsDiag,
	type WorkerMessage,
} from "./session-protocol.ts";

const scope = self as unknown as {
	onmessage: ((event: MessageEvent) => void) | null;
	postMessage(message: unknown, transfer?: Transferable[]): void;
};
const LOOKUP_TICK_MS = 500;
const SOON_MS = 15_000;
const PROVISIONAL_RATE_THRESHOLD = 1_250_000;
let manager: ConnectionManager | undefined;
let lookup: AbortController | undefined;

interface Lookup {
	session: ConnectionManager;
	fetcher: MetadataFetcher;
	race: MetadataRace;
	wait: LookupWait;
	scout: ScoutStreamStats;
	discover(): void;
	tunnelDown: boolean;
	lastConnectAt: number;
	connectsSeen: number;
	startedAt: number;
	timer: ReturnType<typeof setInterval> | undefined;
	files: { listing: ReturnType<typeof listing>; bytes: Uint8Array; source: MetadataOrigin } | undefined;
}
let current: Lookup | undefined;
const recoveries = new Map<number, Recovery>();
/** Recoveries whose store is opening, with what the page asked for meanwhile. */
const starting = new Map<number, { position: number; have: Set<number> }>();
/** What a recovery takes from the store at its start: a subtitle file, or the pieces a video shares with the files beside it. */
const MAX_TAKEN_BYTES = 64 * 1024 * 1024;
const STATS_EVERY_MS = 5_000;
let statsTimer: ReturnType<typeof setInterval> | undefined;
const PROGRESS_EVERY_MS = 500;
let progressTimer: ReturnType<typeof setInterval> | undefined;
let meta: Metainfo | undefined;
const STORE_IDLE_MS = 5_000;
let store: PieceFile | undefined;
let storeOpening: { done: Promise<PieceFile | undefined>; create: boolean } | undefined;
let storeTimer: ReturnType<typeof setTimeout> | undefined;
const saving = new Set<number>();
const MEMORY_WAIT_MS = 1_500;
const DISCOVERY_DEFER_MS = 10_000;
const NOTES_EVERY_MS = 5_000;
let notesTimer: ReturnType<typeof setInterval> | undefined;
let deferTimer: ReturnType<typeof setInterval> | undefined;
let memoryHash: string | undefined;
let savedNotes = "";
let idle = false;
let share = false;
let rtc: BridgedRtcProvider | undefined;

const pieceSource: PieceSource = {
	has: (piece) => store !== undefined && !store.isClosed && store.has(piece),
	pieces: () => (store && !store.isClosed ? store.pieces() : []),
	read: (piece, begin, length) => {
		if (!store || store.isClosed) throw new Error("the store is closed");
		return store.readBlock(piece, begin, length);
	},
};

scope.onmessage = (event: MessageEvent) => {
	const msg = parsePageMessage(event.data);
	if (!msg) return;
	if (msg.type === "stop") {
		stop();
		return;
	}
	if (msg.type === "start") {
		share = msg.upload ?? false;
		void start(msg.magnet, msg.gatewayUrl, msg.seedersUrl, msg.capMs, msg.escalation, msg.webrtc === true, msg.torrent);
		return;
	}
	if (msg.type === "rtc-channel" || msg.type === "rtc-local" || msg.type === "rtc-failed") {
		if (rtc) rtc.handle(msg);
		else if (msg.type === "rtc-channel") msg.channel.close();
		return;
	}
	if (msg.type === "upload") {
		share = msg.enabled;
		manager?.setUpload(share);
		postStats();
		return;
	}
	if (msg.type === "retry") {
		retry();
		return;
	}
	if (msg.type === "idle") {
		idle = true;
		manager?.suspend();
		postStats();
		void saveNotes();
		return;
	}
	if (msg.type === "recover") {
		idle = false;
		void recover(msg.id, msg.offset, msg.size, msg.position, msg.have, msg.save);
		return;
	}
	if (msg.type === "read") {
		void readPiece(msg.req, msg.piece);
		return;
	}
	if (msg.type === "bitrate") {
		manager?.setBitrate(msg.bytesPerSecond);
		return;
	}
	if (msg.type === "release") {
		if (saving.size === 0) closeStore();
		post({ type: "released", req: msg.req });
		return;
	}
	const opening = starting.get(msg.id);
	if (opening) {
		if (msg.type === "seek" || msg.type === "position") opening.position = msg.byte;
		else if (msg.type === "lost") opening.have.delete(msg.piece);
		else if (msg.type === "end") {
			starting.delete(msg.id);
			unsave(msg.id);
		}
		return;
	}
	const recovery = recoveries.get(msg.id);
	if (!recovery) return;
	if (msg.type === "seek") recovery.seek(msg.byte);
	else if (msg.type === "position") recovery.setPosition(msg.byte);
	else if (msg.type === "lost") recovery.forget(msg.piece);
	else if (msg.type === "end") {
		recoveries.delete(msg.id);
		unsave(msg.id);
		recovery.stop();
	}
};

function post(message: WorkerMessage, transfer?: Transferable[]): void {
	scope.postMessage(message, transfer ?? []);
}

function fail(message: string): void {
	post({ type: "error", message: message.slice(0, 200) });
}

async function start(
	magnetUri: string,
	gatewayUrl: string,
	seedersUrl: string,
	capMs: number | undefined,
	escalation: EscalationStart | undefined,
	webrtc: boolean,
	torrentBytes?: ArrayBuffer,
): Promise<void> {
	stop();
	let magnet;
	try {
		magnet = parseMagnet(magnetUri);
	} catch (e) {
		fail(e instanceof Error ? e.message : "bad magnet");
		return;
	}
	lookup = new AbortController();
	const signal = lookup.signal;
	let torrent: ParsedTorrentFile | undefined;
	if (torrentBytes) {
		try {
			torrent = await parseTorrentFile(new Uint8Array(torrentBytes));
		} catch (e) {
			if (!signal.aborted) fail(e instanceof TorrentFileError ? e.message : "The .torrent file couldn't be read");
			return;
		}
		if (signal.aborted) return;
		const named = magnetOf(torrent);
		if (named.infoHashHex !== magnet.infoHashHex || (magnet.v1 && magnet.v1 !== named.v1) || (magnet.v2 && magnet.v2 !== named.v2)) {
			fail("The .torrent file doesn't match the torrent");
			return;
		}
		magnet = {
			...magnet,
			trackers: [...new Set([...magnet.trackers, ...named.trackers])].slice(0, MAX_TORRENT_TRACKERS),
			webSeeds: [...new Set([...magnet.webSeeds, ...named.webSeeds])],
		};
	}
	const infoHash = magnet.infoHashHex;
	const startedAt = Date.now();
	const memory = await within(sessionMemory(), MEMORY_WAIT_MS, null);
	const [cached, notes] = memory
		? await Promise.all([
				within(memory.metadata(infoHash).catch(() => null), MEMORY_WAIT_MS, null),
				within(memory.peerNotes(infoHash).catch(() => [] as unknown[]), MEMORY_WAIT_MS, [] as unknown[]),
			])
		: [null, [] as unknown[]];
	if (signal.aborted) return;
	const fetcher = new MetadataFetcher({ expected: { v1: magnet.v1, v2: magnet.v2, wire: magnet.infoHashHex } });
	rtc = webrtc && typeof WebSocket === "function" ? new BridgedRtcProvider((m) => post(m)) : undefined;
	const session = new ConnectionManager({
		gatewayUrl,
		infoHash: magnet.infoHash,
		allowPrivate: loopback(gatewayUrl),
		rateThreshold: PROVISIONAL_RATE_THRESHOLD,
		onExtensions: (conn) => fetcher.offer(conn),
		onMetadata: (conn, message) => fetcher.onMessage(conn, message),
		onPeerClose: (conn) => fetcher.onClose(conn),
		upload: { source: pieceSource, enabled: share },
		webSeeds: { urls: magnet.webSeeds },
		escalation: escalation
			? {
					gatewayUrl: escalation.gatewayUrl ?? undefined,
					trackers: magnet.trackers,
					minDelivering: escalation.minDelivering,
					escalateAfterMs: escalation.escalateAfterMs,
					warnAfterMs: escalation.warnAfterMs,
					withdrawAfterMs: escalation.withdrawAfterMs,
				}
			: undefined,
		webrtc: rtc ? { provider: rtc, trackers: magnet.trackers, allowLocal: allowLocalTrackers(self.origin) } : undefined,
	});
	manager = session;
	statsTimer ??= setInterval(postStats, STATS_EVERY_MS);
	session.book.restore(notes);
	session.addPeers(magnet.peers, "magnet");
	const peersUrl = new URL("/peers", seedersUrl);
	peersUrl.searchParams.set("ih", magnet.infoHashHex);
	if (magnet.trackers.length > 0) peersUrl.searchParams.set("magnet", torrent ? magnetLink(magnet) : magnetUri);
	const l: Lookup = {
		session,
		fetcher,
		race: new MetadataRace(fetcher),
		wait: new LookupWait(startedAt, capMs),
		scout: { state: "idle", streams: 0, peers: 0, alive: 0, seeds: 0, dead: 0, unknown: 0, rejected: 0, info: "none", firstPeerMs: null },
		discover: () => {},
		tunnelDown: false,
		lastConnectAt: 0,
		connectsSeen: 0,
		startedAt,
		timer: undefined,
		files: undefined,
	};
	current = l;
	const fromFile = torrent ? await l.race.offer(torrent.infoBytes, "file") : false;
	const fromCache = !fromFile && cached ? await l.race.offer(cached, "cache") : false;
	const known = fromFile || fromCache;
	if (signal.aborted || manager !== session) return;
	let count = 0;
	l.discover = () => {
		if (l.scout.state === "open" || signal.aborted || manager !== session) return;
		clearDeferral();
		const scout = l.scout;
		scout.state = "open";
		scout.streams++;
		session.setDiscovering(true);
		void readStream(peersUrl.toString(), signal, {
			onPeer: (address, facts) => {
				count++;
				scout.peers++;
				scout.firstPeerMs ??= Date.now() - startedAt;
				if (facts?.alive === true) {
					scout.alive++;
					if (facts.seed === true) scout.seeds++;
				} else if (facts?.alive === false) scout.dead++;
				else scout.unknown++;
				session.addPeers([address], "discovery", [facts]);
				post({ type: "peers", count });
			},
			onInfo: (bytes) => {
				if (fetcher.isDone) {
					scout.info = "late";
					return;
				}
				void l.race.offer(bytes, "vps").then((ok) => {
					if (scout.info === "none") scout.info = ok ? "accepted" : fetcher.isDone ? "late" : "rejected";
					postStats();
				});
			},
		}).then(
			(result) => {
				scout.rejected += result.rejected;
				if (manager !== session) return;
				session.setDiscovering(false);
				scout.state = "done";
				postStats();
			},
			() => {
				if (manager !== session || signal.aborted) return;
				session.setDiscovering(false);
				scout.state = "failed";
				postStats();
			},
		);
	};
	const remembered = [...session.book.entries()].some((p) => p.remembered > 0 && !p.banned);
	if (known && remembered) deferDiscovery(session, l.discover);
	else l.discover();
	session.connect().catch(() => {
		if (manager === session && session.socketsOpen === 0) l.tunnelDown = true;
	});
	void l.race.done.then(
		({ result, source }) => found(l, result, source, memory),
		() => {},
	);
	if (!known) watch(l);
}

function found(l: Lookup, result: MetadataResult, source: MetadataOrigin, memory: Awaited<ReturnType<typeof sessionMemory>>): void {
	const session = l.session;
	if (manager !== session || current !== l) return;
	stopWatching(l);
	if (source === "vps") l.scout.info = "accepted";
	session.setInfo(result.meta, source, result.bytes);
	meta = result.meta;
	memoryHash = result.meta.infoHash;
	if (source !== "cache") void memory?.rememberMetadata(result.meta.infoHash, result.bytes).catch(() => {});
	l.files = { listing: listing(result.meta), bytes: result.bytes, source };
	postFiles(l);
	postStats();
	notesTimer ??= setInterval(() => void saveNotes(), NOTES_EVERY_MS);
	void saveNotes();
}

function postFiles(l: Lookup): void {
	if (!l.files) return;
	const info = l.files.bytes.slice().buffer;
	post({ type: "files", listing: l.files.listing, info, source: l.files.source }, [info]);
}

function watch(l: Lookup): void {
	stopWatching(l);
	l.timer = setInterval(() => judge(l), LOOKUP_TICK_MS);
}

function stopWatching(l: Lookup): void {
	if (l.timer !== undefined) clearInterval(l.timer);
	l.timer = undefined;
}

function judge(l: Lookup): void {
	if (current !== l || manager !== l.session || l.files) return stopWatching(l);
	const now = Date.now();
	const { facts, progress } = sample(l, now);
	const verdict = l.wait.judge(facts, now);
	if (verdict.state === "waiting") {
		post({ type: "lookup", progress });
		return;
	}
	stopWatching(l);
	const reason: LookupFailure = verdict.reason === "exhausted" && l.tunnelDown ? "tunnel" : verdict.reason;
	post({ type: "lookup-failed", reason, message: failureMessage(reason, progress, l.scout.state !== "failed"), progress });
	postStats();
}

function sample(l: Lookup, now: number): { facts: LookupFacts; progress: LookupProgress } {
	const { session, scout } = l;
	const counts = hope(session.book, now);
	const diag = session.diagnostics();
	const connects = DIAL_CLASSES.reduce((n, k) => n + diag.dials[k].succeeded, 0);
	if (connects > l.connectsSeen) {
		l.connectsSeen = connects;
		l.lastConnectAt = now;
	}
	const tunnel = !l.tunnelDown || session.socketsOpen > 0;
	if (session.socketsOpen > 0) l.tunnelDown = false;
	const facts: LookupFacts = {
		discoveryDone: scout.state === "done" || scout.state === "failed",
		candidates: tunnel ? counts.candidates : 0,
		dialling: counts.dialling,
		fetching: l.fetcher.pending,
		lastConnectAt: l.lastConnectAt,
		checking: l.race.checking,
		webrtc: session.webrtcPending,
	};
	const progress: LookupProgress = {
		found: session.book.size,
		tried: counts.tried,
		connected: session.liveCount,
		elapsedMs: l.wait.elapsed(now),
		discovering: scout.state === "open",
	};
	return { facts, progress };
}

function hope(book: PeerBook, now: number): { candidates: number; dialling: number; tried: number } {
	let dialling = 0;
	let tried = 0;
	let soon = 0;
	for (const p of book.entries()) {
		if (p.state !== "new") tried++;
		if (p.state === "connecting") dialling++;
		else if (p.state === "failed" && !p.banned && p.retryAt > now && p.retryAt <= now + SOON_MS) soon++;
	}
	return { candidates: book.candidates(Infinity).length + soon, dialling, tried };
}

function retry(): void {
	const l = current;
	if (!l || manager !== l.session) return;
	if (l.files) {
		postFiles(l);
		return;
	}
	l.wait.restart(Date.now());
	l.discover();
	if (l.session.socketsOpen === 0) {
		l.tunnelDown = false;
		l.session.connect().catch(() => {
			if (manager === l.session && l.session.socketsOpen === 0) l.tunnelDown = true;
		});
	}
	watch(l);
	judge(l);
}

async function readStream(
	url: string,
	signal: AbortSignal,
	handlers: Parameters<typeof readPeerBody>[1],
): Promise<Awaited<ReturnType<typeof readPeerBody>>> {
	const res = await fetch(url, { signal, headers: { accept: "application/x-ndjson" } });
	if (!res.ok || !res.body) throw new Error(`peers request failed (${res.status})`);
	return readPeerBody(res.body, handlers);
}

function deferDiscovery(session: ConnectionManager, discover: () => void): void {
	let served = Date.now();
	clearDeferral();
	deferTimer = setInterval(() => {
		if (manager !== session) return clearDeferral();
		const now = Date.now();
		if (idle && recoveries.size === 0) {
			served = now;
			return;
		}
		if (session.diagnostics().delivering > 0 || (recoveries.size === 0 && session.liveCount > 0)) served = now;
		let dialling = false;
		for (const p of session.book.entries()) if (p.state === "connecting") dialling = true;
		const exhausted = session.liveCount === 0 && !dialling && session.book.candidates(1).length === 0;
		if (exhausted || now - served >= DISCOVERY_DEFER_MS) discover();
	}, 1_000);
}

function clearDeferral(): void {
	if (deferTimer !== undefined) clearInterval(deferTimer);
	deferTimer = undefined;
}

async function saveNotes(): Promise<void> {
	const session = manager;
	const infoHash = memoryHash;
	if (!session || !infoHash || !meta) return;
	const notes = session.book.notes();
	const text = JSON.stringify(notes);
	if (text === savedNotes) return;
	const memory = await sessionMemory();
	if (!memory) return;
	try {
		if (await memory.rememberPeers(infoHash, notes)) savedNotes = text;
	} catch {
	}
}

async function recover(id: number, offset: number, size: number, position: number, have: number[], save: boolean): Promise<void> {
	const session = manager;
	const m = meta;
	if (!session || !m || recoveries.has(id) || starting.has(id)) return;
	const wanted = { position, have: new Set(have) };
	starting.set(id, wanted);
	if (save) saving.add(id);
	const opened = await openStore(save);
	if (manager !== session || starting.get(id) !== wanted) return;
	starting.delete(id);
	if (save && !opened.store) post({ type: "store-error", id, code: opened.code });
	const known = wanted.have;
	const [first, end] = piecesOf(offset, size, m.pieceLength);
	const last = Math.min(end, m.pieceCount - 1);
	const taken = opened.store ? takeStored(opened.store, first, last, known, MAX_TAKEN_BYTES) : new Map<number, Uint8Array>();
	for (const [piece, data] of taken) {
		known.add(piece);
		const { buffer } = data;
		post({ type: "piece", id, piece, data: buffer as ArrayBuffer, stored: save }, [buffer]);
	}
	let whole = true;
	for (let piece = first; piece <= last && whole; piece++) whole = known.has(piece);
	if (whole) {
		unsave(id);
		post({ type: "recovered", id });
		return;
	}
	if (save) for (const piece of opened.store?.pieces() ?? []) if (piece < first || piece > last) known.add(piece);
	const reported = new Set<StoreErrorCode>();
	let recovery: Recovery;
	try {
		recovery = session.recover(
			{ offset, size },
			{
				position: wanted.position,
				have: known,
				onPiece: (piece, data) => {
					if (recoveries.get(id) !== recovery) return;
					let stored = false;
					if (save && store && !store.isClosed) {
						try {
							store.write(piece, data);
							stored = true;
						} catch (e) {
							const code = toStoreError(e).code;
							if (!reported.has(code)) post({ type: "store-error", id, code });
							reported.add(code);
						}
					}
					const copy = data.slice();
					post({ type: "piece", id, piece, data: copy.buffer, stored }, [copy.buffer]);
				},
			},
		);
	} catch (e) {
		unsave(id);
		fail(e instanceof Error ? e.message : "recovery failed");
		return;
	}
	recoveries.set(id, recovery);
	progressTimer ??= setInterval(postProgress, PROGRESS_EVERY_MS);
	void recovery.done.then((complete) => {
		if (recoveries.get(id) !== recovery) return;
		recoveries.delete(id);
		unsave(id);
		postProgress();
		if (complete) post({ type: "recovered", id });
		postStats();
		void saveNotes();
	});
}

async function openStore(create: boolean): Promise<{ store: PieceFile; code?: undefined } | { store?: undefined; code: StoreErrorCode }> {
	armStoreTimer();
	if (store && !store.isClosed) return { store };
	const m = meta;
	if (!m) return { code: "unavailable" };
	if (typeof navigator === "undefined" || typeof navigator.storage?.getDirectory !== "function") return { code: "unavailable" };
	const pending = storeOpening;
	if (pending && create && !pending.create) {
		await pending.done;
		return openStore(true);
	}
	let code: StoreErrorCode = "io";
	if (!pending) {
		const opening = {
			create,
			done: openOpfsStore(m.infoHash, { pieceLength: m.pieceLength, pieceCount: m.pieceCount, pieceSize: (p) => pieceSize(m, p) }, { create })
				.then(
					(opened) => {
						if (meta !== m) {
							opened.close();
							return undefined;
						}
						store = opened;
						return opened;
					},
					(e: unknown) => {
						code = toStoreError(e).code;
						return undefined;
					},
				)
				.finally(() => {
					if (storeOpening === opening) storeOpening = undefined;
				}),
		};
		storeOpening = opening;
	}
	const opened = await storeOpening!.done;
	armStoreTimer();
	return opened ? { store: opened } : { code };
}

function armStoreTimer(): void {
	if (storeTimer !== undefined) clearTimeout(storeTimer);
	storeTimer = setTimeout(() => {
		storeTimer = undefined;
		if (saving.size === 0) closeStore();
	}, STORE_IDLE_MS);
}

function unsave(id: number): void {
	if (saving.delete(id) && saving.size === 0) armStoreTimer();
}

function closeStore(): void {
	if (storeTimer !== undefined) clearTimeout(storeTimer);
	storeTimer = undefined;
	try {
		store?.close();
	} catch {
	}
	store = undefined;
}

async function readPiece(req: number, piece: number): Promise<void> {
	const opened = await openStore(false);
	let data: ArrayBuffer | null = null;
	try {
		if (opened.store?.has(piece)) data = opened.store.readPiece(piece).buffer as ArrayBuffer;
	} catch {
		data = null;
	}
	post({ type: "read-result", req, piece, data }, data ? [data] : []);
}

function postProgress(): void {
	const session = manager;
	if (!session) return;
	for (const [id, recovery] of recoveries) {
		const assembling = recovery.assembling().slice(0, 4096).flat();
		post({
			type: "progress",
			id,
			assembling,
			bytes: session.downloadedBytes,
			live: session.liveCount,
			hashFailures: session.hashFailures,
			banned: session.bannedPeers,
			hedges: session.hedges,
			cancels: session.cancels,
			windowBytes: recovery.windowBytes(),
			rateThreshold: Math.round(session.rateThreshold ?? 0),
		});
	}
	if (recoveries.size > 0) post({ type: "health", health: session.swarmHealth() });
	if (recoveries.size === 0 && progressTimer !== undefined) {
		clearInterval(progressTimer);
		progressTimer = undefined;
	}
}

function postStats(): void {
	if (!manager) return;
	const { known, delivered } = manager.book.counts();
	post({ type: "stats", upgrades: manager.upgrades, messages: manager.messagesSent, known, delivered });
	const l = current;
	if (l && l.session === manager) post({ type: "diag", diag: diagOf(l) });
}

function diagOf(l: Lookup): SessionDiag {
	const d = l.session.diagnostics();
	const source = d.metadata?.source;
	const reasons = (failed: Record<string, number>) => {
		const out: Record<string, number> = {};
		for (const [k, v] of Object.entries(failed).slice(0, 16)) if (/^[a-z_]{1,32}$/.test(k)) out[k] = v;
		return out;
	};
	const dials = {} as SessionDiag["dials"];
	for (const kind of DIAL_CLASSES) dials[kind] = { attempted: d.dials[kind].attempted, succeeded: d.dials[kind].succeeded, failed: reasons(d.dials[kind].failed) };
	return {
		dials,
		connected: d.connected,
		unchoked: d.unchoked,
		delivering: d.delivering,
		seeds: d.seeds,
		firstUnchokeMs: d.firstUnchokeMs === null ? null : Math.max(0, Math.round(d.firstUnchokeMs)),
		metadata: d.metadata && (source === "cache" || source === "vps" || source === "peer" || source === "file") ? { source, ms: Math.max(0, Math.round(d.metadata.ms)) } : null,
		sockets: d.sockets,
		upgrades: d.upgrades,
		messages: d.messagesSent,
		recycles: d.recycles,
		untestedHighWater: d.untestedHighWater,
		scout: { ...l.scout },
		upload: { enabled: d.upload.enabled, bytes: d.upload.bytes, unchoked: d.upload.unchoked, messages: d.upload.messages },
		escalation: {
			state: d.escalation.state,
			reason: d.escalation.reason,
			afterMs: d.escalation.afterMs === null ? null : Math.max(0, Math.round(d.escalation.afterMs)),
			upgrades: d.escalation.upgrades,
			accepted: d.accepted,
			attempts: vpsAttempts(d.escalation.attempts),
		},
		paths: {
			cloudflare: { ...d.paths.cloudflare },
			vps: { ...d.paths.vps },
			webseed: { ...d.paths.webseed },
			webrtc: { ...d.paths.webrtc },
		},
		webseeds: {
			sources: d.webseeds.sources,
			refused: d.webseeds.refused,
			connected: d.webseeds.connected,
			failures: webSeedReasons(d.webseeds.failures),
			dropped: webSeedReasons(d.webseeds.dropped),
		},
	};
}

function webSeedReasons(counts: Record<string, number>): Record<string, number> {
	const out: Record<string, number> = {};
	for (const [k, v] of Object.entries(counts).slice(0, 16)) if (WEB_SEED_REASON.test(k) && !(k in Object.prototype) && Number.isInteger(v) && v >= 0) out[k] = v;
	return out;
}

function vpsAttempts(a: VpsAttempts): VpsAttemptsDiag {
	const keep = (counts: Record<string, number>) => {
		const out: Record<string, number> = {};
		for (const [k, v] of Object.entries(counts).slice(0, 16)) if (/^[a-z0-9][a-z0-9_]{0,31}$/.test(k) && Number.isInteger(v) && v >= 0) out[k] = v;
		return out;
	};
	return { notOpened: keep(a.notOpened), closed: keep(a.closed), refused: keep(a.refused) };
}

function stop(): void {
	postStats();
	void saveNotes();
	clearDeferral();
	if (notesTimer !== undefined) clearInterval(notesTimer);
	notesTimer = undefined;
	memoryHash = undefined;
	savedNotes = "";
	idle = false;
	if (statsTimer !== undefined) clearInterval(statsTimer);
	statsTimer = undefined;
	for (const recovery of recoveries.values()) recovery.stop();
	recoveries.clear();
	starting.clear();
	saving.clear();
	closeStore();
	meta = undefined;
	if (progressTimer !== undefined) clearInterval(progressTimer);
	progressTimer = undefined;
	lookup?.abort();
	lookup = undefined;
	if (current) stopWatching(current);
	current = undefined;
	manager?.stop();
	manager = undefined;
	rtc?.closeAll();
	rtc = undefined;
}

function loopback(url: string): boolean {
	try {
		const host = new URL(url).hostname;
		return host === "localhost" || host === "127.0.0.1" || host === "::1";
	} catch {
		return false;
	}
}

function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(fallback), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			() => {
				clearTimeout(timer);
				resolve(fallback);
			},
		);
	});
}
