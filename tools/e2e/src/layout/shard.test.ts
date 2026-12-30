import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { takeShard } from "./shard.ts";

const items = [..."abcdefg"];

describe("takeShard", () => {
	it("gives every item to exactly one part", () => {
		for (const n of [1, 2, 3, 9]) {
			const parts = Array.from({ length: n }, (_, i) => takeShard(items, `${i + 1}/${n}`));
			expect(parts.flat().sort()).toEqual(items);
		}
	});

	it("refuses anything but k/n", () => {
		for (const bad of ["", "2", "0/2", "3/2", "1/0", "1/2/3", "a/b", "-1/2"]) expect(() => takeShard(items, bad), bad).toThrow("--shard");
	});
});

describe("the CI's layout jobs", () => {
	const root = new URL("../../../../", import.meta.url);
	const scripts = (JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as { scripts: Record<string, string> }).scripts;
	const workflow = readFileSync(new URL(".github/workflows/ci.yml", root), "utf8");
	const groups = [...workflow.matchAll(/- group: (\S+)/g)].map((m) => m[1]);

	it("cover every part once", () => {
		const shards = groups.map((g) => / --shard (\S+)/.exec(scripts[`e2e:${g}`] ?? "")?.[1]).filter((s) => s !== undefined);
		expect(shards.length).toBeGreaterThan(0);
		expect(shards.sort()).toEqual(shards.map((_, i) => `${i + 1}/${shards.length}`));
	});

	it("and the others run every suite that `npm run e2e` runs", () => {
		const suites = (script: string): string[] =>
			script.split(" && ").flatMap((c) => {
				const own = /^npm run (\S+)$/.exec(c)?.[1];
				return own ? suites(scripts[own]) : [c.replace(/ -- --shard \S+$/, "")];
			});
		expect([...new Set(groups.flatMap((g) => suites(`npm run e2e:${g}`)))].sort()).toEqual(suites(scripts.e2e).sort());
	});
});
