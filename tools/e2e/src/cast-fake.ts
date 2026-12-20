import type { Page } from "playwright-core";

export type Call = { type: string } & Record<string, unknown>;
export type FakeView = { calls: Call[]; loads: { size: number; head: number[] }[]; created: number; cast: number };

export function installFakeCast(config: Record<string, number>): void {
	type Listener = (event: unknown) => void;
	type Source = { size(): Promise<number>; read(offset: number, into: Uint8Array): Promise<number> };
	const w = globalThis as unknown as Record<string, unknown>;
	const fake = {
		calls: [] as Record<string, unknown>[],
		loads: [] as { size: number; head: number[] }[],
		created: 0,
		cast: 0,
		listeners: new Set<Listener>(),
		tools: null as null | { deviceLabel(name: unknown): unknown },
		emit(event: unknown) {
			for (const l of [...fake.listeners]) l(event);
		},
		session(type: string, extra: Record<string, unknown> = {}) {
			const event: Record<string, unknown> = { type, cast: fake.cast, ...extra };
			if (typeof extra.device === "string") event.device = fake.tools?.deviceLabel(extra.device) ?? null;
			fake.emit(event);
		},
	};
	w.__mwCastTestConfig = config;
	w.__mwCastTestAdapter = (tools: { deviceLabel(name: unknown): unknown }) => {
		fake.created++;
		fake.tools = tools;
		const record = (type: string, command: unknown) => fake.calls.push({ type, ...(typeof command === "object" && command ? (command as object) : {}) });
		return {
			available: false,
			setCastable: (value: boolean) => fake.calls.push({ type: "setCastable", value }),
			subscribe(listener: Listener) {
				fake.listeners.add(listener);
				return () => fake.listeners.delete(listener);
			},
			connect(c: { cast: number }) {
				fake.cast = c.cast;
				record("connect", c);
			},
			rejoin(c: { cast: number }) {
				fake.cast = c.cast;
				record("rejoin", c);
			},
			load(c: { at: number; play: boolean; rate: number; seq: number; format: string; audio?: unknown; source: Source }) {
				record("load", { at: c.at, play: c.play, rate: c.rate, seq: c.seq, format: c.format, audio: c.audio === undefined ? "absent" : c.audio });
				void c.source.size().then(async (size) => {
					const head = new Uint8Array(4);
					await c.source.read(0, head);
					fake.loads.push({ size, head: [...head] });
				});
			},
			play: (c: unknown) => record("play", c),
			pause: (c: unknown) => record("pause", c),
			seek: (c: unknown) => record("seek", c),
			setRate: (c: unknown) => record("setRate", c),
			setAudio: (c: unknown) => record("setAudio", c),
			disconnect(c: { cast?: number } = {}) {
				record("disconnect", c);
				const cast = c.cast ?? fake.cast;
				queueMicrotask(() => fake.emit({ type: "sessionEnded", cast }));
			},
			dispose() {
				record("dispose", {});
				fake.listeners.clear();
			},
		};
	};
	w.__mwCastFake = fake;
}

export function fakeCast(page: Page) {
	const fake = {
		view: () => page.evaluate(() => (globalThis as unknown as { __mwCastFake: FakeView }).__mwCastFake as FakeView).then((f) => ({ calls: f.calls, loads: f.loads, created: f.created, cast: f.cast })),
		calls: async (type: string) => (await fake.view()).calls.filter((c) => c.type === type),
		emit: (event: Record<string, unknown>) => page.evaluate((e) => (globalThis as unknown as { __mwCastFake: { emit(e: unknown): void } }).__mwCastFake.emit(e), event),
		session: (type: string, extra: Record<string, unknown> = {}) =>
			page.evaluate(([t, x]) => (globalThis as unknown as { __mwCastFake: { session(t: string, x: unknown): void } }).__mwCastFake.session(t as string, x), [type, extra] as const),
	};
	return fake;
}
