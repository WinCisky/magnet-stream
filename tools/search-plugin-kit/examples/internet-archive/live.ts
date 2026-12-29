/* By hand, never in the tests: serves the plugin here and runs the checker on it, against the live archive.org. */
import { check } from "../../src/check.ts";
import { serve } from "../../src/index.ts";
import plugin from "./plugin.ts";

const running = await serve(plugin, { port: 0 });
try {
	const failures = await check(`${running.url}/manifest.json`, { query: process.argv[2] ?? "night of the living dead", print: (line) => console.log(line) });
	process.exitCode = failures === 0 ? 0 : 1;
} finally {
	await running.close();
}
