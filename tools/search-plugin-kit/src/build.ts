/*
 * Builds what an author copies: the kit in one file with no import, its types, and the checker in one
 * file, for those who don't have this repository.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import ts from "typescript";

const here = import.meta.dirname;

const BANNER = `// magnet-stream search plugin kit. Built from its source: don't edit.
//   import { definePlugin, magnetFor, parseSize } from "./search-plugin-kit.mjs";
//   export default definePlugin({ id, name, version, async search({ query, cursor, signal }) { … } });`;

export async function buildKit(outdir: string): Promise<void> {
	await mkdir(outdir, { recursive: true });
	const bundle = (entry: string, name: string, banner: string) =>
		build({
			entryPoints: [path.join(here, entry)],
			outfile: path.join(outdir, name),
			bundle: true,
			format: "esm",
			platform: "neutral",
			target: "es2023",
			charset: "utf8",
			banner: { js: banner },
			logLevel: "warning",
		});
	await bundle("index.ts", "search-plugin-kit.mjs", BANNER);
	await bundle("check-cli.ts", "check-plugin.mjs", "#!/usr/bin/env node\n// magnet-stream search plugin checker: node check-plugin.mjs <address> [--query <term>]");

	const source = await readFile(path.join(here, "index.ts"), "utf8");
	const types = ts.transpileDeclaration(source, { compilerOptions: { target: ts.ScriptTarget.ES2023 }, reportDiagnostics: true, fileName: "index.ts" });
	if (types.diagnostics?.length) throw new Error(ts.formatDiagnostics(types.diagnostics, { getCurrentDirectory: () => here, getCanonicalFileName: (f) => f, getNewLine: () => "\n" }));
	await writeFile(path.join(outdir, "search-plugin-kit.d.mts"), types.outputText);
}

if (process.argv[1] === import.meta.filename) {
	const outdir = path.join(here, "..", "dist");
	await buildKit(outdir);
	console.log(`Wrote search-plugin-kit.mjs, search-plugin-kit.d.mts and check-plugin.mjs in ${outdir}`);
}
