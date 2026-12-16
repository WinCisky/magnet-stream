// The Cast Web Sender SDK, loaded only when casting is possible:
//
// 1. Platform: a Chromium browser with the Presentation API in a secure
//    context, not iOS (the Web Sender exists only in Chrome desktop and
//    Chrome Android, docs/decisions/cast.md), and a valid App ID
//    (PUBLIC_CAST_APP_ID). Anywhere else nothing is loaded, ever.
// 2. A device: the browser's own Presentation API is asked whether a
//    receiver for our App ID is around (`PresentationRequest("cast:<id>")
//    .getAvailability()`, no third-party script). Only once it says yes
//    (or that it can't tell: NotSupportedError, as on some Android
//    phones) is the SDK script inserted, once per page (again only if it
//    failed to load).
//
// The watch is kept for as long as the adapter wants it (also after the
// SDK loads, adapter.ts): the request and its availability object are held
// here, so the browser goes on reporting changes. Chrome reports none while
// the page is hidden and doesn't catch up when it shows again, so a page
// that becomes visible asks again.
//
// The script is Google's (`www.gstatic.com`, CORP cross-origin: it loads
// under the site's COEP, verified in the spike). Its globals are read
// through the minimal types below, and every value it hands back is
// checked before use.

/** The loader; `loadCastFramework=1` adds `cast.framework`. */
export const SENDER_SDK_URL = "https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1";
/** `__onGCastApiAvailable` not called within this long: no Cast. */
export const SDK_LOAD_TIMEOUT_MS = 15_000;

const APP_ID = /^[0-9A-F]{8}$/;

/** The App ID from PUBLIC_CAST_APP_ID: 8 hex digits (any case), else null (Cast off; never throws). */
export function normalizeAppId(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const id = raw.trim().toUpperCase();
	return APP_ID.test(id) ? id : null;
}

// ---------------------------------------------------------------- the SDK's shape (the part we use)

export interface CastSessionLike {
	getSessionState(): string;
	getCastDevice(): { friendlyName?: unknown } | null | undefined;
	addMessageListener(namespace: string, listener: (namespace: string, message: unknown) => void): void;
	removeMessageListener(namespace: string, listener: (namespace: string, message: unknown) => void): void;
	sendMessage(namespace: string, message: string): Promise<unknown>;
	endSession(stopCasting: boolean): void;
}

export interface CastStateEvent {
	castState: string;
}

export interface SessionStateEvent {
	sessionState: string;
	session?: CastSessionLike;
	errorCode?: unknown;
}

export interface CastContextLike {
	setOptions(options: { receiverApplicationId: string; autoJoinPolicy: string; resumeSavedSession?: boolean }): void;
	getCastState(): string;
	getCurrentSession(): CastSessionLike | null;
	requestSession(): Promise<unknown>;
	addEventListener(type: string, listener: (event: CastStateEvent & SessionStateEvent) => void): void;
	removeEventListener(type: string, listener: (event: CastStateEvent & SessionStateEvent) => void): void;
}

export interface CastFrameworkLike {
	CastContext: { getInstance(): CastContextLike };
	CastContextEventType: { CAST_STATE_CHANGED: string; SESSION_STATE_CHANGED: string };
	CastState: { NO_DEVICES_AVAILABLE: string; NOT_CONNECTED: string; CONNECTING: string; CONNECTED: string };
	SessionState: { SESSION_STARTED: string; SESSION_RESUMED: string; SESSION_ENDED: string; SESSION_START_FAILED: string };
}

/** What chrome.cast gives (AutoJoinPolicy). */
export interface ChromeCastLike {
	AutoJoinPolicy: { PAGE_SCOPED: string };
}

// ---------------------------------------------------------------- the page's environment (fakes in tests)

export interface PresentationAvailabilityLike {
	readonly value: boolean;
	addEventListener(type: "change", listener: () => void): void;
	removeEventListener(type: "change", listener: () => void): void;
}

/** The page's visibility (optional: a page without it is always visible). */
export interface VisibilityLike {
	readonly visibilityState?: string;
	addEventListener?(type: "visibilitychange", listener: () => void): void;
	removeEventListener?(type: "visibilitychange", listener: () => void): void;
}

export interface CastEnvironment {
	window: {
		isSecureContext?: boolean;
		chrome?: unknown;
		cast?: unknown;
		__onGCastApiAvailable?: (isAvailable: boolean, reason?: unknown) => void;
		PresentationRequest?: new (url: string) => { getAvailability(): Promise<PresentationAvailabilityLike> };
	};
	navigator: { userAgent: string; platform?: string; maxTouchPoints?: number; presentation?: unknown };
	document: VisibilityLike & {
		createElement(tag: "script"): { src: string; async: boolean; onerror: ((event: unknown) => void) | null };
		head: { append(node: unknown): void };
	};
}

/** The real page, or null outside a browser. */
export function browserEnvironment(): CastEnvironment | null {
	if (typeof window === "undefined" || typeof document === "undefined" || typeof navigator === "undefined") return null;
	return { window: window as unknown as CastEnvironment["window"], navigator, document: document as unknown as CastEnvironment["document"] };
}

