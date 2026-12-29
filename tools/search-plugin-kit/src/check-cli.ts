import { DEFAULT_QUERY, check } from "./check.ts";

const USAGE = `Usage: check-plugin <address of a manifest.json or of a list> [--query <term>]
The term defaults to "${DEFAULT_QUERY}". Exit code: 0 passed, 1 something failed.`;

const args = process.argv.slice(2);
const at = args.indexOf("--query");
const query = at < 0 ? undefined : args.splice(at, 2)[1];
if (args.length !== 1 || args[0].startsWith("-") || (at >= 0 && query === undefined)) {
	console.error(USAGE);
	process.exitCode = 2;
} else {
	process.exitCode = (await check(args[0], { query, print: (line) => console.log(line) })) === 0 ? 0 : 1;
}
