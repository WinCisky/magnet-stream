import { afterEach, describe, expect, it, vi } from "vitest";
import { createCastAdapter, DEVICES_LOSS_MS, type AdapterEvent } from "./adapter";
import { castPlatform, loadSenderSdk, normalizeAppId, SENDER_SDK_URL } from "./sdk";
import { fakePage, FakeTv, FRAMEWORK_CONSTANTS } from "./test-fakes";

const APP = "ABCD1234";
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => vi.useRealTimers());

describe("the App ID (PUBLIC_CAST_APP_ID)", () => {
	it("takes 8 hex digits, any case; anything else turns Cast off without throwing", () => {
		expect(normalizeAppId("abcd1234")).toBe(APP);
		expect(normalizeAppId(" ABCD1234 ")).toBe(APP);
		for (const bad of [undefined, null, "", "ABCD123", "ABCD12345", "GHIJ1234", 12345678, "ABCD1234; x"]) expect(normalizeAppId(bad)).toBeNull();
	});
});

describe("castPlatform", () => {
	it("is Chromium with the Presentation API in a secure context, not iOS", () => {
		expect(castPlatform(fakePage().env)).toBe(true);
		expect(castPlatform(fakePage({ chrome: false }).env)).toBe(false); // Firefox, Safari
		expect(castPlatform(fakePage({ presentation: false }).env)).toBe(false);
		expect(castPlatform(fakePage({ secure: false }).env)).toBe(false);
		expect(castPlatform(fakePage({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/140.0 Mobile/15E148 Safari/604.1" }).env)).toBe(false);
		const ipad = fakePage({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15" });
		ipad.env.navigator.platform = "MacIntel";
		ipad.env.navigator.maxTouchPoints = 5;
		expect(castPlatform(ipad.env)).toBe(false);
	});
});

describe("no Cast script unless casting is possible", () => {
	const events = (adapter: ReturnType<typeof createCastAdapter>) => {
		const seen: AdapterEvent[] = [];
		adapter.subscribe((e) => seen.push(e));
		return seen;
	};

	it("unsupported browsers: nothing loaded, nothing asked", async () => {
		for (const options of [{ chrome: false }, { presentation: false }, { secure: false }, { userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/140.0" }]) {
			const page = fakePage({ ...options, tv: new FakeTv() });
			const adapter = createCastAdapter({ appId: APP, env: page.env, castable: true });
			await tick();
			expect(page.scripts).toEqual([]);
			expect(page.urls).toEqual([]);
			expect(adapter.available).toBe(false);
			adapter.dispose();
		}
	});

	it("no or a malformed App ID: nothing loaded, nothing asked", async () => {
		for (const appId of [null, "", "not-an-id"]) {
			const page = fakePage({ tv: new FakeTv() });
			createCastAdapter({ appId, env: page.env, castable: true }).dispose();
			await tick();
			expect(page.scripts).toEqual([]);
			expect(page.urls).toEqual([]);
		}
	});

	it("a file that can't be cast: no device watching, no script, until the host says it can", async () => {
		const page = fakePage({ tv: new FakeTv() });
		const adapter = createCastAdapter({ appId: APP, env: page.env });
		await tick();
		expect(page.urls).toEqual([]);
		expect(page.scripts).toEqual([]);
		adapter.setCastable(false);
		await tick();
		expect(page.urls).toEqual([]);
		adapter.setCastable(true);
		await tick();
		expect(page.urls).toEqual([`cast:${APP}`]);
		expect(page.scripts).toHaveLength(1);
		adapter.dispose();
	});

	it("castable then not before a device shows up: the watching stops, nothing is loaded", async () => {
		const page = fakePage({ tv: new FakeTv(), available: false });
		const adapter = createCastAdapter({ appId: APP, env: page.env, castable: true });
		await tick();
		expect(page.urls).toHaveLength(1);
		expect(page.availability.count("change")).toBe(1);
		adapter.setCastable(false);
		expect(page.availability.count("change")).toBe(0);
		page.availability.set(true);
		await tick();
		expect(page.scripts).toEqual([]);
		adapter.dispose();
	});

	it("no device around: the browser is asked (Presentation API), the SDK is not loaded", async () => {
		const page = fakePage({ tv: new FakeTv(), available: false });
		const adapter = createCastAdapter({ appId: APP, env: page.env, castable: true });
		const seen = events(adapter);
		await tick();
		expect(page.urls).toEqual([`cast:${APP}`]);
		expect(page.scripts).toEqual([]);
		expect(seen).toEqual([]);
		// A device appears: now the SDK, once, from gstatic.
		page.availability.set(true);
		await tick();
		expect(page.scripts.map((s) => s.src)).toEqual([SENDER_SDK_URL]);
		expect(page.scripts[0].async).toBe(true);
		expect(seen).toEqual([{ type: "devices", available: true }]);
		expect(adapter.available).toBe(true);
		page.availability.set(false);
		page.availability.set(true);
		await tick();
		expect(page.scripts).toHaveLength(1);
		adapter.dispose();
	});

	it("a device: the SDK is loaded once and set up with the App ID, PAGE_SCOPED", async () => {
		const tv = new FakeTv();
		const page = fakePage({ tv });
		const adapter = createCastAdapter({ appId: APP, env: page.env, castable: true });
		const seen = events(adapter);
		await tick();
		expect(page.scripts).toHaveLength(1);
		expect(tv.context.options).toEqual({ receiverApplicationId: APP, autoJoinPolicy: "page_scoped", resumeSavedSession: false });
		expect(seen).toEqual([{ type: "devices", available: true }]);
		// Gone only once neither the SDK nor the browser's own watch sees a device (after DEVICES_LOSS_MS).
		tv.context.setCastState(FRAMEWORK_CONSTANTS.CastState.NO_DEVICES_AVAILABLE);
		expect(seen.at(-1)).toEqual({ type: "devices", available: true });
		page.availability.set(false);
		await tick(DEVICES_LOSS_MS + 100);
		expect(seen.at(-1)).toEqual({ type: "devices", available: false });
		// A second adapter on the same page reuses the SDK.
		const again = createCastAdapter({ appId: APP, env: page.env, castable: true });
		await tick();
		expect(page.scripts).toHaveLength(1);
		again.dispose();
		adapter.dispose();
	});

	it("the browser can't monitor (NotSupportedError): the SDK decides", async () => {
		const page = fakePage({ tv: new FakeTv(), availabilityError: "NotSupportedError" });
		const adapter = createCastAdapter({ appId: APP, env: page.env, castable: true });
		await tick();
		expect(page.scripts).toHaveLength(1);
		adapter.dispose();
		const refused = fakePage({ tv: new FakeTv(), availabilityError: "NotAllowedError" });
		createCastAdapter({ appId: APP, env: refused.env, castable: true }).dispose();
		await tick();
		expect(refused.scripts).toEqual([]);
	});

	it("the script fails or never calls back: Cast stays unavailable, connect fails with an event", async () => {
		const page = fakePage(); // no TV: the script errors
		const adapter = createCastAdapter({ appId: APP, env: page.env, castable: true });
		const seen = events(adapter);
		await tick();
		expect(page.scripts).toHaveLength(1);
		expect(adapter.available).toBe(false);
		adapter.connect({ cast: 1 });
		await tick(1);
		expect(seen).toEqual([{ type: "sessionFailed", reason: "error", cast: 1 }]);
		adapter.dispose();

		vi.useFakeTimers();
		const silent = fakePage();
		silent.env.document.head.append = () => {};
		const loaded = loadSenderSdk(silent.env, 1000);
		await vi.advanceTimersByTimeAsync(1001);
		expect(await loaded).toBeNull();
	});
});
