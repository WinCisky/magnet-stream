// What the player shows in each state of the Cast machine (docs/design.md
// §6.3): every state has a visible, minimal UI, or none when casting can't
// start; the device's name only where it is displayed.

import { describe, expect, it } from "vitest";
import { deviceLabel, initialState, step, type CastErrorCode, type CastEvent, type CastState, type StateName } from "./machine";
import { AUDIO_NOTE, VOLUME_NOTE, castErrorText, castView, lineParts } from "./view";

const NAME = "Living Room TV";

function run(events: CastEvent[], init = initialState({ key: "k", canCast: true, devices: true })): CastState {
	return events.reduce((s, e) => step(s, e).state, init);
}

const device = deviceLabel(NAME);
const start: CastEvent[] = [{ type: "cast", at: 1_000, playing: true, rate: 1 }];
const picked: CastEvent[] = [...start, { type: "sessionStarting", cast: 1, device }];
const loading: CastEvent[] = [...picked, { type: "sessionStarted", cast: 1, device }];
const status = (state: "playing" | "paused" | "buffering" | "ended"): CastEvent => ({ type: "mediaStatus", cast: 1, state, at: 5_000, duration: 60_000, ack: 1 });

describe("castView: volume while casting", () => {
	it("mute and the volume are the TV's exactly while the controls drive the receiver (`remote`), with one tooltip text", () => {
		expect(VOLUME_NOTE).toBe("Volume is set on the TV");
		const states: [string, CastEvent[], boolean][] = [
			["available", [], false],
			["connecting", start, true],
			["loading", loading, true],
			["playing", [...loading, status("playing")], true],
			["paused", [...loading, status("playing"), { type: "pause" }], true],
			["reconnecting", [...loading, status("playing"), { type: "receiverGone", cast: 1 }], true],
			["failed (playing here)", [...loading, { type: "loadFailed", cast: 1, reason: "error" } as CastEvent], false],
		];
		for (const [label, events, remote] of states) expect(castView(run(events)).remote, label).toBe(remote);
	});
});

