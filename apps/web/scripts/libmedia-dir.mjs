import { existsSync } from "node:fs";

export function libmediaDir() {
	for (let dir = new URL("../", import.meta.url); ; dir = new URL("../", dir)) {
		const candidate = new URL("node_modules/@libmedia/avplayer/", dir);
		if (existsSync(new URL("package.json", candidate))) return candidate;
		if (dir.pathname === "/") throw new Error("@libmedia/avplayer is not installed (run npm ci)");
	}
}
