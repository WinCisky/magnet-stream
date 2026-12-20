import { afterEach, describe, expect, it, vi } from "vitest";
import { createCastAdapter, DEVICES_LOSS_MS, SDK_ATTEMPTS, SDK_RETRY_MS, type AdapterEvent } from "./adapter";
import { createCastController } from "./controller";
import { fakePage, FakeTv, FRAMEWORK_CONSTANTS, memorySource, testBytes } from "./test-fakes";
import { castView } from "./view";

const APP = "ABCD1234";
const NO_DEVICES = FRAMEWORK_CONSTANTS.CastState.NO_DEVICES_AVAILABLE;
const run = (ms: number) => vi.advanceTimersByTimeAsync(ms);

afterEach(() => vi.useRealTimers());

async function flap(page: ReturnType<typeof fakePage>): Promise<void> {
	for (const value of [true, false, true, false, true]) {
		page.availability.set(value);
		await run(300);
	}
}

function setup(options: { castState?: string; failScripts?: number; freshAvailability?: boolean } = {}) {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
	const tv = new FakeTv({ castState: options.castState ?? NO_DEVICES });
	const page = fakePage({ tv, available: false, failScripts: options.failScripts, freshAvailability: options.freshAvailability });
	return { tv, page };
}

function controllerOn(page: ReturnType<typeof fakePage>, tv: FakeTv) {
	const controller = createCastController({
		host: { pauseLocal: () => {}, resumeLocal: () => {} },
		createAdapter: () => createCastAdapter({ appId: APP, env: page.env, createPeerConnection: tv.net.create }),
	});
	const button = () => castView(controller.state).button;
	return { controller, button };
}

const file = (format: "mp4" | null) => ({ key: "file-1", format, source: memorySource(testBytes(1_000)) });

describe("a device that comes after the page (Chrome's discovery flapping)", () => {
	it("the file first, the devices later: the button comes with the first true and stays through the flaps (SDK stuck on NO_DEVICES_AVAILABLE)", async () => {
		const { tv, page } = setup();
		const { controller, button } = controllerOn(page, tv);
		controller.setFile(file(null));
		controller.setFile(file("mp4"));
		await run(50);
		expect(page.urls).toEqual([`cast:${APP}`]);
		expect(page.scripts).toEqual([]);
		expect(button()).toBe("hidden");
		await flap(page);
		expect(page.scripts).toHaveLength(1);
		expect(tv.context.castState).toBe(NO_DEVICES);
		expect(controller.state.name).toBe("available");
		expect(button()).toBe("idle");
		tv.context.setCastState(FRAMEWORK_CONSTANTS.CastState.NOT_CONNECTED);
		await run(10);
		expect(button()).toBe("idle");
		controller.dispose();
	});

	it("the devices first, the file later: the button comes once the file is set", async () => {
		const { tv, page } = setup();
		const { controller, button } = controllerOn(page, tv);
		controller.setFile(file(null));
		page.availability.set(true);
		page.availability.set(false);
		page.availability.set(true);
		await run(500);
		expect(page.urls).toEqual([]);
		controller.setFile(file("mp4"));
		await run(50);
		expect(page.scripts).toHaveLength(1);
		expect(button()).toBe("idle");
		controller.dispose();
	});

	it("the file later, while Chrome says false: the button comes with the next true", async () => {
		const { tv, page } = setup();
		const { controller, button } = controllerOn(page, tv);
		controller.setFile(file(null));
		await run(100);
		controller.setFile(file("mp4"));
		await run(100);
		expect(button()).toBe("hidden");
		await flap(page);
		expect(button()).toBe("idle");
		controller.dispose();
	});

	it("a flap to false is not reported; a loss that lasts is, after DEVICES_LOSS_MS; a device back is reported at once", async () => {
		const { tv, page } = setup();
		const adapter = createCastAdapter({ appId: APP, env: page.env, castable: true, createPeerConnection: tv.net.create });
		const seen: AdapterEvent[] = [];
		adapter.subscribe((e) => seen.push(e));
		await run(50);
		expect(seen).toEqual([]);
		await flap(page);
		expect(seen).toEqual([{ type: "devices", available: true }]);
		page.availability.set(false);
		await run(DEVICES_LOSS_MS - 100);
		page.availability.set(true);
		await run(DEVICES_LOSS_MS * 2);
		expect(seen).toEqual([{ type: "devices", available: true }]);
		page.availability.set(false);
		await run(DEVICES_LOSS_MS - 10);
		expect(adapter.available).toBe(true);
		await run(20);
		expect(seen.at(-1)).toEqual({ type: "devices", available: false });
		expect(adapter.available).toBe(false);
		page.availability.set(true);
		await run(0);
		expect(seen.at(-1)).toEqual({ type: "devices", available: true });
		tv.context.setCastState(FRAMEWORK_CONSTANTS.CastState.NOT_CONNECTED);
		page.availability.set(false);
		await run(DEVICES_LOSS_MS * 2);
		expect(adapter.available).toBe(true);
		adapter.dispose();
	});

	it("a flap while connecting doesn't touch the cast", async () => {
		const { tv, page } = setup({ castState: FRAMEWORK_CONSTANTS.CastState.NOT_CONNECTED });
		const { controller } = controllerOn(page, tv);
		controller.setFile(file("mp4"));
		await flap(page);
		controller.send({ type: "cast", at: 0, playing: true, rate: 1 });
		page.availability.set(false);
		tv.context.setCastState(NO_DEVICES);
		await run(800);
		expect(controller.state.name).toBe("playing");
		controller.dispose();
	});

	it("an SDK load that fails is tried again while a device is around (bounded)", async () => {
		const { tv, page } = setup({ failScripts: 1 });
		const { controller, button } = controllerOn(page, tv);
		controller.setFile(file("mp4"));
		page.availability.set(true);
		await run(50);
		expect(page.scripts).toHaveLength(1);
		expect(button()).toBe("hidden");
		await run(SDK_RETRY_MS + 50);
		expect(page.scripts).toHaveLength(2);
		expect(button()).toBe("idle");
		controller.dispose();
		const broken = setup({ failScripts: 99 });
		const adapter = createCastAdapter({ appId: APP, env: broken.page.env, castable: true });
		await flap(broken.page);
		await run(SDK_RETRY_MS * (SDK_ATTEMPTS + 2));
		expect(broken.page.scripts).toHaveLength(SDK_ATTEMPTS);
		expect(adapter.available).toBe(false);
		adapter.dispose();
	});

	it("the watch holds its availability object and asks again when the page shows (Chrome reports nothing while hidden)", async () => {
		const { tv, page } = setup({ freshAvailability: true });
		const adapter = createCastAdapter({ appId: APP, env: page.env, castable: true, createPeerConnection: tv.net.create });
		await run(50);
		expect(page.urls).toHaveLength(1);
		page.setVisible(false);
		page.setVisible(true);
		await run(10);
		expect(page.urls).toHaveLength(2);
		await flap(page);
		expect(adapter.available).toBe(true);
		adapter.dispose();
		page.setVisible(false);
		page.setVisible(true);
		expect(page.urls).toHaveLength(2);
	});
});
