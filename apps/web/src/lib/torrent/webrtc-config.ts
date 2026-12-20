export const DEFAULT_ICE_SERVERS: readonly string[] = ["stun:stun.l.google.com:19302"];
export const MAX_ICE_SERVERS = 4;

export type IceServers = readonly string[] | null;

const STUN = /^stuns?:[a-z0-9.-]{1,253}(?::\d{1,5})?$/i;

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

export function allowLocalTrackers(origin: string): boolean {
	try {
		const url = new URL(origin);
		return url.protocol === "http:" && LOOPBACK.test(url.hostname);
	} catch {
		return false;
	}
}
