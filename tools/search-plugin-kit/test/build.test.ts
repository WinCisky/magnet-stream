import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import ts from "typescript";
import { buildKit } from "../src/build.ts";

let dir: string;
beforeAll(async () => {
	dir = await mkdtemp(path.join(tmpdir(), "search-plugin-kit-"));
	await buildKit(dir);
}, 60_000);
afterAll(() => rm(dir, { recursive: true, force: true }));

const run = promisify(execFile);

describe("the files an author copies", () => {
	it("have no import", async () => {
		for (const name of ["search-plugin-kit.mjs", "search-plugin-kit.d.mts", "check-plugin.mjs"]) {
			const text = await readFile(path.join(dir, name), "utf8");
			expect(text, name).not.toMatch(/^\s*(import|export)\b[^\n]*\bfrom\s|^\s*import\s*["']|\bimport\s*\(|\brequire\s*\(/m);
		}
	});

	it("serve a plugin that the checker passes, with Node alone and nothing else around", async () => {
		await writeFile(
			path.join(dir, "plugin.mjs"),
			`import { definePlugin, magnetFor, parseSize, serve } from "./search-plugin-kit.mjs";
const plugin = definePlugin({
	id: "org.example.copy",
	name: "Copy",
	version: "1",
	search: ({ query }) => ({
		results: query === "big buck bunny" ? [{ title: "A film", magnet: magnetFor("1".repeat(40), "A film", ["udp://tracker.example.org:1337"]), size: parseSize("1.4 GB"), seeders: 1 }] : [],
	}),
});
console.log((await serve(plugin, { port: 0 })).url);
`,
		);
		// A process of its own: vitest would resolve and transform what Node alone must load.
		const server = spawn(process.execPath, [path.join(dir, "plugin.mjs")], { cwd: dir, stdio: ["ignore", "pipe", "inherit"] });
		try {
			const url = await new Promise<string>((done, failed) => {
				server.stdout.once("data", (chunk: Buffer) => done(chunk.toString().trim()));
				server.once("exit", (code) => failed(new Error(`the plugin exited with ${code}`)));
			});
			const { stdout } = await run(process.execPath, [path.join(dir, "check-plugin.mjs"), `${url}/manifest.json`], { cwd: dir });
			expect(stdout).toContain('ok    search "big buck bunny": 1 result');
			expect(stdout).toContain("Passed.");
			const failed = run(process.execPath, [path.join(dir, "check-plugin.mjs"), `${url}/nope`], { cwd: dir });
			await expect(failed).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining("FAIL") });
		} finally {
			server.kill();
		}
	}, 30_000);

	it("give a TypeScript author the types", async () => {
		const file = path.join(dir, "typed.mts");
		await writeFile(
			file,
			`import { definePlugin, magnetFor, parseSize, rateLimited } from "./search-plugin-kit.mjs";
export default definePlugin({
	id: "org.example.typed",
	name: "Typed",
	version: "1",
	async search({ query, cursor, signal }) {
		if (signal.aborted) throw rateLimited(1);
		return { results: [{ title: query, magnet: magnetFor("", query), size: parseSize(cursor ?? "") }] };
	},
});
// @ts-expect-error a number is not a title
definePlugin({ id: "abc", name: "n", version: "1", search: () => ({ results: [{ title: 1 }] }) });
`,
		);
		const program = ts.createProgram([file], { strict: true, noEmit: true, module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2023, lib: ["lib.es2023.d.ts", "lib.dom.d.ts"], types: [] });
		expect(ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);
	}, 30_000);
});
