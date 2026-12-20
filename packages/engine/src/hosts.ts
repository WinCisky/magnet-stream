import { isPublicIpv4, isPublicIpv6, parseIp } from "@magnet-stream/tunnel-protocol";

export const LOCAL_SUFFIXES: readonly string[] = ["localhost", "local", "localdomain", "internal", "intranet", "lan", "home", "corp", "home.arpa"];

export function publicHost(hostname: string): boolean {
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
