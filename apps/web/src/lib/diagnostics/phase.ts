import type { RecoveryRecord } from "./records";

export const MESSAGES_PER_REQUEST = 20;
export const REQUESTS_PER_GB_BUDGET = 40;
const MB = 1e6;
const GB = 1e9;

export interface PhaseMetrics {
	recoveries: number;
	firstPieceSeconds: { median: number | null; p90: number | null; n: number };
	sustainedMBps: number | null;
	billedRequestsPerGB: number | null;
	billed: { requests: number; upgrades: number; messages: number; bytes: number };
	budgetPerGB: number;
	withinBudget: boolean | null;
}

export function firstPieceMs(r: RecoveryRecord): number | null {
	const first = r.milestones.firstPiece;
	if (first === null || r.traits.freshStart !== true) return null;
	return (r.lookupMs ?? 0) + first;
}

export function billedRequests(r: RecoveryRecord): number | null {
	if (!r.tunnel) return null;
	return r.tunnel.upgrades + r.tunnel.messages / MESSAGES_PER_REQUEST;
}

export function phaseMetrics(recoveries: readonly RecoveryRecord[]): PhaseMetrics {
	const firsts = recoveries.map(firstPieceMs).filter((ms): ms is number => ms !== null);
	const recovering = recoveries.filter((r) => r.transfer.recoveringMs > 0 && r.transfer.bytes > 0);
	const recoveringMs = recovering.reduce((n, r) => n + r.transfer.recoveringMs, 0);
	const recoveringBytes = recovering.reduce((n, r) => n + r.transfer.bytes, 0);
	const tunnelled = recoveries.filter((r) => r.tunnel && r.transfer.bytes > 0);
	const billed = { requests: 0, upgrades: 0, messages: 0, bytes: 0 };
	for (const r of tunnelled) {
		billed.upgrades += r.tunnel!.upgrades;
		billed.messages += r.tunnel!.messages;
		billed.bytes += r.transfer.bytes;
	}
	billed.requests = round(billed.upgrades + billed.messages / MESSAGES_PER_REQUEST);
	const perGB = billed.bytes > 0 ? round(billed.requests / (billed.bytes / GB)) : null;
	const ids = new Set([...recoveries.filter((r) => firstPieceMs(r) !== null), ...recovering, ...tunnelled].map((r) => r.id));
	return {
		recoveries: ids.size,
		firstPieceSeconds: { median: seconds(percentile(firsts, 0.5)), p90: seconds(percentile(firsts, 0.9)), n: firsts.length },
		sustainedMBps: recoveringMs > 0 ? round(recoveringBytes / MB / (recoveringMs / 1000)) : null,
		billedRequestsPerGB: perGB,
		billed,
		budgetPerGB: REQUESTS_PER_GB_BUDGET,
		withinBudget: perGB === null ? null : perGB <= REQUESTS_PER_GB_BUDGET,
	};
}

export function measurementRow(r: RecoveryRecord, build: string): string {
	const first = firstPieceMs(r);
	const mbps = r.transfer.recoveringMs > 0 ? r.transfer.bytes / MB / (r.transfer.recoveringMs / 1000) : null;
	const requests = billedRequests(r);
	const perGB = requests !== null && r.transfer.bytes > 0 ? requests / (r.transfer.bytes / GB) : null;
	const cells = [
		new Date(r.startedAt).toISOString().slice(0, 10),
		build,
		`${(r.traits.fileSize / MB).toFixed(0)} MB`,
		r.tunnel ? `${r.tunnel.known} / ${r.tunnel.delivered}` : "n/a",
		first === null ? "n/a" : (first / 1000).toFixed(1),
		mbps === null ? "n/a" : mbps.toFixed(1),
		perGB === null ? "n/a" : perGB.toFixed(1),
		r.outcome,
	];
	return `| ${cells.join(" | ")} |`;
}

function percentile(values: number[], q: number): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}

function seconds(ms: number | null): number | null {
	return ms === null ? null : Math.round(ms / 100) / 10;
}

function round(n: number): number {
	return Math.round(n * 100) / 100;
}
