import { formatAddress, type PeerAddress } from "@magnet-stream/tunnel-protocol";
import { ExtensionError, type PexAddress } from "./extension.ts";

export const HolepunchType = { RENDEZVOUS: 0, CONNECT: 1, ERROR: 2 } as const;

export const HolepunchError = {
	NO_SUCH_PEER: 1,
	NOT_CONNECTED: 2,
	NO_SUPPORT: 3,
	NO_SELF: 4,
} as const;

export type HolepunchMessage =
	| { type: "rendezvous"; address: PeerAddress }
	| { type: "connect"; address: PeerAddress }
	| { type: "error"; address: PeerAddress; error: number };

export const PEX_HOLEPUNCH = 0x08;

export function holepunchErrorName(code: number): string {
	const found = Object.entries(HolepunchError).find(([, v]) => v === code);
	return found ? found[0].toLowerCase() : "error";
}

export function encodeHolepunch(message: HolepunchMessage): Uint8Array {
	const { address } = message;
	const ipLength = address.family === 4 ? 4 : 16;
	if (address.ip.length !== ipLength || !Number.isInteger(address.port) || address.port < 1 || address.port > 65535) {
		throw new RangeError("bad holepunch address");
	}
	const out = new Uint8Array(2 + ipLength + 2 + 4);
	const view = new DataView(out.buffer);
	out[0] = HolepunchType[message.type.toUpperCase() as "RENDEZVOUS" | "CONNECT" | "ERROR"];
	out[1] = address.family === 4 ? 0 : 1;
	out.set(address.ip, 2);
	view.setUint16(2 + ipLength, address.port);
	view.setUint32(4 + ipLength, message.type === "error" ? message.error >>> 0 : 0);
	return out;
}

export function decodeHolepunch(payload: Uint8Array): HolepunchMessage {
	if (payload.length < 2) throw new ExtensionError("ut_holepunch message too short");
	const type = payload[0];
	const family = payload[1] === 0 ? 4 : payload[1] === 1 ? 6 : 0;
	if (family === 0) throw new ExtensionError("bad ut_holepunch addr_type");
	const ipLength = family === 4 ? 4 : 16;
	const withCode = payload.length === 2 + ipLength + 2 + 4;
	const withoutCode = payload.length === 2 + ipLength + 2 && type !== HolepunchType.ERROR;
	if (!withCode && !withoutCode) throw new ExtensionError("bad ut_holepunch length");
	const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
	const address: PeerAddress = { family, ip: payload.slice(2, 2 + ipLength), port: view.getUint16(2 + ipLength) };
	if (address.port === 0) throw new ExtensionError("ut_holepunch port 0");
	const error = withCode ? view.getUint32(4 + ipLength) : 0;
	if (type === HolepunchType.RENDEZVOUS) return { type: "rendezvous", address };
	if (type === HolepunchType.CONNECT) return { type: "connect", address };
	if (type === HolepunchType.ERROR) return { type: "error", address, error };
	throw new ExtensionError("unknown ut_holepunch msg_type");
}

export interface HolepunchConfig {
	maxInFlight: number;
	answerTimeoutMs: number;
	maxAttempts: number;
	intervalMs: number;
	maxPerSession: number;
	maxKnownPerRelay: number;
}

export const HOLEPUNCH_DEFAULTS: Readonly<HolepunchConfig> = {
	maxInFlight: 2,
	answerTimeoutMs: 10_000,
	maxAttempts: 2,
	intervalMs: 1_000,
	maxPerSession: 64,
	maxKnownPerRelay: 200,
};

function sane(value: number | undefined, fallback: number, min: number, max: number): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.round(value)));
}

export function holepunchConfig(over: Partial<HolepunchConfig> = {}): HolepunchConfig {
	const d = HOLEPUNCH_DEFAULTS;
	return {
		maxInFlight: sane(over.maxInFlight, d.maxInFlight, 1, 6),
		answerTimeoutMs: sane(over.answerTimeoutMs, d.answerTimeoutMs, 100, 120_000),
		maxAttempts: sane(over.maxAttempts, d.maxAttempts, 1, 8),
		intervalMs: sane(over.intervalMs, d.intervalMs, 0, 600_000),
		maxPerSession: sane(over.maxPerSession, d.maxPerSession, 0, 10_000),
		maxKnownPerRelay: sane(over.maxKnownPerRelay, d.maxKnownPerRelay, 1, 2_000),
	};
}

export interface Punch {
	target: string;
	relay: string;
	phase: "rendezvous" | "dialling";
	startedAt: number;
}

