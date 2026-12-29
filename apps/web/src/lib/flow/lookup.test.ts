import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LookupFailedError, type LookupProgress } from "$lib/torrent/lookup-wait";
import { FAILED_SESSION_IDLE_MS, NOT_LOOKING } from "./lookup";
import { startLookup, type Ask } from "./test-helpers";

const A = `magnet:?xt=urn:btih:${"a".repeat(40)}`;
const B = `magnet:?xt=urn:btih:${"b".repeat(40)}`;
const NOBODY: LookupProgress = { found: 0, tried: 0, connected: 0, elapsedMs: 900, discovering: false };

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("what a lookup ends with", () => {
	it("a single video is played, whatever file was asked for", async () => {
		for (const file of [null, 0, 7]) {
			const { lookup, ask, sessions, noted, open } = startLookup();
			const outcome = lookup.look({ magnet: A, file });
			expect(lookup.state).toEqual({ looking: true, progress: null, failed: null });
			expect(ask()).toMatchObject({ what: "lookup", magnet: A });
			await ask().lists("readme.txt", "film.mkv");
			expect(await outcome).toMatchObject({ ok: true, file: 1, torrent: { magnet: A, seeders: 3, metadata: { name: "A torrent" }, videos: [{ index: 1, file: { path: "film.mkv" } }] } });
			expect((await outcome) as object).toHaveProperty("torrent.session", sessions[0]);
			expect(lookup.state).toEqual(NOT_LOOKING);
			expect(noted).toEqual(["api ok", "1 listed peer"]);
			expect(open()).toBe(1);
		}
	});

	it("several videos are a list to pick from, unless one of them was asked for", async () => {
		for (const [file, played] of [[null, null], [2, 2], [1, null], [9, null]] as const) {
			const { lookup, ask } = startLookup();
			const outcome = lookup.look({ magnet: A, file });
			await ask().lists("one.mkv", "cover.jpg", "two.mkv");
			expect(await outcome, String(file)).toMatchObject({ ok: true, file: played, torrent: { videos: [{ index: 0 }, { index: 2 }] } });
		}
	});

	it("no video leaves nothing open and nothing to retry", async () => {
		const { lookup, ask, noted, open } = startLookup();
		const outcome = lookup.look({ magnet: A, file: null });
		await ask().lists("song.flac");
		expect(await outcome).toEqual({ ok: false, message: "No video file was found in this magnet." });
		expect(lookup.state).toEqual(NOT_LOOKING);
		expect(noted).toEqual(["api ok", "1 listed peer", "no_video_in_magnet", "1 end"]);
		expect(open()).toBe(0);
	});

	it("a session that broke is closed, with its own words", async () => {
		const { lookup, ask, noted, open } = startLookup();
		const outcome = lookup.look({ magnet: "magnet:?x", file: null });
		await ask().fails(new Error("Not a magnet link"));
		expect(await outcome).toEqual({ ok: false, message: "Not a magnet link" });
		expect(lookup.state.failed).toBeNull();
		expect(noted).toEqual(["api Not a magnet link", "1 end"]);
		expect(open()).toBe(0);
	});

	it("the bytes of a .torrent file go to the session with its magnet", async () => {
		const { lookup, ask } = startLookup();
		const torrent = new ArrayBuffer(3);
		const outcome = lookup.look({ magnet: A, file: null, torrent });
		expect(ask()).toMatchObject({ what: "lookup", magnet: A, torrent });
		await ask().lists("film.mkv");
		expect(await outcome).toMatchObject({ ok: true, file: 0 });
	});
});