describe("castView", () => {
	it("no device, or a file that can't be cast: no button, nothing in the frame", () => {
		for (const s of [initialState({ key: "k", canCast: true }), initialState({ key: "k", canCast: false, devices: true })]) {
			expect(castView(s)).toEqual({ button: "hidden", label: "Cast", line: null, frame: null, menu: null, remote: false, audioNote: null });
		}
	});

	it("available: the idle button", () => {
		expect(castView(run([]))).toMatchObject({ button: "idle", label: "Cast to a device", line: null, frame: null, remote: false });
	});

	it("connecting: pulsing, one progress line, Cancel in the menu; the device once picked", () => {
		expect(castView(run(start))).toEqual({
			button: "connecting",
			label: "Connecting: cast menu",
			line: { text: "Connecting…", tail: null, kind: "progress" },
			frame: null,
			menu: { heading: "Connecting…", action: "Cancel" },
			remote: true,
			audioNote: null,
		});
		expect(castView(run(picked))).toMatchObject({ line: { text: `Connecting to ${NAME}…` }, menu: { heading: `Connecting to ${NAME}…`, action: "Cancel" } });
	});

	const frames: [string, CastEvent[], StateName, string | null, boolean][] = [
		["loading", loading, "loading", "Loading…", true],
		["playing", [...loading, status("playing")], "playing", null, false],
		["paused", [...loading, status("playing"), { type: "pause" }], "paused", "Paused", false],
		["buffering", [...loading, status("buffering")], "buffering", "Waiting for data…", true],
		["ended", [...loading, status("ended")], "ended", "Ended", false],
		["reconnecting", [...loading, status("playing"), { type: "receiverGone", cast: 1 }], "reconnecting", "Reconnecting…", true],
	];
	for (const [label, events, name, detail, spinner] of frames) {
		it(`${label}: the dark frame, "Playing on <device>", Stop casting`, () => {
			const s = run(events);
			expect(s.name).toBe(name);
			expect(castView(s)).toEqual({
				button: "casting",
				label: `Playing on ${NAME}: cast menu`,
				line: null,
				frame: { title: `Playing on ${NAME}`, detail, spinner },
				menu: { heading: `Playing on ${NAME}`, action: "Stop casting" },
				remote: true,
				audioNote: null,
			});
		});
	}

	it("a device without a name", () => {
		const s = run([...start, { type: "sessionStarted", cast: 1, device: null }]);
		expect(castView(s).frame?.title).toBe("Playing on the Chromecast");
	});

	it("disconnecting: playback is back here, no button until the session ended", () => {
		const s = run([...loading, status("playing"), { type: "stop" }]);
		expect(s.name).toBe("disconnecting");
		expect(castView(s)).toMatchObject({ button: "hidden", line: null, frame: null, remote: false });
	});

	it("error: one line saying why, ending in 'playing here'; no button meanwhile", () => {
		const s = run([...loading, status("playing"), { type: "loadFailed", cast: 1, reason: "error" }]);
		expect(castView(s)).toEqual({
			button: "hidden",
			label: "Cast",
			line: { text: `${NAME} couldn't play this video`, tail: ": playing here", kind: "error", name: NAME },
			frame: null,
			menu: null,
			remote: false,
			audioNote: null,
		});
		const ended = run([...loading, status("playing"), { type: "sessionEnded", cast: 1 }]);
		expect(castView(ended).line).toEqual({ text: "Casting ended", tail: ": playing here", kind: "info" });
	});

	it("words every error code, with and without a device name", () => {
		const codes: CastErrorCode[] = ["connect_failed", "connect_timeout", "load_failed", "unsupported", "load_timeout", "receiver_lost", "session_ended"];
		const texts = codes.map((c) => castErrorText(c, null));
		expect(texts).toEqual([
			"Couldn't connect to the Chromecast: playing here",
			"The Chromecast didn't answer: playing here",
			"The Chromecast couldn't play this video: playing here",
			"This video can't play on the Chromecast: playing here",
			"The Chromecast took too long to start: playing here",
			"Lost the connection to the Chromecast: playing here",
			"Casting ended: playing here",
		]);
		expect(castErrorText("receiver_lost", NAME)).toBe(`Lost the connection to ${NAME}: playing here`);
	});

	it("a file the receiver refused: no button for it any more", () => {
		const s = run([...loading, { type: "loadFailed", cast: 1, reason: "unsupported" }, { type: "timeout", timer: "error", id: 4 }]);
		expect(s.name).toBe("available");
		expect(castView(s).button).toBe("hidden");
		expect(castView(step(s, { type: "format", key: "other", canCast: true }).state).button).toBe("idle");
	});

	it("the audio menu while casting: a note, and no pick, when the receiver plays only the file's default track", () => {
		const cannot = run([...start, { type: "sessionStarted", cast: 1, device, audioTracks: false }, status("playing")]);
		expect(castView(cannot).audioNote).toBe(AUDIO_NOTE);
		expect(AUDIO_NOTE).toBe("Audio language is set by the file on the TV");
		expect(castView(run([...start, { type: "sessionStarted", cast: 1, device, audioTracks: true }, status("playing")])).audioNote).toBeNull();
		// Not known yet (connecting), or not casting: no note.
		expect(castView(run(start)).audioNote).toBeNull();
		expect(castView(run([...start, { type: "sessionStarted", cast: 1, device, audioTracks: false }, status("playing"), { type: "stop" }])).audioNote).toBeNull();
	});
});

describe("lineParts: only the device's name is cut (S-08)", () => {
	const failed = (code: CastErrorCode, named = true) => {
		const s = run([...loading, status("playing")]);
		return castView({ ...s, name: "error", ctx: { ...s.ctx, error: code, device: named ? s.ctx.device : null } } as CastState).line!;
	};

	it("the name first: what happened and 'playing here' follow it, whole", () => {
		expect(lineParts(failed("load_failed"))).toEqual({ lead: "", name: NAME, rest: " couldn't play this video: playing here" });
		expect(lineParts(failed("connect_timeout"))).toEqual({ lead: "", name: NAME, rest: " didn't answer: playing here" });
	});

	it("the name last: what happened before it, 'playing here' after it", () => {
		expect(lineParts(failed("receiver_lost"))).toEqual({ lead: "Lost the connection to ", name: NAME, rest: ": playing here" });
		expect(lineParts(failed("unsupported"))).toEqual({ lead: "This video can't play on ", name: NAME, rest: ": playing here" });
	});

	it("no name: the text is the part cut, the tail stays", () => {
		expect(lineParts(failed("session_ended"))).toEqual({ lead: "", name: "Casting ended", rest: ": playing here" });
		expect(lineParts(failed("load_failed", false))).toEqual({ lead: "", name: "The Chromecast couldn't play this video", rest: ": playing here" });
		expect(lineParts({ text: "Connecting…", tail: null, kind: "progress" })).toEqual({ lead: "", name: "Connecting…", rest: "" });
	});

	it("the parts put together are the line", () => {
		const line = failed("load_failed");
		const { lead, name, rest } = lineParts(line);
		expect(lead + name + rest).toBe(line.text + line.tail);
	});
});
