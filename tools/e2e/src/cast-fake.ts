// The fake Cast adapter the cast e2e installs in the page (U4-05): a site
// built with PUBLIC_CAST_TEST_HOOK=1 takes its adapter from
// `window.__mwCastTestAdapter` instead of the Cast SDK (apps/web/src/lib/
// cast/test-hook.ts), and the machine's timeouts from
// `window.__mwCastTestConfig`. The test drives the adapter's events and reads
// the commands it got (`window.__mwCastFake`). Nothing reaches a Cast device.

import type { Page } from "playwright-core";

export type Call = { type: string } & Record<string, unknown>;
export type FakeView = { calls: Call[]; loads: { size: number; head: number[] }[]; created: number; cast: number };

/**
 * In the page, before the site's scripts (`context.addInitScript(installFakeCast, config)`):
 * the fake adapter (the machine's adapter events, driven by the test) and the machine's timeouts.
 */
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
		/** An event of the current cast; `device` given as a name becomes the machine's label. */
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
				// The receiver would read the page's bytes: their size and first bytes.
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
				// As the real adapter: one `sessionEnded`, never from inside the call.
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

/** The test's side of the fake, in `page`. */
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
