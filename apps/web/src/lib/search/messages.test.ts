import { describe, expect, it } from "vitest";
import type { AddFailure } from "./add-plugin";
import { addressMessage, entryMessage, failedLines, foundLine, installedSummary, pickedMessage, searchMessage, unreadableLine } from "./messages";
import type { PluginFailure } from "./plugin-client";
import { plugin } from "./test-helpers";

const NEWER = "This plugin is made for a newer version of this site.";
const ORIGIN = "This plugin was refused: it searches on a host other than its own.";
const MANY = "You have 20 plugins, the most this site keeps. Remove one first.";
const FULL = "The plugin wasn't added: this browser has no room left for this site's data.";

describe("the words for an address and for a list's entry (docs/design.md § 5.8)", () => {
	const same: [AddFailure, string][] = [
		[{ code: "unreachable", ownComputer: false }, "Can't reach this address. The server may be down, or it may not allow this site to read it."],
		[{ code: "unreachable", ownComputer: true }, "Can't reach this address. Check that the plugin is running, and that your browser lets this site reach apps on this device."],
		[{ code: "timeout", seconds: 10 }, "No answer within 10 seconds. Try again."],
		[{ code: "timeout", seconds: 60 }, "No answer within 60 seconds. Try again."],
		[{ code: "rate_limited", waitSeconds: 30 }, "This address is busy. Try again in 30 s."],
		[{ code: "rate_limited" }, "This address is busy. Try again later."],
		[{ code: "http", status: 404 }, "This address answered with an error (404)."],
		[{ code: "too_large" }, "The answer from this address is too large."],
		[{ code: "invalid", document: "plugin" }, "This plugin has an error in its manifest. Its author has to fix it."],
		[{ code: "newer_version" }, NEWER],
		[{ code: "other_origin" }, ORIGIN],
		[{ code: "too_many" }, MANY],
		[{ code: "storage_full" }, FULL],
		[{ code: "other_host", host: "b.example.org" }, "Not added yet: its address leads to another host, b.example.org. Press Add again to add it from there."],
	];
	const different: [AddFailure, string, string][] = [
		[{ code: "not_an_address" }, "This isn't a web address. Enter one like https://plugin.example.org/manifest.json.", "Can't be added: its address isn't valid."],
		[{ code: "not_https" }, "The address must start with https://. Plain http works only for a plugin on this computer.", "Can't be added: its address isn't https."],
		[{ code: "credentials" }, "The address can't contain a user name or a password.", "Can't be added: its address isn't valid."],
		[{ code: "private_host" }, "This address is on a private network. Only public addresses and this computer can be used.", "Can't be added: its address is on a private network."],
		[{ code: "own_computer" }, "This address leads to your own computer. Type that address yourself to use it.", "Can't be added from a list: its address is on your own computer."],
		[{ code: "not_a_plugin" }, "There is no plugin at this address.", "There is no plugin at its address."],
		[{ code: "invalid", document: "list" }, "This plugin list has an error. Its author has to fix it.", "There is no plugin at its address."],
	];

	it.each(same)("%j", (failure, words) => expect([addressMessage(failure), entryMessage(failure)]).toEqual([words, words]));
	it.each(different)("%j", (failure, address, entry) => expect([addressMessage(failure), entryMessage(failure)]).toEqual([address, entry]));
});

describe("the words for a search and for a picked result (docs/design.md § 5.8)", () => {
	const cases: [PluginFailure, string, string][] = [
		[{ code: "unreachable", ownComputer: false }, "can't be reached, or doesn't allow this site", "Can't reach Example Index for this torrent. Retry to ask again."],
		[{ code: "unreachable", ownComputer: true }, "can't be reached on this computer", "Can't reach Example Index for this torrent. Retry to ask again."],
		[{ code: "timeout", seconds: 15 }, "no answer within 15 seconds", "Example Index gave no answer within 15 seconds. Retry to ask again."],
		[{ code: "timeout", seconds: 20 }, "no answer within 20 seconds", "Example Index gave no answer within 20 seconds. Retry to ask again."],
		[{ code: "rate_limited", waitSeconds: 30 }, "busy, try again in 30 s", "Example Index is busy. Try again in 30 s."],
		[{ code: "rate_limited" }, "busy, try again later", "Example Index is busy. Try again later."],
		[{ code: "http", status: 503 }, "answered with an error (503)", "Example Index answered with an error (503). Retry to ask again."],
		[{ code: "too_large" }, "sent too much data", "Example Index sent too much data for this torrent."],
		[{ code: "invalid" }, "sent an answer this site can't read", "Example Index sent an answer this site can't read."],
	];

	it.each(cases)("%j", (failure, search, picked) => expect([searchMessage(failure), pickedMessage("Example Index", failure)]).toEqual([search, picked]));
});

it("writes a wait in seconds up to 90 s, then in whole minutes", () => {
	const wait = (waitSeconds: number) => searchMessage({ code: "rate_limited", waitSeconds });
	expect([1, 90, 91, 120, 121, 3600].map(wait)).toEqual(["1 s", "90 s", "2 min", "2 min", "3 min", "60 min"].map((w) => `busy, try again in ${w}`));
});

describe("the lines of the plugins page", () => {
	it("counts the plugins and those that are on", () => {
		expect(installedSummary([{ on: true }, { on: false }])).toBe("2 plugins · 1 on");
		expect(installedSummary([{ on: true }])).toBe("1 plugin · 1 on");
		expect(installedSummary([{ on: false }, { on: false }])).toBe("2 plugins · all off: the home page takes magnet links only");
	});

	it("says what was found", () => {
		expect(foundLine({ kind: "plugin", plugin: plugin("A"), askedAt: "" })).toBe("1 plugin found. Check its host before you add it.");
		const entries = [{ name: "A", address: "https://a.example.org/m.json", adding: false }];
		expect(foundLine({ kind: "list", name: "Example plugins", entries, unreadable: 2 })).toBe("'Example plugins' lists 3 plugins. Add the ones you want.");
		expect(foundLine({ kind: "list", name: "One", entries, unreadable: 0 })).toBe("'One' lists 1 plugin. Add the ones you want.");
		expect([unreadableLine(1), unreadableLine(2)]).toEqual(["1 entry couldn't be read.", "2 entries couldn't be read."]);
	});
});

it("names three plugins that failed, and counts the others", () => {
	const failed = (n: number) => Array.from({ length: n }, (_, i) => ({ plugin: plugin(`P${i}`), status: "failed" as const, failure: { code: "http" as const, status: 500 + i } }));
	const line = (i: number) => ({ name: `P${i}`, what: `answered with an error (${500 + i})` });
	expect(failedLines([{ plugin: plugin("A"), status: "answered" }, ...failed(1), { plugin: plugin("B"), status: "waiting" }])).toEqual({ lines: [line(0)], others: null });
	expect(failedLines(failed(3))).toEqual({ lines: [line(0), line(1), line(2)], others: null });
	expect(failedLines(failed(4)).others).toBe("and 1 more plugin failed");
	expect(failedLines(failed(5))).toEqual({ lines: [line(0), line(1), line(2)], others: "and 2 more plugins failed" });
});
