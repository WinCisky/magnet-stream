import { describe, expect, it } from "vitest";
import { needsRewrite, parseRoute, routeUrl, type Route } from "./route";

const BASE = "https://site.example/";
const read = (query: string) => parseRoute(new URL(`${BASE}${query}`));
const MAGNET = `magnet:?xt=urn:btih:${"a".repeat(40)}&dn=A+film&tr=udp%3A%2F%2Ftracker.example%3A80`;
const M = encodeURIComponent(MAGNET);

describe("reading the address", () => {
	it("is home with nothing, or with nothing it knows", () => {
		for (const query of ["", "?", "?x=1", "?magnet=", "?file=2", "?q="]) expect(read(query), query).toEqual({ page: "home" });
	});

	it("opens a magnet, with a file when it is a whole number", () => {
		expect(read(`?magnet=${M}`)).toStrictEqual({ page: "magnet", magnet: MAGNET });
		expect(read(`?magnet=${M}&file=0`)).toStrictEqual({ page: "magnet", magnet: MAGNET, file: 0 });
		expect(read(`?magnet=${M}&file=12`)).toStrictEqual({ page: "magnet", magnet: MAGNET, file: 12 });
		for (const file of ["", "-1", "1.5", "1e3", " 1", "x"]) expect(read(`?magnet=${M}&file=${encodeURIComponent(file)}`), file).toStrictEqual({ page: "magnet", magnet: MAGNET });
		// A value that isn't a magnet link is the lookup's to refuse.
		expect(read("?magnet=hello")).toEqual({ page: "magnet", magnet: "hello" });
	});

	it("opens the Library on the tab asked for, and on Saved for anything else", () => {
		expect(read("?library=saved")).toEqual({ page: "library", tab: "saved" });
		expect(read("?library=history")).toEqual({ page: "library", tab: "history" });
		for (const query of ["?saved", "?saved=history", "?library", "?library=", "?library=other", "?library=History"]) expect(read(query), query).toEqual({ page: "library", tab: "saved" });
		expect(read("?saved&library=history")).toEqual({ page: "library", tab: "history" });
	});

	it("opens the plugins and a search", () => {
		expect(read("?plugins")).toEqual({ page: "plugins" });
		expect(read("?plugins=anything")).toEqual({ page: "plugins" });
		expect(read("?q=night+of+the%20dead")).toEqual({ page: "search", query: "night of the dead" });
	});

	it("takes the Library first, then the plugins, then the magnet, then the search", () => {
		expect(read(`?q=x&magnet=${M}&plugins&library=history`)).toEqual({ page: "library", tab: "history" });
		expect(read("?plugins&saved")).toEqual({ page: "library", tab: "saved" });
		expect(read(`?magnet=${M}&library=history`)).toEqual({ page: "library", tab: "history" });
		expect(read(`?q=x&magnet=${M}&plugins`)).toEqual({ page: "plugins" });
		expect(read(`?q=x&magnet=${M}`)).toEqual({ page: "magnet", magnet: MAGNET });
		expect(read("?magnet=&q=x")).toEqual({ page: "search", query: "x" });
	});
});

describe("writing the address", () => {
	const routes: [Route, string][] = [
		[{ page: "home" }, ""],
		[{ page: "library", tab: "saved" }, "?library=saved"],
		[{ page: "library", tab: "history" }, "?library=history"],
		[{ page: "plugins" }, "?plugins"],
		[{ page: "magnet", magnet: "magnet:?xt=urn:btih:ab" }, "?magnet=magnet%3A%3Fxt%3Durn%3Abtih%3Aab"],
		[{ page: "magnet", magnet: "magnet:?xt=urn:btih:ab", file: 0 }, "?magnet=magnet%3A%3Fxt%3Durn%3Abtih%3Aab&file=0"],
		[{ page: "search", query: "a b&c=d" }, "?q=a+b%26c%3Dd"],
	];

	it("replaces the whole query, and what it writes is read back", () => {
		for (const [route, query] of routes) {
			const url = routeUrl(route, `${BASE}?magnet=old&file=3&saved&plugins`);
			expect(url).toBe(`${BASE}${query}`);
			expect(parseRoute(new URL(url))).toEqual(route);
		}
	});

	it("keeps the path and the fragment", () => {
		expect(routeUrl({ page: "home" }, "http://localhost:4321/app/?q=1#top")).toBe("http://localhost:4321/app/#top");
	});
});

describe("an old or bad Library address", () => {
	const rewrites = (query: string) => {
		const url = new URL(`${BASE}${query}`);
		return needsRewrite(url, parseRoute(url));
	};

	it("is replaced by the tab shown", () => {
		for (const query of ["?saved", "?library=", "?library=other"]) expect(rewrites(query), query).toBe(true);
		for (const query of ["?library=saved", "?library=history", "?library=saved&magnet=x", "?plugins", ""]) expect(rewrites(query), query).toBe(false);
	});
});
