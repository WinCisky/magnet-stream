/** The words of the plugins page and of a plugin's failures (docs/design.md § 5.7 and § 5.8). */
import { MAX_INSTALLED_PLUGINS } from "@magnet-stream/search-plugin";
import type { AddFailure, Found } from "./add-plugin";
import type { PluginFailure } from "./plugin-client";
import type { PluginState } from "./search-run";

/** For the address field. */
export function addressMessage(failure: AddFailure): string {
	switch (failure.code) {
		case "unreachable":
			return failure.ownComputer
				? "Can't reach this address. Check that the plugin is running, and that your browser lets this site reach apps on this device."
				: "Can't reach this address. The server may be down, or it may not allow this site to read it.";
		case "timeout":
			return `No answer within ${failure.seconds} seconds. Try again.`;
		case "rate_limited":
			return `This address is busy. Try again ${later(failure.waitSeconds)}.`;
		case "http":
			return `This address answered with an error (${failure.status}).`;
		case "too_large":
			return "The answer from this address is too large.";
		case "invalid":
			return failure.document === "list"
				? "This plugin list has an error. Its author has to fix it."
				: "This plugin has an error in its manifest. Its author has to fix it.";
		case "not_an_address":
			return "This isn't a web address. Enter one like https://plugin.example.org/manifest.json.";
		case "not_https":
			return "The address must start with https://. Plain http works only for a plugin on this computer.";
		case "credentials":
			return "The address can't contain a user name or a password.";
		case "private_host":
			return "This address is on a private network. Only public addresses and this computer can be used.";
		case "own_computer":
			return "This address leads to your own computer. Type that address yourself to use it.";
		case "not_a_plugin":
			return "There is no plugin at this address.";
		case "newer_version":
			return "This plugin is made for a newer version of this site.";
		case "other_origin":
			return "This plugin was refused: it searches on a host other than its own.";
		case "too_many":
			return `You have ${MAX_INSTALLED_PLUGINS} plugins, the most this site keeps. Remove one first.`;
		case "storage_full":
			return "The plugin wasn't added: this browser has no room left for this site's data.";
		case "other_host":
			return `Not added yet: its address leads to another host, ${failure.host}. Press Add again to add it from there.`;
	}
}

/** For an entry of a list, in its row. */
export function entryMessage(failure: AddFailure): string {
	switch (failure.code) {
		case "not_an_address":
		case "credentials":
			return "Can't be added: its address isn't valid.";
		case "not_https":
			return "Can't be added: its address isn't https.";
		case "private_host":
			return "Can't be added: its address is on a private network.";
		case "own_computer":
			return "Can't be added from a list: its address is on your own computer.";
		case "not_a_plugin":
			return "There is no plugin at its address.";
		case "invalid":
			// An entry names a plugin: a list at its address, even a broken one, isn't one.
			return failure.document === "list" ? "There is no plugin at its address." : addressMessage(failure);
		default:
			return addressMessage(failure);
	}
}

/** For a search, after "<plugin>: ". */
export function searchMessage(failure: PluginFailure): string {
	switch (failure.code) {
		case "unreachable":
			return failure.ownComputer ? "can't be reached on this computer" : "can't be reached, or doesn't allow this site";
		case "timeout":
			return `no answer within ${failure.seconds} seconds`;
		case "rate_limited":
			return `busy, try again ${later(failure.waitSeconds)}`;
		case "http":
			return `answered with an error (${failure.status})`;
		case "too_large":
			return "sent too much data";
		case "invalid":
			return "sent an answer this site can't read";
	}
}

/** The plugins that failed in a search: three at most, then how many others. */
export function failedLines(plugins: readonly PluginState[]): { lines: { name: string; what: string }[]; others: string | null } {
	const failed = plugins.filter((p) => p.status === "failed").map(({ plugin, failure }) => ({ name: plugin.name, what: searchMessage(failure) }));
	return { lines: failed.slice(0, 3), others: failed.length > 3 ? `and ${counted(failed.length - 3, "more plugin", "more plugins")} failed` : null };
}

/** For a picked result, when asking its plugin for the torrent failed. */
export function pickedMessage(plugin: string, failure: PluginFailure): string {
	switch (failure.code) {
		case "unreachable":
			return `Can't reach ${plugin} for this torrent. Retry to ask again.`;
		case "timeout":
			return `${plugin} gave no answer within ${failure.seconds} seconds. Retry to ask again.`;
		case "rate_limited":
			return `${plugin} is busy. Try again ${later(failure.waitSeconds)}.`;
		case "http":
			return `${plugin} answered with an error (${failure.status}). Retry to ask again.`;
		case "too_large":
			return `${plugin} sent too much data for this torrent.`;
		case "invalid":
			return `${plugin} sent an answer this site can't read.`;
	}
}

/** A fixed text, not a countdown. */
function later(seconds: number | undefined): string {
	if (seconds === undefined) return "later";
	return seconds <= 90 ? `in ${seconds} s` : `in ${Math.ceil(seconds / 60)} min`;
}

export function installedSummary(plugins: readonly { on: boolean }[]): string {
	const on = plugins.filter((p) => p.on).length;
	return `${counted(plugins.length, "plugin", "plugins")} · ${on > 0 ? `${on} on` : "all off: the home page takes magnet links only"}`;
}

export function foundLine(found: Found): string {
	if (found.kind === "plugin") return "1 plugin found. Check its host before you add it.";
	return `'${found.name}' lists ${counted(found.entries.length + found.unreadable, "plugin", "plugins")}. Add the ones you want.`;
}

export function unreadableLine(count: number): string {
	return `${counted(count, "entry", "entries")} couldn't be read.`;
}

function counted(n: number, one: string, many: string): string {
	return `${n} ${n === 1 ? one : many}`;
}