/** iPhone, iPad (also iPadOS's desktop user agent), iPod: no Web Sender there. */
function isIos(nav: CastEnvironment["navigator"]): boolean {
	if (/iPad|iPhone|iPod|CriOS|FxiOS|EdgiOS/.test(nav.userAgent)) return true;
	return nav.platform === "MacIntel" && (nav.maxTouchPoints ?? 0) > 1;
}

/** Whether a Cast session can be started from this browser at all (step 1). */
export function castPlatform(env: CastEnvironment): boolean {
	const w = env.window;
	if (w.isSecureContext !== true) return false;
	if (typeof w.chrome !== "object" || w.chrome === null) return false;
	if (!("presentation" in env.navigator) || typeof w.PresentationRequest !== "function") return false;
	return !isIos(env.navigator);
}

export type DeviceAvailability = "available" | "unavailable" | "unknown";

/**
 * Step 2: whether a receiver for `appId` is reachable, from the browser's
 * Presentation API (no script). `onChange` gets every change; "unknown"
 * when the browser can't monitor (load the SDK and let it tell).
 */
export function watchDevices(env: CastEnvironment, appId: string, onChange: (availability: DeviceAvailability) => void): { stop(): void } {
	let stopped = false;
	let asked = 0;
	// Held for as long as the watch runs: an availability object (and its request) that is
	// collected stops reporting changes.
	const held: { request: unknown; availability: PresentationAvailabilityLike | null } = { request: null, availability: null };
	const changed = () => {
		if (!stopped && held.availability) onChange(held.availability.value === true ? "available" : "unavailable");
	};
	const ask = () => {
		const mine = ++asked;
		try {
			const Request = env.window.PresentationRequest!;
			const request = new Request(`cast:${appId}`);
			request.getAvailability().then(
				(a) => {
					if (stopped || mine !== asked) return;
					if (held.availability !== a) {
						held.availability?.removeEventListener("change", changed);
						a.addEventListener("change", changed);
					}
					held.request = request;
					held.availability = a;
					changed();
				},
				(e: unknown) => {
					// NotSupportedError: the browser can't monitor in the background (some Android
					// devices), yet may still cast. Anything else: no Cast here.
					if (!stopped && mine === asked) onChange(e instanceof Error && e.name === "NotSupportedError" ? "unknown" : "unavailable");
				},
			);
		} catch {
			queueMicrotask(() => {
				if (!stopped && mine === asked) onChange("unavailable");
			});
		}
	};
	const doc = env.document;
	const visible = () => {
		// While hidden Chrome reported nothing: ask what it knows now.
		if (!stopped && doc.visibilityState === "visible" && held.availability) ask();
	};
	ask();
	doc.addEventListener?.("visibilitychange", visible);
	return {
		stop() {
			stopped = true;
			doc.removeEventListener?.("visibilitychange", visible);
			held.availability?.removeEventListener("change", changed);
			held.availability = null;
			held.request = null;
		},
	};
}

const loads = new WeakMap<object, Promise<{ framework: CastFrameworkLike; chromeCast: ChromeCastLike } | null>>();

/**
 * The framework once the SDK has loaded (null: it did not, or says Cast is
 * unavailable). Inserts the script once per page; after a failure the next
 * call tries again (a load that came late is taken as it is).
 */
export function loadSenderSdk(env: CastEnvironment, timeoutMs = SDK_LOAD_TIMEOUT_MS): Promise<{ framework: CastFrameworkLike; chromeCast: ChromeCastLike } | null> {
	const cached = loads.get(env.window);
	if (cached) return cached;
	const late = (env.window.chrome as { cast?: { isAvailable?: unknown } } | undefined)?.cast?.isAvailable === true ? frameworkOf(env.window) : null;
	if (late) {
		const ready = Promise.resolve(late);
		loads.set(env.window, ready);
		return ready;
	}
	const promise = new Promise<{ framework: CastFrameworkLike; chromeCast: ChromeCastLike } | null>((resolve) => {
		let settled = false;
		const done = (ok: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			const loaded = ok ? frameworkOf(env.window) : null;
			// A failure is not kept: the next call tries again.
			if (!loaded && loads.get(env.window) === promise) loads.delete(env.window);
			resolve(loaded);
		};
		const timer = setTimeout(() => done(false), timeoutMs);
		env.window.__onGCastApiAvailable = (isAvailable) => done(isAvailable === true);
		const script = env.document.createElement("script");
		script.async = true;
		script.onerror = () => done(false);
		script.src = SENDER_SDK_URL;
		env.document.head.append(script);
	});
	loads.set(env.window, promise);
	return promise;
}

/** `cast.framework` and `chrome.cast` as the SDK left them, if they have the shape we use. */
function frameworkOf(w: CastEnvironment["window"]): { framework: CastFrameworkLike; chromeCast: ChromeCastLike } | null {
	const framework = (w.cast as { framework?: CastFrameworkLike } | undefined)?.framework;
	const chromeCast = (w.chrome as { cast?: ChromeCastLike } | undefined)?.cast;
	if (!framework || typeof framework.CastContext?.getInstance !== "function") return null;
	if (!framework.CastContextEventType || !framework.CastState || !framework.SessionState) return null;
	if (typeof chromeCast?.AutoJoinPolicy?.PAGE_SCOPED !== "string") return null;
	return { framework, chromeCast };
}
