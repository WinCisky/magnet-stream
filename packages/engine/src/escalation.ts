export interface EscalationConfig {
	minDelivering: number;
	escalateAfterMs: number;
	warnAfterMs: number;
	withdrawAfterMs: number;
}

export const ESCALATION_DEFAULTS: Readonly<EscalationConfig> = {
	minDelivering: 2,
	escalateAfterMs: 90_000,
	warnAfterMs: 30_000,
	withdrawAfterMs: 600_000,
};

export type EscalationReason = "few_peers" | "slow";

export interface EscalationInput {
	now: number;
	active: boolean;
	delivering: number;
	scoutExhausted: boolean;
	rate: number;
	bitrate: number;
	ownDelivering?: number;
	ownRate?: number;
}

export interface EscalationVerdict {
	belowBitrate: boolean;
	escalate: EscalationReason | undefined;
	withdraw: boolean;
}

function sane(value: number | undefined, fallback: number, min: number, max: number): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, value));
}

export function escalationConfig(over: Partial<EscalationConfig> = {}): EscalationConfig {
	return {
		minDelivering: Math.round(sane(over.minDelivering, ESCALATION_DEFAULTS.minDelivering, 1, 64)),
		escalateAfterMs: sane(over.escalateAfterMs, ESCALATION_DEFAULTS.escalateAfterMs, 0, 3_600_000),
		warnAfterMs: sane(over.warnAfterMs, ESCALATION_DEFAULTS.warnAfterMs, 0, 3_600_000),
		withdrawAfterMs: sane(over.withdrawAfterMs, ESCALATION_DEFAULTS.withdrawAfterMs, 0, 3_600_000),
	};
}

export class Escalation {
	readonly config: EscalationConfig;
	private fewSince: number | undefined;
	private slowSince: number | undefined;
	private decided: EscalationReason | undefined;
	private lastReason: EscalationReason | undefined;
	private healthySince: number | undefined;
	private below = false;
	withdrawals = 0;

	constructor(config: Partial<EscalationConfig> = {}) {
		this.config = escalationConfig(config);
	}

	get reason(): EscalationReason | undefined {
		return this.decided ?? this.lastReason;
	}

	get escalated(): boolean {
		return this.decided !== undefined;
	}

	get belowBitrate(): boolean {
		return this.below;
	}

	streaks(now: number): { fewMs: number; slowMs: number } {
		return {
			fewMs: this.fewSince === undefined ? 0 : Math.max(0, now - this.fewSince),
			slowMs: this.slowSince === undefined ? 0 : Math.max(0, now - this.slowSince),
		};
	}

	update(input: EscalationInput): EscalationVerdict {
		const { now } = input;
		if (!input.active) {
			this.fewSince = undefined;
			this.slowSince = undefined;
			this.healthySince = undefined;
			this.below = false;
			return { belowBitrate: false, escalate: undefined, withdraw: false };
		}
		const few = input.scoutExhausted && input.delivering < this.config.minDelivering;
		const slow = input.bitrate > 0 && Number.isFinite(input.rate) && input.rate < input.bitrate;
		if (few) this.fewSince ??= now;
		else this.fewSince = undefined;
		if (slow) this.slowSince ??= now;
		else this.slowSince = undefined;
		this.below = this.slowSince !== undefined && now - this.slowSince >= this.config.warnAfterMs;
		let escalate: EscalationReason | undefined;
		if (this.decided === undefined) {
			if (this.fewSince !== undefined && now - this.fewSince >= this.config.escalateAfterMs) escalate = "few_peers";
			else if (this.slowSince !== undefined && now - this.slowSince >= this.config.escalateAfterMs) escalate = "slow";
			this.decided = escalate;
			return { belowBitrate: this.below, escalate, withdraw: false };
		}
		const ownDelivering = input.ownDelivering ?? input.delivering;
		const ownRate = input.ownRate ?? input.rate;
		const healthy =
			ownDelivering >= this.config.minDelivering && (input.bitrate <= 0 || (Number.isFinite(ownRate) && ownRate >= input.bitrate));
		if (!healthy) {
			this.healthySince = undefined;
			return { belowBitrate: this.below, escalate, withdraw: false };
		}
		this.healthySince ??= now;
		if (now - this.healthySince < this.config.withdrawAfterMs) return { belowBitrate: this.below, escalate, withdraw: false };
		this.lastReason = this.decided;
		this.decided = undefined;
		this.healthySince = undefined;
		this.fewSince = undefined;
		this.slowSince = undefined;
		this.withdrawals++;
		return { belowBitrate: this.below, escalate, withdraw: true };
	}
}
