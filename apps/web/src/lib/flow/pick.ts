/** Opening a row of the search results (docs/design.md § 5.6): one at a time, and shown in its row until it is open. */
import type { Outcome, Row } from "@magnet-stream/search-plugin";
import type { Diagnostics } from "$lib/diagnostics/recorder";
import { pickedMessage } from "$lib/search/messages";
import { resolve, type PluginFailure } from "$lib/search/plugin-client";
import type { PageSession } from "$lib/torrent/page-session";
import { readTorrentFile } from "$lib/torrent/torrent-input";
import type { Lookup, LookupOutcome, LookupRequest, LookupSession } from "./lookup";

export type Picked = { key: string } & (
	| { status: "asking"; plugin: string }
	| { status: "looking" }
	/** `retry`: whether asking again could give anything else. */
	| { status: "failed"; message: string; retry: boolean }
);

export interface ResultPickOptions<S extends LookupSession> {
	lookup: Lookup<S>;
	diagnostics: Pick<Diagnostics, "count">;
	onChange: (picked: Picked | null) => void;
	resolve?: typeof resolve;
}

export class ResultPick<S extends LookupSession = PageSession> {
	picked: Picked | null = null;
	private readonly options: ResultPickOptions<S>;
	private readonly ask: typeof resolve;
	private asking = new AbortController();

	constructor(options: ResultPickOptions<S>) {
		this.options = options;
		this.ask = options.resolve ?? resolve;
	}

	/**
	 * The torrent once it is open. Undefined when it isn't to be: it failed, which `picked` tells,
	 * or another row was picked or the page left meanwhile.
	 */
	async pick(row: Row): Promise<Extract<LookupOutcome<S>, { ok: true }> | undefined> {
		const { lookup, diagnostics } = this.options;
		const { key, open } = row;
		const before = this.picked?.key === key ? this.picked : null;
		if (before && !(before.status === "failed" && before.retry)) return undefined;
		diagnostics.count(before ? "lookup_retried" : "search_result_picked");
		// A lookup that failed is retried where it was; its plugin isn't asked again.
		let request: LookupRequest | null = before && lookup.state.failed;
		if (!request) {
			this.cancel();
			if ("magnet" in open) request = { magnet: open.magnet, file: null };
			else {
				const { signal } = (this.asking = new AbortController());
				this.set({ key, status: "asking", plugin: open.plugin.name });
				const answer = await this.resolve(open, signal);
				if (signal.aborted) return undefined;
				if (!answer.ok) {
					const { code } = answer.failure;
					diagnostics.count("search_resolve_failed");
					this.set({ key, status: "failed", message: pickedMessage(open.plugin.name, answer.failure), retry: code !== "too_large" && code !== "invalid" });
					return undefined;
				}
				request = answer.value;
			}
		}
		this.set({ key, status: "looking" });
		const outcome = await lookup.look(request);
		if (!outcome) return undefined;
		if (outcome.ok) this.set(null);
		else this.set({ key, status: "failed", message: outcome.message, retry: lookup.state.failed !== null });
		return outcome.ok ? outcome : undefined;
	}

	/** Gives up the row picked, with its request and its session. */
	cancel(): void {
		if (!this.picked) return;
		this.asking.abort();
		this.options.lookup.close();
		this.set(null);
	}

	private async resolve(open: Extract<Row["open"], { ref: string }>, signal: AbortSignal): Promise<Outcome<LookupRequest, PluginFailure>> {
		try {
			const answer = await this.ask(open.plugin, open.ref, signal);
			if (!answer.ok) return answer;
			if (answer.value.magnet !== undefined) return { ok: true, value: { magnet: answer.value.magnet, file: null } };
			const { magnet, bytes } = await readTorrentFile(answer.value.torrent);
			return { ok: true, value: { magnet, file: null, torrent: bytes } };
		} catch {
			// Given up, or bytes that aren't a .torrent file.
			return { ok: false, failure: { code: "invalid" } };
		}
	}

	private set(picked: Picked | null): void {
		this.picked = picked;
		this.options.onChange(picked);
	}
}
