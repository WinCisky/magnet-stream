// Which hosts a magnet (or a .torrent, or a tracker's answer) may make the
// browser contact (IMP-03): one filter for web seeds (webseed.ts) and
// WebSocket trackers (ws-tracker.ts), so neither can aim the page at the
// user's own network (a router, a NAS, a printer). Browsers' Private
// Network Access rules limit such requests too; the project refuses them
// itself.

import { isPublicIpv4, isPublicIpv6, parseIp } from "@magnet-stream/tunnel-protocol";

/** Host names that only make sense on a local network. */
export const LOCAL_SUFFIXES: readonly string[] = ["localhost", "local", "localdomain", "internal", "intranet", "lan", "home", "corp", "home.arpa"];

/**
 * A public host: a public IP literal (IPv6 in brackets, as URL.hostname
 * gives it), or a DNS name of at least two labels outside the local
 * suffixes. A name is not resolved here: the browser's own private-network
 * rules apply to what it resolves to.
 */
export function publicHost(hostname: string): boolean {
	// Every trailing dot (`router.lan..` is `router.lan` to a resolver), and no empty label anywhere.
	const host = hostname.toLowerCase().replace(/\.+$/, "");
	if (host === "" || host.includes("..") || host.startsWith(".")) return false;
	if (host.startsWith("[") && host.endsWith("]")) {
		const ip = parseIp(host.slice(1, -1));
		return ip?.family === 6 && isPublicIpv6(ip.ip);
	}
	const ip = parseIp(host);
	if (ip) return ip.family === 4 ? isPublicIpv4(ip.ip) : isPublicIpv6(ip.ip);
	if (!host.includes(".")) return false;
	return !LOCAL_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}
