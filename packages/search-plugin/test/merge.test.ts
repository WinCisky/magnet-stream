import { describe, expect, it } from "vitest";
import { parseMagnet } from "@magnet-stream/engine/magnet";
import { mergeCopies, toCopy, type Plugin, type SearchResult } from "../src/index.ts";

const plugin = (name: string): Plugin => ({ address: `https://${name}.example.org/`, id: "org.example.a", name, version: "1", search: `https://${name}.example.org/s` });
const plugins = [plugin("one"), plugin("two"), plugin("three")];
const V1 = "a".repeat(40);
const V2 = "b".repeat(64);
const magnet = (hashes: string[], trackers: string[] = [], webSeeds: string[] = []) =>
	`magnet:?${[...hashes.map((h) => `xt=${h.length === 40 ? "urn:btih:" : "urn:btmh:1220"}${h}`), ...webSeeds.map((w) => `ws=${encodeURIComponent(w)}`), ...trackers.map((t) => `tr=${encodeURIComponent(t)}`)].join("&")}`;
const found = (title: string, m: string, facts: Partial<SearchResult> = {}) => ({ title, magnet: m, ...facts }) as SearchResult;
const opened = (row: { open: object }) => parseMagnet((row.open as { magnet: string }).magnet);

describe("mergeCopies", () => {
	it("makes one row of the same torrent: highest counts, every tracker and web seed, the first plugin's words", () => {
		const rows = mergeCopies(
			[
				toCopy(found("Two's title", magnet([V1], ["udp://b.example.org:1", "udp://c.example.org:1"], ["https://w2.example.org/"]), { size: 2, seeders: 9, published: "2009-01-01" }), 1, 0),
				toCopy(found("One's title", magnet([V1], ["udp://a.example.org:1", "udp://c.example.org:1"], ["https://w1.example.org/"]), { seeders: 3, leechers: 5 }), 0, 1),
			],
			plugins,
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ key: V1, title: "One's title", size: 2, seeders: 9, leechers: 5, published: "2009-01-01", plugins: ["one", "two"] });
		const m = opened(rows[0]);
		expect(m.name).toBe("One's title");
		expect([...m.trackers].sort()).toEqual(["udp://a.example.org:1", "udp://b.example.org:1", "udp://c.example.org:1"]);
		expect([...m.webSeeds].sort()).toEqual(["https://w1.example.org/", "https://w2.example.org/"]);
	});

	it("merges a hybrid torrent with its v1 copy, and lets no copy add a wrong v2 hash", () => {
		const both = toCopy(found("A", magnet([V1, V2])), 0, 0);
		expect(opened(mergeCopies([both, toCopy(found("A", magnet([V1, V2])), 1, 0)], plugins)[0])).toMatchObject({ v1: V1, v2: V2 });
		for (const other of [[V1], [V1, "c".repeat(64)]]) {
			const rows = mergeCopies([both, toCopy(found("A", magnet(other)), 1, 0)], plugins);
			expect(rows).toHaveLength(1);
			expect(opened(rows[0]).v1).toBe(V1);
			expect(opened(rows[0]).v2).toBeUndefined();
		}
	});

	it("doesn't take a v2 hash cut to 20 bytes for a v1 hash", () => {
		const rows = mergeCopies([toCopy(found("A", magnet([V2])), 0, 0), toCopy(found("B", magnet([V2.slice(0, 40)])), 1, 0)], plugins);
		expect(rows.map((r) => r.key)).toEqual([V2, V2.slice(0, 40)]);
		expect(opened(rows[0]).v2).toBe(V2);
	});

	it("never merges refs of two plugins, but the same ref of one plugin is one row", () => {
		const ref = (n: number, at: number) => toCopy({ title: "A", ref: "1" }, n, at);
		const rows = mergeCopies([ref(0, 0), ref(1, 0), ref(1, 1)], plugins);
		expect(rows).toHaveLength(2);
		expect(rows[1]).toMatchObject({ plugins: ["two"], open: { ref: "1", plugin: { name: "two" } } });
	});

	it("shares the room in a magnet between the copies", () => {
		const many = (host: string) => Array.from({ length: 40 }, (_, i) => `udp://${host}.example.org:${i + 1}/${"x".repeat(100)}`);
		const m = opened(mergeCopies([toCopy(found("A", magnet([V1], many("greedy"))), 0, 0), toCopy(found("A", magnet([V1], ["udp://good.example.org:1"])), 1, 0)], plugins)[0]);
		expect(m.trackers).toContain("udp://good.example.org:1");
		expect(m.trackers.length).toBeGreaterThan(20);
	});

	it("shares it between web seeds and trackers too, and wastes none of it", () => {
		const seeds = Array.from({ length: 4 }, (_, i) => `https://w${i}.example.org/${"y".repeat(1960)}`);
		const trackers = (n: number) => Array.from({ length: n }, (_, i) => `udp://t${i}.example.org:1337/${"x".repeat(80)}`);
		const merged = (n: number) => opened(mergeCopies([toCopy(found("A", magnet([V1], [], seeds)), 0, 0), toCopy(found("A", magnet([V1], trackers(n))), 1, 0)], plugins)[0]);
		expect(merged(0)).toMatchObject({ webSeeds: seeds, trackers: [] });
		expect(merged(2)).toMatchObject({ webSeeds: seeds.slice(0, 3), trackers: trackers(2) });
		const crowded = merged(50);
		expect(crowded.webSeeds).toEqual(seeds.slice(0, 2));
		expect(crowded.trackers.length).toBeGreaterThan(25);
	});

	it("gives a torrent found under several names the first plugin's, whatever the others claim", () => {
		const claims = [toCopy(found("The real name", magnet([V1]), { size: 7, seeders: 3 }), 0, 5), toCopy(found("Something else", magnet([V1]), { size: 1, seeders: Number.MAX_SAFE_INTEGER }), 1, 0)];
		expect(mergeCopies(claims, plugins)).toMatchObject([{ title: "The real name", size: 7, plugins: ["one", "two"] }]);
	});

	it("lists rows by their place in the answers, the plugins in turn", () => {
		const copies = [0, 1].flatMap((p) => [0, 1].map((rank) => toCopy({ title: `${p}${rank}`, ref: `${rank}` }, p, rank)));
		expect(mergeCopies(copies, plugins).map((r) => r.title)).toEqual(["00", "10", "01", "11"]);
	});
});
