import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["test/**/*.test.ts"],
		exclude: ["test/integration/**", "**/node_modules/**"],
	},
	resolve: {
		alias: { "cloudflare:sockets": fileURLToPath(new URL("./test/no-sockets.ts", import.meta.url)) },
	},
});