export interface HolepunchStats {
	attempted: number;
	connected: number;
	failed: Record<string, number>;
	unsolicited: number;
}

const FINAL = new Set(["no_support", "no_self"]);
const UNKNOWN_TO_RELAY = new Set(["no_such_peer", "not_connected"]);

export class HolePuncher {
	readonly config: HolepunchConfig;
	readonly stats: HolepunchStats = { attempted: 0, connected: 0, failed: {}, unsolicited: 0 };
	private readonly known = new Map<string, Set<string>>();
	private readonly punches = new Map<string, Punch>();
	private readonly tried = new Map<string, Set<string>>();
	private readonly never = new Set<string>();
	private lastAt = -Infinity;

	constructor(config: Partial<HolepunchConfig> = {}) {
		this.config = holepunchConfig(config);
	}

	get inFlight(): number {
		return this.punches.size;
	}

	pending(target: string): Punch | undefined {
		return this.punches.get(target);
	}

	learn(relay: string, added: readonly PexAddress[], dropped: readonly PexAddress[] = []): void {
		let set = this.known.get(relay);
		for (const a of dropped) set?.delete(formatAddress(a));
		for (const a of added) {
			if ((a.flags & PEX_HOLEPUNCH) === 0) continue;
			const key = formatAddress(a);
			set ??= new Set();
			set.delete(key);
			set.add(key);
			if (set.size > this.config.maxKnownPerRelay) set.delete(set.values().next().value!);
		}
		if (set && set.size > 0) this.known.set(relay, set);
	}

	forgetRelay(relay: string): Punch[] {
		this.known.delete(relay);
		const lost: Punch[] = [];
		for (const p of this.punches.values()) if (p.relay === relay && p.phase === "rendezvous") lost.push(p);
		for (const p of lost) this.fail(p.target, "relay_closed");
		return lost;
	}

	next(now: number, isRelay: (relay: string) => boolean, isTarget: (target: string) => boolean): Punch | undefined {
		if (this.punches.size >= this.config.maxInFlight || this.stats.attempted >= this.config.maxPerSession) return undefined;
		if (now - this.lastAt < this.config.intervalMs) return undefined;
		let best: { relay: string; target: string; tries: number } | undefined;
		for (const [relay, targets] of this.known) {
			if (!isRelay(relay)) continue;
			for (const target of targets) {
				if (this.punches.has(target) || this.never.has(target)) continue;
				const asked = this.tried.get(target);
				const tries = asked?.size ?? 0;
				if (tries >= this.config.maxAttempts || asked?.has(relay)) continue;
				if (best && best.tries <= tries) continue;
				if (!isTarget(target)) continue;
				best = { relay, target, tries };
				if (tries === 0) break;
			}
			if (best?.tries === 0) break;
		}
		if (!best) return undefined;
		const punch: Punch = { target: best.target, relay: best.relay, phase: "rendezvous", startedAt: now };
		this.punches.set(best.target, punch);
		let asked = this.tried.get(best.target);
		if (!asked) this.tried.set(best.target, (asked = new Set()));
		asked.add(best.relay);
		this.stats.attempted++;
		this.lastAt = now;
		return punch;
	}

	onConnect(relay: string, target: string, now: number): boolean {
		const p = this.punches.get(target);
		if (!p || p.relay !== relay || p.phase !== "rendezvous") {
			this.stats.unsolicited++;
			return false;
		}
		p.phase = "dialling";
		p.startedAt = now;
		return true;
	}

	onError(relay: string, target: string, code: number): string | undefined {
		const p = this.punches.get(target);
		if (!p || p.relay !== relay || p.phase !== "rendezvous") return undefined;
		const name = holepunchErrorName(code);
		if (UNKNOWN_TO_RELAY.has(name)) this.known.get(relay)?.delete(target);
		if (FINAL.has(name)) this.never.add(target);
		this.fail(target, name);
		return name;
	}

	expired(now: number): Punch[] {
		const out: Punch[] = [];
		for (const p of this.punches.values()) if (p.phase === "rendezvous" && now - p.startedAt >= this.config.answerTimeoutMs) out.push(p);
		for (const p of out) this.fail(p.target, "timeout");
		return out;
	}

	succeeded(target: string): void {
		if (this.punches.delete(target)) this.stats.connected++;
	}

	fail(target: string, reason: string): void {
		if (!this.punches.delete(target)) return;
		this.stats.failed[reason] = (this.stats.failed[reason] ?? 0) + 1;
	}
}
