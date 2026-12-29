/** What the page's address asks for, and the address of what is shown. */

export type LibraryTab = "saved" | "history";

export type Route =
	| { page: "home" }
	| { page: "library"; tab: LibraryTab }
	| { page: "plugins" }
	| { page: "magnet"; magnet: string; file?: number }
	| { page: "search"; query: string };

/** An address that asks for several gets the first of: library, plugins, magnet, search. */
export function parseRoute(url: URL): Route {
	const params = url.searchParams;
	const library = params.get("library");
	// `?saved` is the Library's old address.
	if (library !== null || params.has("saved")) return { page: "library", tab: library === "history" ? "history" : "saved" };
	if (params.has("plugins")) return { page: "plugins" };
	const magnet = params.get("magnet");
	if (magnet) {
		const file = params.get("file");
		return file !== null && /^\d+$/.test(file) ? { page: "magnet", magnet, file: Number(file) } : { page: "magnet", magnet };
	}
	const query = params.get("q");
	return query ? { page: "search", query } : { page: "home" };
}

/** `current` gives everything but the query, which is replaced. */
export function routeUrl(route: Route, current: string): string {
	const url = new URL(current);
	url.search = "";
	switch (route.page) {
		case "library":
			url.searchParams.set("library", route.tab);
			break;
		case "plugins":
			// searchParams would write "?plugins=".
			url.search = "?plugins";
			break;
		case "magnet":
			url.searchParams.set("magnet", route.magnet);
			if (route.file !== undefined) url.searchParams.set("file", String(route.file));
			break;
		case "search":
			url.searchParams.set("q", route.query);
			break;
	}
	return url.href;
}

/** Whether the Library was opened by its old address or with an unknown tab, to be replaced by the tab shown. */
export function needsRewrite(url: URL, route: Route): boolean {
	return route.page === "library" && url.searchParams.get("library") !== route.tab;
}
