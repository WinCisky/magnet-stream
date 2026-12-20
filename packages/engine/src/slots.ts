export interface SlotView {
	key: string;
	delivering: boolean;
	choked: boolean;
	slow: boolean;
	useless?: boolean;
	downloaded: number;
	score: number;
	openedAt: number;
	chokedSince?: number;
	patient?: boolean;
}

export function replacementVictim(slots: readonly SlotView[], now: number, chokeAfterMs: number, patienceMs = chokeAfterMs): SlotView | undefined {
	const chokedLongEnough = (s: SlotView) => now - (s.chokedSince ?? s.openedAt) >= (s.patient === true ? Math.max(chokeAfterMs, patienceMs) : chokeAfterMs);
	const replaceable = slots.filter((s) => !s.delivering && (s.useless === true || s.slow || (s.choked && chokedLongEnough(s))));
	if (replaceable.length === 0) return undefined;
	return replaceable.sort(
		(a, b) => Number(b.useless === true) - Number(a.useless === true) || a.downloaded - b.downloaded || a.score - b.score || a.openedAt - b.openedAt,
	)[0];
}

export interface RateSample {
	at: number;
	rate: number;
}

export function shouldAddSocket(
	samples: readonly RateSample[],
	now: number,
	windowMs: number,
	threshold: number,
	sockets: number,
	maxSockets: number,
): boolean {
	if (sockets >= maxSockets || !(threshold > 0) || samples.length === 0) return false;
	if (samples[0].at > now - windowMs) return false;
	for (const s of samples) {
		if (s.at <= now - windowMs) continue;
		if (s.rate >= threshold) return false;
	}
	return true;
}

export function requestAllowance(opts: {
	socketInflight: number;
	limit: number;
	peerOutstanding: number;
	peerReqq: number;
	blockLength: number;
}): number {
	const bySocket = Math.max(0, opts.limit - opts.socketInflight);
	const byQueue = Math.max(0, opts.peerReqq - opts.peerOutstanding) * opts.blockLength;
	return Math.min(bySocket, byQueue);
}
