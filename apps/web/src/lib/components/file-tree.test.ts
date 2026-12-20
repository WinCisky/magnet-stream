import { render } from "svelte/server";
import { describe, expect, it } from "vitest";
import FileTree from "./file-tree.svelte";
import { badgeVariants } from "./ui/badge/index.js";
import { LIST_CLASS } from "./list-row.svelte";

function listing(paths: string[]) {
	return paths.map((path, index) => ({ file: { path, size: 1024 * (index + 1), offset: 0 }, index }));
}

const onSelect = () => {};

describe("FileTree", () => {
	it("is a list of ListRows: folders expanded, files with their size, the current file marked", () => {
		const files = listing(["Show/E1.mkv", "Show/E2.mkv", "intro.mp4"]);
		const saved = new Map([
			[1, { savedBytes: 512, size: 2048, complete: false }],
			[2, { savedBytes: 3072, size: 3072, complete: true }],
		]);
		const { body } = render(FileTree, { props: { files, onSelect, current: 0, saved } });
		expect(body).toContain(`class="${LIST_CLASS}"`);
		expect(body).toContain('aria-expanded="true"');
		expect(body).toContain("2 videos · 3.00 KB");
		expect(body.match(/aria-current="true"/g)).toHaveLength(1);
		const current = body.split('data-slot="badge"').find((part) => /^[^<]*"><!---->Current/.test(part));
		expect(badgeVariants({ variant: "outline" })).toContain("border-border text-foreground");
		expect(current).toContain("border-border text-foreground");
		expect(current).not.toContain("border-dashed");
		expect(body).toContain("Partial · 25 %");
		expect(body).toContain("Saved");
		expect(body).toContain("Expand all");
		expect(body).toContain("Collapse all");
	});

	it("shows the filter from 8 videos, as a search box with its icon", () => {
		const few = render(FileTree, { props: { files: listing(["a.mkv", "b.mkv"]), onSelect } }).body;
		expect(few).not.toContain('role="searchbox"');
		const many = render(FileTree, { props: { files: listing([..."abcdefgh"].map((c) => `${c}.mkv`)), onSelect } }).body;
		expect(many).toContain('role="searchbox"');
		expect(many).toContain('type="text"');
		expect(many).toContain('aria-label="Filter videos by name"');
		expect(many).toContain('placeholder="Filter 8 videos"');
		expect(many).toContain("lucide-search");
	});
});
