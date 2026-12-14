// player.ts `unclampRate` relies on how the installed libmedia handles the
// playback rate: it fails here, not silently in the player, if an upgrade
// changes that.

import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function avplayerSource(): string {
	for (let dir = new URL("./", import.meta.url); ; dir = new URL("../", dir)) {
		const file = new URL("node_modules/@libmedia/avplayer/dist/esm/avplayer.js", dir);
		if (existsSync(file)) return readFileSync(file, "utf8");
		if (dir.pathname === "/") throw new Error("@libmedia/avplayer is not installed (run npm ci)");
	}
}

describe("libmedia's playback rate", () => {
	const code = avplayerSource();
	const method = /setPlaybackRate\((\w+)\)\{(.*?)\}getPlaybackRate\(\)\{return this\.playRate\}/s.exec(code);

	it("is a `playRate` field, set in the constructor and in setPlaybackRate only", () => {
		expect(method).not.toBeNull();
		expect(code.match(/this\.playRate=/g)).toHaveLength(2);
		expect(code).toContain('(0,r.A)(this,"playRate",void 0)');
		expect(code).toContain("this.playRate=1,");
	});

	it("is clamped by setPlaybackRate, then read back from the field for every pipeline", () => {
		const [, arg, body] = method!;
		const clamp = `this.playRate=(0,C.A)(${arg},.5,2)`;
		expect(body).toContain(clamp);
		// After the clamp, only the field is passed on.
		const after = body.slice(body.indexOf(clamp) + clamp.length);
		expect(after).not.toMatch(new RegExp(`[^\\w.]${arg}[^\\w]`));
		for (const call of ["setPlayRate(this.taskId,this.playRate)", "playbackRate=this.playRate", "setPlayTempo(this.taskId,this.playRate)"]) {
			expect(body).toContain(call);
		}
		// Pipelines started later (play, seek, track switch) read it too.
		expect(code.split("setPlayTempo(this.taskId,this.playRate)").length).toBeGreaterThan(2);
		expect(code.split("VideoRenderThread.setPlayRate(this.taskId,this.playRate)").length).toBeGreaterThan(1);
		expect(code.split("MSEThread.setPlayRate(this.taskId,this.playRate)").length).toBeGreaterThan(1);
	});
});
