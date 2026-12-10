// WebRTC peers (M5-03, docs/operations.md › WebRTC peers): the ICE servers
// the page's RTCPeerConnections use. One public build variable,
// PUBLIC_WEBRTC_ICE_SERVERS: unset or empty, the documented default (one
// public STUN server); `none`, no ICE server (host candidates only, the
// hermetic e2e); `off`, no WebRTC at all (no WebSocket tracker contacted);
// otherwise a comma-separated list of `stun:`/`stuns:` URLs. STUN only: a
// TURN server needs credentials, and those never go into a public bundle.
// Resolved at build time by astro.config.mjs (an invalid value fails the
// build) and at run time by the page, with the same function.
//
// Imported by astro.config.mjs straight from Node: no imports, erasable
// syntax only.

/** Without PUBLIC_WEBRTC_ICE_SERVERS: one public STUN server (as WebTorrent clients use). */
export const DEFAULT_ICE_SERVERS: readonly string[] = ["stun:stun.l.google.com:19302"];
/** ICE servers accepted, at most. */
export const MAX_ICE_SERVERS = 4;

/** null: WebRTC off. Otherwise the STUN URLs (possibly none). */
export type IceServers = readonly string[] | null;

const STUN = /^stuns?:[a-z0-9.-]{1,253}(?::\d{1,5})?$/i;

/** The ICE servers PUBLIC_WEBRTC_ICE_SERVERS names. Throws with a clear message on anything else. */
export function resolveIceServers(raw: string | undefined): IceServers {
	const value = (raw ?? "").trim();
	if (value === "") return DEFAULT_ICE_SERVERS;
	if (value === "off") return null;
	if (value === "none") return [];
	const urls = value
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s !== "");
	if (urls.length > MAX_ICE_SERVERS) throw new Error(`PUBLIC_WEBRTC_ICE_SERVERS names ${urls.length} servers, at most ${MAX_ICE_SERVERS}`);
	for (const url of urls) {
		if (!STUN.test(url)) {
			throw new Error(`PUBLIC_WEBRTC_ICE_SERVERS takes stun:/stuns: host[:port] URLs only (no TURN, no credentials), "none" or "off"; got ${JSON.stringify(url.slice(0, 64))}`);
		}
		const port = /:(\d+)$/.exec(url.replace(/^stuns?:/i, ""))?.[1];
		if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) throw new Error(`PUBLIC_WEBRTC_ICE_SERVERS: bad port in ${JSON.stringify(url.slice(0, 64))}`);
	}
	return urls;
}

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/i;

/**
 * Whether the page may contact `ws:` (and `wss:`) trackers on a loopback
 * host: only from an http page that is itself on loopback (local tests and
 * `astro dev`). An https page contacts `wss:` trackers only.
 */
export function allowLocalTrackers(origin: string): boolean {
	try {
		const url = new URL(origin);
		return url.protocol === "http:" && LOOPBACK.test(url.hostname);
	} catch {
		return false;
	}
}
