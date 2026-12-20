import { BLOCK_SIZE } from "./metainfo.ts";

export interface AttributionOptions {
	strikesToBan?: number;
	maxSuspectPieces?: number;
	maxAttemptsPerPiece?: number;
	maxPeers?: number;
}

export interface Verdict {
	struck: string[];
	banned: string[];
	isolate: boolean;
	culprits: string[];
	attempt?: number;
}

interface Attempt {
	id: number;
	sources: (string | undefined)[];
	digests: Uint8Array[] | undefined;
}

const none = (): Verdict => ({ struck: [], banned: [], isolate: false, culprits: [] });

export class Attribution {
	private readonly opts: Required<AttributionOptions>;
	private readonly sources = new Map<number, (string | undefined)[]>();
	private readonly strikes = new Map<string, number>();
	private readonly bannedPeers = new Set<string>();
	private readonly suspects = new Map<number, Attempt[]>();
	private nextAttempt = 1;
	readonly counts = { sole: 0, mixed: 0, resolvedByDiff: 0, resolvedByLeaves: 0 };

	constructor(options: AttributionOptions = {}) {
		this.opts = { strikesToBan: 2, maxSuspectPieces: 256, maxAttemptsPerPiece: 4, maxPeers: 4096, ...options };
		this.opts.strikesToBan = Math.max(1, Math.floor(this.opts.strikesToBan));
	}

	record(piece: number, block: number, blocks: number, peer: string): void {
		if (!Number.isInteger(block) || block < 0 || block >= blocks) return;
		let s = this.sources.get(piece);
		if (!s || s.length !== blocks) this.sources.set(piece, (s = new Array<string | undefined>(blocks)));
		s[block] = peer;
	}

	take(piece: number): (string | undefined)[] {
		const s = this.sources.get(piece) ?? [];
		this.sources.delete(piece);
		return s;
	}

	clear(piece: number): void {
		this.sources.delete(piece);
	}

	forget(piece: number, peer: string): number[] {
		const s = this.sources.get(piece);
		if (!s) return [];
		const out: number[] = [];
		s.forEach((who, i) => {
			if (who !== peer) return;
			out.push(i);
			s[i] = undefined;
		});
		return out;
	}

	piecesFrom(peer: string): number[] {
		const out: number[] = [];
		for (const [piece, s] of this.sources) if (s.includes(peer)) out.push(piece);
		return out;
	}

	failed(piece: number, sources: readonly (string | undefined)[]): Verdict {
		const senders = distinct(sources);
		if (senders.length === 0) return none();
		if (senders.length === 1) {
			this.counts.sole++;
			const v = none();
			v.culprits.push(senders[0]);
			this.strike(senders[0], v);
			return v;
		}
		this.counts.mixed++;
		const attempt: Attempt = { id: this.nextAttempt++, sources: sources.slice(), digests: undefined };
		let list = this.suspects.get(piece);
		if (list) this.suspects.delete(piece);
		else list = [];
		list.push(attempt);
		while (list.length > this.opts.maxAttemptsPerPiece) list.shift();
		this.suspects.set(piece, list);
		while (this.suspects.size > this.opts.maxSuspectPieces) this.suspects.delete(this.suspects.keys().next().value!);
		return { ...none(), isolate: true, attempt: attempt.id };
	}

	setDigests(piece: number, attempt: number, digests: Uint8Array[]): void {
		const a = this.suspects.get(piece)?.find((x) => x.id === attempt);
		if (a && digests.length === a.sources.length) a.digests = digests;
	}

	suspected(piece: number): boolean {
		return this.suspects.has(piece);
	}

	passed(piece: number, digests: readonly Uint8Array[]): Verdict {
		const v = none();
		const list = this.suspects.get(piece);
		this.suspects.delete(piece);
		this.sources.delete(piece);
		if (!list) return v;
		for (const a of list) {
			if (!a.digests || a.digests.length !== digests.length) continue;
			const bad = new Set<string>();
			a.digests.forEach((d, i) => {
				const who = a.sources[i];
				if (who !== undefined && !equal(d, digests[i])) bad.add(who);
			});
			if (bad.size > 0) this.counts.resolvedByDiff++;
			for (const peer of bad) {
				if (!v.culprits.includes(peer)) v.culprits.push(peer);
				this.strike(peer, v);
			}
		}
		return v;
	}

	blame(piece: number, sources: readonly (string | undefined)[], bad: readonly number[], attempt?: number): Verdict {
		const v = none();
		if (attempt !== undefined) {
			const list = this.suspects.get(piece);
			const rest = list?.filter((a) => a.id !== attempt);
			if (rest && rest.length > 0) this.suspects.set(piece, rest);
			else this.suspects.delete(piece);
		}
		const who = new Set<string>();
		for (const b of bad) {
			const peer = Number.isInteger(b) ? sources[b] : undefined;
			if (peer !== undefined) who.add(peer);
		}
		if (who.size > 0) this.counts.resolvedByLeaves++;
		for (const peer of who) {
			v.culprits.push(peer);
			this.strike(peer, v);
		}
		return v;
	}

	strikesOf(peer: string): number {
		return this.strikes.get(peer) ?? 0;
	}

	isBanned(peer: string): boolean {
		return this.bannedPeers.has(peer);
	}

	get banned(): number {
		return this.bannedPeers.size;
	}

	private strike(peer: string, v: Verdict): void {
		if (this.bannedPeers.has(peer)) return;
		const n = (this.strikes.get(peer) ?? 0) + 1;
		this.strikes.delete(peer);
		this.strikes.set(peer, n);
		v.struck.push(peer);
		if (n >= this.opts.strikesToBan) {
			this.bannedPeers.add(peer);
			v.banned.push(peer);
		}
		while (this.strikes.size > this.opts.maxPeers) this.strikes.delete(this.strikes.keys().next().value!);
	}
}

function distinct(sources: readonly (string | undefined)[]): string[] {
	return [...new Set(sources.filter((s): s is string => s !== undefined))];
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

export async function blockDigests(data: Uint8Array): Promise<Uint8Array[]> {
	const out: Promise<ArrayBuffer>[] = [];
	for (let at = 0; at < data.length; at += BLOCK_SIZE) out.push(crypto.subtle.digest("SHA-1", data.subarray(at, at + BLOCK_SIZE) as Uint8Array<ArrayBuffer>));
	return (await Promise.all(out)).map((d) => new Uint8Array(d));
}
