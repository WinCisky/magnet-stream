import type { PeerAddress } from "./address.ts";

export const MIN_PORT = 1024;

export type AddressVerdict = "ok" | "forbidden_address" | "forbidden_port";

export function checkAddress(address: PeerAddress, allowPrivate = false): AddressVerdict {
	if (!Number.isInteger(address.port) || address.port < MIN_PORT || address.port > 65535) return "forbidden_port";
	if (allowPrivate) return "ok";
	const publicIp = address.family === 4 ? isPublicIpv4(address.ip) : isPublicIpv6(address.ip);
	return publicIp ? "ok" : "forbidden_address";
}

const IPV4_BLOCKED: readonly (readonly [number, number])[] = [
	[0x00000000, 8],
	[0x0a000000, 8],
	[0x64400000, 10],
	[0x7f000000, 8],
	[0xa9fe0000, 16],
	[0xac100000, 12],
	[0xc0000000, 24],
	[0xc0000200, 24],
	[0xc0586300, 24],
	[0xc0a80000, 16],
	[0xc6120000, 15],
	[0xc6336400, 24],
	[0xcb007100, 24],
	[0xe0000000, 4],
	[0xf0000000, 4],
];

export function isPublicIpv4(ip: Uint8Array): boolean {
	if (ip.length !== 4) return false;
	const n = ((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) >>> 0;
	for (const [base, bits] of IPV4_BLOCKED) {
		const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
		if ((n & mask) >>> 0 === base) return false;
	}
	return true;
}

function prefixEquals(ip: Uint8Array, prefix: readonly number[], bits: number): boolean {
	for (let i = 0; i < bits; i++) {
		const byte = i >> 3;
		const bit = 0x80 >> (i & 7);
		if ((ip[byte] & bit) !== ((prefix[byte] ?? 0) & bit)) return false;
	}
	return true;
}

export function isPublicIpv6(ip: Uint8Array): boolean {
	if (ip.length !== 16) return false;
	const zeros = (from: number, to: number) => ip.subarray(from, to).every((b) => b === 0);
	if (zeros(0, 12)) return false;
	if (zeros(0, 10) && ip[10] === 0xff && ip[11] === 0xff) return isPublicIpv4(ip.subarray(12));
	if (prefixEquals(ip, [0x00, 0x64, 0xff, 0x9b], 32) && zeros(4, 12)) return isPublicIpv4(ip.subarray(12));
	if (prefixEquals(ip, [0x00, 0x64, 0xff, 0x9b, 0x00, 0x01], 48)) return false;
	if (ip[0] === 0x20 && ip[1] === 0x02) return isPublicIpv4(ip.subarray(2, 6));
	const blocked: readonly (readonly [readonly number[], number])[] = [
		[[0x01, 0x00], 64],
		[[0x20, 0x01, 0x00, 0x00], 32],
		[[0x20, 0x01, 0x00, 0x02, 0x00, 0x00], 48],
		[[0x20, 0x01, 0x0d, 0xb8], 32],
		[[0x20, 0x01, 0x00, 0x10], 28],
		[[0x20, 0x01, 0x00, 0x20], 28],
		[[0x3f, 0xff], 20],
		[[0x5f, 0x00], 16],
		[[0xfc, 0x00], 7],
		[[0xfe, 0x80], 10],
		[[0xfe, 0xc0], 10],
		[[0xff, 0x00], 8],
	];
	for (const [prefix, bits] of blocked) if (prefixEquals(ip, prefix, bits)) return false;
	return (ip[0] & 0xe0) === 0x20;
}
