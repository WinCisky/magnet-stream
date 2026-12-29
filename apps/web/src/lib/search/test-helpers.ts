import type { Plugin } from "@magnet-stream/search-plugin";

export function plugin(name: string, fields: Partial<Plugin> = {}): Plugin {
	const origin = `https://${name.toLowerCase()}.example.org`;
	return { address: `${origin}/manifest.json`, id: `org.example.${name.toLowerCase()}`, name, version: "1.0.0", search: `${origin}/search`, resolve: `${origin}/resolve`, ...fields };
}
