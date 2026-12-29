import { publicHost } from "@magnet-stream/engine/hosts";
import type { Outcome } from "./text.ts";

export type AddressRefusal = "not_an_address" | "not_https" | "credentials" | "private_host" | "own_computer";

const OWN_COMPUTER: readonly string[] = ["127.0.0.1", "localhost", "[::1]"];

/** An address as the user typed it, made absolute and checked. */
export function parseAddress(typed: string): Outcome<string, AddressRefusal> {
	const text = typed.trim();
	if (/^(https?:|[a-z][a-z\d+.-]*:\/\/)/i.test(text)) return checkAddress(text, { ownComputer: true });
	// "magnet:?…" has a scheme, "localhost:8787" doesn't, although new URL() says so.
	if (/^[a-z][a-z\d+.-]*:(?!\d)/i.test(text)) return { ok: false, failure: "not_an_address" };
	const scheme = isOwnComputer(`https://${text}`) ? "http" : "https";
	return checkAddress(`${scheme}://${text}`, { ownComputer: true });
}

/** `ownComputer`: whether this computer may be named, which only the user may do. */
export function checkAddress(address: string, options: { ownComputer: boolean; base?: string }): Outcome<string, AddressRefusal> {
	const refuse = (failure: AddressRefusal) => ({ ok: false, failure }) as const;
	const url = toUrl(address, options.base);
	if (!url || url.hostname === "") return refuse("not_an_address");
	if (url.username !== "" || url.password !== "") return refuse("credentials");
	if (url.protocol !== "https:" && url.protocol !== "http:") return refuse("not_https");
	if (OWN_COMPUTER.includes(url.hostname)) {
		if (!options.ownComputer) return refuse("own_computer");
	} else if (!publicHost(url.hostname)) return refuse("private_host");
	else if (url.protocol !== "https:") return refuse("not_https");
	url.hash = "";
	return { ok: true, value: url.href };
}

export function isOwnComputer(address: string): boolean {
	return OWN_COMPUTER.includes(toUrl(address)?.hostname ?? "");
}

export function toUrl(address: string, base?: string): URL | undefined {
	try {
		return new URL(address, base);
	} catch {
		return undefined;
	}
}
