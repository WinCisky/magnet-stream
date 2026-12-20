export const LIMITER_UNITS = 6_000;
export const LIMITER_PERIOD_MS = 60_000;

export interface RateLimiterBinding {
	limit(options: { key: string; delta?: number }): Promise<{ success: boolean }>;
}

export function deltaFor(perMinute: number): number {
	return Math.max(1, Math.round(LIMITER_UNITS / perMinute));
}

export class WindowCounter {
	private readonly windows = new Map<string, { start: number; count: number }>();
	private readonly maxKeys: number;

	constructor(maxKeys = 10_000) {
		this.maxKeys = maxKeys;
	}

	hit(key: string, limit: number, now: number): boolean {
		let w = this.windows.get(key);
		if (!w || now - w.start >= LIMITER_PERIOD_MS) {
			if (!w && this.windows.size >= this.maxKeys) this.prune(now);
			w = { start: now, count: 0 };
			this.windows.set(key, w);
		}
		if (w.count >= limit) return false;
		w.count++;
		return true;
	}

	private prune(now: number): void {
		for (const [k, w] of this.windows) if (now - w.start >= LIMITER_PERIOD_MS) this.windows.delete(k);
		if (this.windows.size >= this.maxKeys) {
			let drop = Math.ceil(this.windows.size / 2);
			for (const k of this.windows.keys()) {
				if (drop-- <= 0) break;
				this.windows.delete(k);
			}
		}
	}
}

const fallback = new WindowCounter();

export function clientKey(request: Request): string {
	const ip = request.headers.get("cf-connecting-ip");
	return `upgrade:${ip && ip.length <= 64 ? ip : "unknown"}`;
}

export async function allowUpgrade(
	binding: RateLimiterBinding | undefined,
	key: string,
	perMinute: number,
	now = Date.now(),
	counter: WindowCounter = fallback,
): Promise<boolean> {
	if (!binding) return counter.hit(key, perMinute, now);
	try {
		return (await binding.limit({ key, delta: deltaFor(perMinute) })).success;
	} catch {
		return counter.hit(key, perMinute, now);
	}
}