describe("a failure that can be retried", () => {
	async function failed() {
		const env = startLookup();
		const outcome = env.lookup.look({ magnet: A, file: 2 });
		await env.ask().fails(new LookupFailedError("No peers were found.", "exhausted", NOBODY));
		expect(await outcome).toEqual({ ok: false, message: "No peers were found." });
		expect(env.lookup.state).toEqual({ looking: false, progress: null, failed: { magnet: A, file: 2 } });
		expect(env.noted.splice(0)).toEqual(["api lookup exhausted", "1 failed exhausted"]);
		return env;
	}

	it("keeps its session, and the same magnet is retried on it", async () => {
		const { lookup, sessions, ask, noted } = await failed();
		await vi.advanceTimersByTimeAsync(FAILED_SESSION_IDLE_MS - 1);
		const again = lookup.look(lookup.state.failed!);
		expect(lookup.state).toEqual({ looking: true, progress: null, failed: null });
		await vi.advanceTimersByTimeAsync(FAILED_SESSION_IDLE_MS);
		expect(sessions).toHaveLength(1);
		expect(ask().what).toBe("retry");
		await ask().lists("one.mkv", "two.mkv", "three.mkv");
		expect(await again).toMatchObject({ ok: true, file: 2 });
		expect(noted).toEqual(["1 retried", "api ok", "1 listed peer"]);
	});

	it("can fail again, and be retried again", async () => {
		const { lookup, ask, sessions } = await failed();
		const again = lookup.look({ magnet: A, file: null });
		await ask().fails(new LookupFailedError("Still nobody.", "cap", NOBODY));
		expect(await again).toEqual({ ok: false, message: "Still nobody." });
		expect(lookup.state.failed).toEqual({ magnet: A, file: null });
		void lookup.look({ magnet: A, file: null });
		expect(sessions).toHaveLength(1);
		expect(sessions[0].asks.map((a) => a.what)).toEqual(["lookup", "retry", "retry"]);
	});

	it("lets the session go after two minutes, and the next lookup has its own", async () => {
		const { lookup, open, sessions, noted } = await failed();
		await vi.advanceTimersByTimeAsync(FAILED_SESSION_IDLE_MS);
		expect(open()).toBe(0);
		expect(lookup.state).toEqual(NOT_LOOKING);
		expect(noted).toEqual(["1 end"]);
		void lookup.look({ magnet: A, file: null });
		expect(sessions).toHaveLength(2);
	});

	it("isn't retried for another magnet, for a file's bytes, or on a session that broke since", async () => {
		for (const [request, broken] of [[{ magnet: B, file: null }, false], [{ magnet: A, file: null, torrent: new ArrayBuffer(1) }, false], [{ magnet: A, file: null }, true]] as const) {
			const { lookup, sessions, open } = await failed();
			sessions[0].broken = broken;
			void lookup.look(request);
			expect(sessions.map((s) => s.asks.length)).toEqual([1, 1]);
			expect(sessions[0].closed).toBe(true);
			expect(open()).toBe(1);
		}
	});

	it("survives cancel(), which has nothing to give up, but not close()", async () => {
		const { lookup, open } = await failed();
		lookup.cancel();
		expect([lookup.state.failed?.magnet, open()]).toEqual([A, 1]);
		lookup.close();
		expect([lookup.state.failed, open()]).toEqual([null, 0]);
	});

	it("isn't kept when the session is broken", async () => {
		const { lookup, ask, sessions, open } = startLookup();
		const outcome = lookup.look({ magnet: A, file: null });
		sessions[0].broken = true;
		await ask().fails(new LookupFailedError("Gone.", "tunnel", NOBODY));
		expect(await outcome).toEqual({ ok: false, message: "Gone." });
		expect([lookup.state.failed, open()]).toEqual([null, 0]);
	});
});

describe("a lookup that is no longer wanted", () => {
	it("gives way to another: its session is closed, and a late answer of any kind changes nothing", async () => {
		for (const late of [(a: Ask) => a.lists("film.mkv"), (a: Ask) => a.lists("song.flac"), (a: Ask) => a.fails(new LookupFailedError("Nobody.", "cap", NOBODY))]) {
			const { lookup, sessions, ask, noted, states } = startLookup();
			const first = lookup.look({ magnet: A, file: null });
			const second = lookup.look({ magnet: B, file: null });
			expect(sessions.map((s) => s.closed)).toEqual([true, false]);
			expect(noted.splice(0)).toEqual(["1 end"]);
			const before = states.length;
			await late(sessions[0].asks[0]);
			expect(await first).toBeUndefined();
			sessions[0].onLookupProgress!({ ...NOBODY, found: 99 });
			expect([noted, states.length, lookup.state.looking]).toEqual([[], before, true]);
			await ask().lists("other.mkv");
			expect(await second).toMatchObject({ ok: true, torrent: { magnet: B } });
			expect(sessions.map((s) => s.closed)).toEqual([true, false]);
		}
	});

	it("gives way to the page being left, by cancel() as by close()", async () => {
		for (const leave of ["cancel", "close"] as const) {
			const { lookup, ask, open, noted } = startLookup();
			const outcome = lookup.look({ magnet: A, file: null });
			lookup[leave]();
			expect([lookup.state, open()]).toEqual([NOT_LOOKING, 0]);
			await ask().lists("film.mkv");
			expect(await outcome).toBeUndefined();
			expect(noted).toEqual(["1 end"]);
		}
	});

	it("isn't what cancel() finds once a torrent is open", async () => {
		const { lookup, ask, open } = startLookup();
		void lookup.look({ magnet: A, file: null });
		await ask().lists("film.mkv");
		lookup.cancel();
		expect(open()).toBe(1);
		void lookup.look({ magnet: B, file: null });
		expect(open()).toBe(1);
	});
});

it("tells how far the lookup under way is", async () => {
	const { lookup, sessions, states, ask } = startLookup();
	void lookup.look({ magnet: A, file: null });
	sessions[0].onLookupProgress!({ ...NOBODY, found: 4 });
	sessions[0].onLookupProgress!({ ...NOBODY, found: 5 });
	await ask().lists("film.mkv");
	sessions[0].onLookupProgress!({ ...NOBODY, found: 6 });
	expect(states).toEqual(["idle", "looking -", "looking 4", "looking 5", "idle"]);
});
