import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Outcome, Row } from "@magnet-stream/search-plugin";
import type { PluginFailure, Resolved } from "$lib/search/plugin-client";
import { plugin } from "$lib/search/test-helpers";
import { encode } from "$lib/torrent/test-helpers";
import { LookupFailedError } from "$lib/torrent/lookup-wait";
import { FAILED_SESSION_IDLE_MS } from "./lookup";
import { ResultPick } from "./pick";
import { startLookup } from "./test-helpers";

const A = `magnet:?xt=urn:btih:${"a".repeat(40)}`;
const B = `magnet:?xt=urn:btih:${"b".repeat(40)}`;
const row = (key: string, open: Row["open"]): Row => ({ key, title: key, plugins: ["Index"], open });
const magnetRow = row("a", { magnet: A });
const otherRow = row("b", { magnet: B });
const refRow = row("ref", { plugin: plugin("Index"), ref: "/torrent/1" });
const NOBODY = new LookupFailedError("No peers were found.", "exhausted", { found: 0, tried: 0, connected: 0, elapsedMs: 1, discovering: false });

function start() {
	const env = startLookup();
	const resolves: { ref: string; signal: AbortSignal; answer(outcome: Outcome<Resolved, PluginFailure>): Promise<void> }[] = [];
	const shown: string[] = [];
	const picks = new ResultPick({
		lookup: env.lookup,
		diagnostics: { count: (event) => void env.noted.push(event) },
		onChange: (p) => shown.push(p ? `${p.key} ${p.status}` : "-"),
		resolve: (_plugin, ref, signal) =>
			new Promise((resolve) => {
				resolves.push({
					ref,
					signal: signal!,
					// Even once it is aborted: a late answer has to be harmless.
					answer: async (outcome) => {
						resolve(outcome);
						await vi.advanceTimersByTimeAsync(0);
					},
				});
			}),
	});
	const counts = (name: string) => env.noted.filter((n) => n === name).length;
	return { ...env, picks, resolves, shown, counts };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("picking a row", () => {
	it("looks its magnet up, and gives the torrent once it is open", async () => {
		const { picks, ask, shown, counts, open } = start();
		const opened = picks.pick(magnetRow);
		expect(picks.picked).toEqual({ key: "a", status: "looking" });
		expect(ask()).toMatchObject({ what: "lookup", magnet: A });
		await ask().lists("one.mkv", "two.mkv");
		expect(await opened).toMatchObject({ ok: true, file: null, torrent: { magnet: A } });
		expect(shown).toEqual(["a looking", "-"]);
		expect([open(), counts("search_result_picked")]).toEqual([1, 1]);
		// The torrent is open and nothing is picked: leaving the results doesn't close it.
		picks.cancel();
		expect(open()).toBe(1);
	});

	it("does nothing for a second click while it loads", async () => {
		const { picks, sessions, resolves, counts } = start();
		void picks.pick(refRow);
		expect(await picks.pick(refRow)).toBeUndefined();
		await resolves[0].answer({ ok: true, value: { magnet: A } });
		expect(await picks.pick({ ...refRow })).toBeUndefined();
		expect([resolves.length, sessions.length, counts("search_result_picked")]).toEqual([1, 1, 1]);
	});

	it("asks the plugin first when the row has no magnet", async () => {
		const { picks, resolves, ask, sessions, shown } = start();
		const opened = picks.pick(refRow);
		expect(picks.picked).toEqual({ key: "ref", status: "asking", plugin: "Index" });
		expect([resolves[0].ref, sessions.length]).toEqual(["/torrent/1", 0]);
		await resolves[0].answer({ ok: true, value: { magnet: B } });
		expect(ask()).toMatchObject({ magnet: B });
		await ask().lists("film.mkv");
		expect(await opened).toMatchObject({ file: 0, torrent: { magnet: B } });
		expect(shown).toEqual(["ref asking", "ref looking", "-"]);
	});

	it("opens the bytes of a .torrent file like a file of the user's", async () => {
		const { picks, resolves, ask } = start();
		void picks.pick(refRow);
		const info = encode({ name: "film.mkv", "piece length": 32_768, pieces: new Uint8Array(20).fill(1), length: 1000 });
		const bytes = new Uint8Array([...new TextEncoder().encode("d4:info"), ...info, 0x65]);
		await resolves[0].answer({ ok: true, value: { torrent: bytes.buffer } });
		await vi.waitFor(() => expect(picks.picked?.status).toBe("looking"));
		expect(ask().magnet).toMatch(/^magnet:\?xt=urn:btih:[0-9a-f]{40}&dn=film\.mkv/);
		expect(ask().torrent).toBe(bytes.buffer);
	});

	it("tells a plugin's failure in its own words, with a retry when that could help", async () => {
		const cases: [PluginFailure, string, boolean][] = [
			[{ code: "timeout", seconds: 20 }, "Index gave no answer within 20 seconds. Retry to ask again.", true],
			[{ code: "unreachable", ownComputer: false }, "Can't reach Index for this torrent. Retry to ask again.", true],
			[{ code: "rate_limited" }, "Index is busy. Try again later.", true],
			[{ code: "http", status: 503 }, "Index answered with an error (503). Retry to ask again.", true],
			[{ code: "too_large" }, "Index sent too much data for this torrent.", false],
			[{ code: "invalid" }, "Index sent an answer this site can't read.", false],
		];
		for (const [failure, message, retry] of cases) {
			const { picks, resolves, sessions, counts } = start();
			const opened = picks.pick(refRow);
			await resolves[0].answer({ ok: false, failure });
			expect(await opened).toBeUndefined();
			expect(picks.picked).toEqual({ key: "ref", status: "failed", message, retry });
			expect([sessions.length, counts("search_resolve_failed")]).toEqual([0, 1]);
			void picks.pick(refRow);
			expect(resolves.length).toBe(retry ? 2 : 1);
		}
	});

	it("tells bytes that aren't a .torrent file as an answer it can't read", async () => {
		const { picks, resolves, sessions } = start();
		void picks.pick(refRow);
		await resolves[0].answer({ ok: true, value: { torrent: new TextEncoder().encode("<html>").buffer } });
		await vi.waitFor(() => expect(picks.picked?.status).toBe("failed"));
		expect(picks.picked).toMatchObject({ message: "Index sent an answer this site can't read.", retry: false });
		expect(sessions).toHaveLength(0);
	});

	it("without a video has nothing to retry", async () => {
		const { picks, ask, sessions } = start();
		void picks.pick(magnetRow);
		await ask().lists("song.flac");
		expect(picks.picked).toEqual({ key: "a", status: "failed", message: "No video file was found in this magnet.", retry: false });
		expect(await picks.pick(magnetRow)).toBeUndefined();
		expect(sessions).toHaveLength(1);
	});

	it("retries a lookup on its session, without asking the plugin again until the session is gone", async () => {
		const { picks, ask, sessions, resolves, counts } = start();
		void picks.pick(refRow);
		await resolves[0].answer({ ok: true, value: { magnet: A } });
		await ask().fails(NOBODY);
		expect(picks.picked).toEqual({ key: "ref", status: "failed", message: "No peers were found.", retry: true });
		void picks.pick(refRow);
		expect(picks.picked).toEqual({ key: "ref", status: "looking" });
		expect([ask().what, sessions.length, resolves.length]).toEqual(["retry", 1, 1]);
		await ask().fails(NOBODY);

		await vi.advanceTimersByTimeAsync(FAILED_SESSION_IDLE_MS);
		expect(sessions[0].closed).toBe(true);
		expect(picks.picked).toMatchObject({ status: "failed", retry: true });
		void picks.pick(refRow);
		expect([picks.picked?.status, resolves.length]).toEqual(["asking", 2]);
		expect([counts("search_result_picked"), counts("lookup_retried")]).toEqual([1, 2]);
	});
});

describe("a pick that is no longer wanted", () => {
	it("gives way to another while its plugin is asked: the late answer opens nothing", async () => {
		const { picks, resolves, sessions, ask, counts } = start();
		const first = picks.pick(refRow);
		const second = picks.pick(otherRow);
		expect(resolves[0].signal.aborted).toBe(true);
		await resolves[0].answer({ ok: true, value: { magnet: A } });
		expect(await first).toBeUndefined();
		expect(picks.picked).toEqual({ key: "b", status: "looking" });
		expect(sessions.map((s) => s.asks[0].magnet)).toEqual([B]);
		await ask().lists("film.mkv");
		expect(await second).toMatchObject({ torrent: { magnet: B } });
		expect(counts("search_resolve_failed")).toBe(0);
	});

	it("gives way to another while it is looked up: its session is closed, and its late answer opens nothing", async () => {
		const { picks, resolves, sessions, open } = start();
		const first = picks.pick(magnetRow);
		const second = picks.pick(refRow);
		expect(open()).toBe(0);
		await sessions[0].asks[0].lists("film.mkv");
		expect(await first).toBeUndefined();
		expect(picks.picked).toMatchObject({ key: "ref", status: "asking" });
		await resolves[0].answer({ ok: true, value: { magnet: B } });
		await sessions[1].asks[0].lists("other.mkv");
		expect(await second).toMatchObject({ torrent: { magnet: B } });
		expect(open()).toBe(1);
	});

	it("gives way to the page being left, whatever it was doing", async () => {
		const asking = start();
		const one = asking.picks.pick(refRow);
		asking.picks.cancel();
		expect([asking.picks.picked, asking.resolves[0].signal.aborted]).toEqual([null, true]);
		await asking.resolves[0].answer({ ok: false, failure: { code: "invalid" } });
		expect([await one, asking.picks.picked, asking.sessions.length, asking.counts("search_resolve_failed")]).toEqual([undefined, null, 0, 0]);

		const looking = start();
		const two = looking.picks.pick(magnetRow);
		looking.picks.cancel();
		expect(looking.open()).toBe(0);
		await looking.ask().lists("film.mkv");
		expect([await two, looking.picks.picked]).toEqual([undefined, null]);

		const failed = start();
		void failed.picks.pick(magnetRow);
		await failed.ask().fails(NOBODY);
		expect(failed.open()).toBe(1);
		failed.picks.cancel();
		expect([failed.open(), failed.picks.picked]).toEqual([0, null]);
	});

	it("gives way to the same row picked again after another", async () => {
		const { picks, resolves, ask } = start();
		void picks.pick(refRow);
		void picks.pick(magnetRow);
		const third = picks.pick(refRow);
		await resolves[0].answer({ ok: true, value: { magnet: A } });
		expect(picks.picked).toMatchObject({ key: "ref", status: "asking" });
		await resolves[1].answer({ ok: true, value: { magnet: B } });
		await ask().lists("film.mkv");
		expect(await third).toMatchObject({ torrent: { magnet: B } });
	});
});
