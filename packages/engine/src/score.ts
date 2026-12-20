export const WARM_MS = 30_000;

export interface ScoreFacts {
	reachable: boolean;
	seed: boolean;
	unchokeMs: number | null;
	rate: number;
	blocks: number;
	lastBlockAt: number;
	consecutiveFailures: number;
	pieces: number;
	pieceCount: number;
	reqq: number;
	rejects: number;
}

export function connectionScore(facts: ScoreFacts, now: number): number {
	let s = 0;
	if (facts.reachable) s += 2;
	if (facts.seed) s += 1.5;
	if (facts.unchokeMs !== null) s += 1.5 - Math.min(facts.unchokeMs, 6000) / 2000;
	if (facts.rate > 0) s += Math.log2(1 + facts.rate / 65_536) * 1.25;
	else if (facts.blocks === 0) s += 0.5;
	if (facts.lastBlockAt > 0 && now - facts.lastBlockAt < WARM_MS) s += 0.5;
	s -= facts.consecutiveFailures * 1.5;
	if (facts.pieceCount > 0 && facts.pieces > 0) s += (facts.pieces / facts.pieceCount) * 1.5;
	if (facts.reqq > 0) s += Math.min(facts.reqq, 500) / 500;
	s -= Math.min(facts.rejects, 20) * 0.25;
	return s;
}
