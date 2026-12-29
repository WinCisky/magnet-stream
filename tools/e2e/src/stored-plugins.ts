import type { FakePlugin } from "@magnet-stream/harness";

/** Where the page keeps the plugins added (docs/storage.md). */
export const PLUGINS_KEY = "mw-search-plugins";

/** Fake plugins as the page keeps them once added, for a visit that starts with them. */
export function storedPlugins(plugins: Record<string, Pick<FakePlugin, "url" | "manifestUrl">>): string {
	const record = ([name, { url, manifestUrl }]: [string, Pick<FakePlugin, "url" | "manifestUrl">]) => ({
		schema: "magnet-stream.search-plugin/1",
		address: manifestUrl,
		id: "org.example.fake",
		name,
		version: "1.0.0",
		search: `${url}/search`,
		resolve: `${url}/resolve`,
		on: true,
	});
	return JSON.stringify({ v: 1, plugins: Object.entries(plugins).map(record) });
}
