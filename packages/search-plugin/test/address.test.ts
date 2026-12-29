import { describe, expect, it } from "vitest";
import { checkAddress, isOwnComputer, parseAddress } from "../src/index.ts";

const typed = (text: string) => {
	const r = parseAddress(text);
	return r.ok ? r.value : r.failure;
};

describe("an address typed by the user", () => {
	it("is made absolute, without its fragment", () => {
		for (const [text, address] of [
			["https://plugin.example.org/manifest.json", "https://plugin.example.org/manifest.json"],
			["  plugin.example.org/manifest.json\n", "https://plugin.example.org/manifest.json"],
			["plugin.example.org:8443/a?b=c#d", "https://plugin.example.org:8443/a?b=c"],
			["HTTPS://Plugin.Example.org#", "https://plugin.example.org/"],
			["https://plugin.example.org/<token>/manifest.json", "https://plugin.example.org/%3Ctoken%3E/manifest.json"],
			["8.8.8.8/manifest.json", "https://8.8.8.8/manifest.json"],
		]) expect(typed(text), text).toBe(address);
	});

	it("is http by default on this computer, and may be https", () => {
		for (const [text, address] of [
			["localhost:8787", "http://localhost:8787/"],
			["localhost:8787/manifest.json", "http://localhost:8787/manifest.json"],
			["LOCALHOST/manifest.json", "http://localhost/manifest.json"],
			["127.0.0.1:8787", "http://127.0.0.1:8787/"],
			["[::1]:8787/x", "http://[::1]:8787/x"],
			["http://localhost:8787", "http://localhost:8787/"],
			["https://localhost:8787", "https://localhost:8787/"],
		]) expect(typed(text), text).toBe(address);
	});

	it("is refused with its reason", () => {
		for (const [text, reason] of [
			["", "not_an_address"],
			["night of the living dead", "not_an_address"],
			["https://", "not_an_address"],
			["magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567", "not_an_address"],
			["javascript:alert(1)", "not_an_address"],
			["data:application/json,{}", "not_an_address"],
			["file:///etc/passwd", "not_an_address"],
			["http://plugin.example.org/manifest.json", "not_https"],
			["ftp://plugin.example.org/manifest.json", "not_https"],
			["https://user:pass@plugin.example.org/", "credentials"],
			["https://user@plugin.example.org/", "credentials"],
			["http://user:pass@localhost:8787/", "credentials"],
			["192.168.1.10:8787", "private_host"],
			["http://192.168.1.10/", "private_host"],
			["https://10.0.0.1/", "private_host"],
			["https://127.0.0.2/", "private_host"],
			["https://[fe80::1]/", "private_host"],
			["https://[::ffff:127.0.0.1]/", "private_host"],
			["https://nas.local/", "private_host"],
			["https://localhost./", "private_host"],
			["https://plugin/", "private_host"],
		]) expect(typed(text), text).toBe(reason);
	});

	it("reads the other spellings of this computer as such", () => {
		for (const address of ["http://127.1:8787/", "http://0x7f000001/", "http://2130706433/", "http://[0:0:0:0:0:0:0:1]/"]) {
			expect(isOwnComputer(address), address).toBe(true);
			expect(checkAddress(address, { ownComputer: false })).toEqual({ ok: false, failure: "own_computer" });
		}
		expect(isOwnComputer("https://plugin.example.org/")).toBe(false);
		expect(isOwnComputer("not an address")).toBe(false);
	});
});
