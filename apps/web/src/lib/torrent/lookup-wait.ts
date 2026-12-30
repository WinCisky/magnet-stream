export const DEFAULT_LOOKUP_CAP_MS = 120_000;
export const MIN_LOOKUP_CAP_MS = 5_000;
export const MAX_LOOKUP_CAP_MS = 30 * 60_000;
export const CONNECT_GRACE_MS = 5_000;

export interface LookupFacts {
	discoveryDone: boolean;
	candidates: number;
	dialling: number;
	fetching: number;
	lastConnectAt: number;
	checking: boolean;
	webrtc?: number;
}

export type LookupFailure = "exhausted" | "cap" | "tunnel";

export type LookupVerdict = { state: "waiting" } | { state: "failed"; reason: "exhausted" | "cap" };

export class LookupWait {
	private startedAt: number;
	readonly capMs: number;

	constructor(now: number, capMs = DEFAULT_LOOKUP_CAP_MS) {
		this.startedAt = now;
		this.capMs = clampCap(capMs);
	}

	restart(now: number): void {
		this.startedAt = now;
	}

	elapsed(now: number): number {
		return Math.max(0, now - this.startedAt);
	}

	judge(facts: LookupFacts, now: number): LookupVerdict {
		if (this.elapsed(now) >= this.capMs) return { state: "failed", reason: "cap" };
		return hasHope(facts, now) ? { state: "waiting" } : { state: "failed", reason: "exhausted" };
	}
}

export function hasHope(f: LookupFacts, now: number): boolean {
	if (!f.discoveryDone || f.checking) return true;
	if (f.candidates > 0 || f.dialling > 0 || f.fetching > 0 || (f.webrtc ?? 0) > 0) return true;
	return f.lastConnectAt > 0 && now - f.lastConnectAt < CONNECT_GRACE_MS;
}

export function clampCap(ms: number | undefined): number {
	if (typeof ms !== "number" || !Number.isFinite(ms)) return DEFAULT_LOOKUP_CAP_MS;
	return Math.min(MAX_LOOKUP_CAP_MS, Math.max(MIN_LOOKUP_CAP_MS, Math.round(ms)));
}

export interface LookupProgress {
	found: number;
	tried: number;
	connected: number;
	elapsedMs: number;
	discovering: boolean;
}

/** What a lookup under way reads, its short form for a narrow page, and what a screen reader says: no counts, which change twice a second. */
export function progressText(progress: LookupProgress | null): { long: string; short: string; said: string } {
	const fetching = "Fetching torrent metadata…";
	if (!progress || (progress.found === 0 && progress.elapsedMs < 1_000)) return { long: fetching, short: fetching, said: fetching };
	const { found, tried, connected } = progress;
	const counts = `${tried} tried · ${connected} connected`;
	const said = "Looking for the file list…";
	return { long: `${said} ${found} ${found === 1 ? "peer" : "peers"} found · ${counts}`, short: `File list… ${found} found · ${counts}`, said };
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

/** `asked`: the discovery service answered, so an empty result means an empty swarm. */
export function failureMessage(reason: LookupFailure, progress: LookupProgress, asked = true): string {
	if (reason === "cap") {
		const s = Math.round(progress.elapsedMs / 1000);
		return `The file list didn't arrive within ${s} s (${progress.found} peers found, ${progress.tried} tried, ${progress.connected} connected). Retry to keep looking.`;
	}
	if (reason === "tunnel") return "Couldn't reach the tunnel gateway. Retry in a moment.";
	if (progress.tried === 0) {
		if (!asked) return "Couldn't ask who is sharing this torrent. Retry in a moment.";
		return "Nobody reachable is sharing this torrent right now, whatever seeder count a search site shows. Retry to ask again.";
	}
	return `None of the ${progress.found} ${progress.found === 1 ? "peer" : "peers"} found sent the file list (${progress.tried} tried). Retry to ask again.`;
}
