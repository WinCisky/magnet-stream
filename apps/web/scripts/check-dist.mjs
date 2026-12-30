import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { receiverProblems, sitePageCastProblems } from "./cast-pages.mjs";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const problems = [];
const check = (ok, what) => {
	if (!ok) problems.push(what);
};

check(existsSync(dist), "dist/ is missing: run `npm run build -w apps/web` first");
if (problems.length === 0) {
	const headersPath = `${dist}_headers`;
	check(existsSync(headersPath), "dist/_headers is missing");
	if (existsSync(headersPath)) {
		const headers = readFileSync(headersPath, "utf8");
		check(/^\/\*\s*$/m.test(headers), "_headers has no `/*` rule");
		check(/Cross-Origin-Opener-Policy:\s*same-origin/.test(headers), "_headers lacks COOP same-origin");
		check(/Cross-Origin-Embedder-Policy:\s*require-corp/.test(headers), "_headers lacks COEP require-corp");
	}
	const indexPath = `${dist}index.html`;
	check(existsSync(indexPath), "dist/index.html is missing (the site is served from the root)");
	if (existsSync(indexPath)) {
		const html = readFileSync(indexPath, "utf8");
		check(!html.includes("/magnet-watcher"), "index.html still uses the GitHub Pages base path");
		check(!/(href|src)="\/\//.test(html), "index.html has a protocol-relative asset URL (double slash)");
		check(html.includes('href="/favicon.svg"'), "index.html does not link /favicon.svg");
	}
	check(existsSync(`${dist}_astro`) && readdirSync(`${dist}_astro`).some((f) => f.endsWith(".js")), "dist/_astro has no scripts");
	check(existsSync(`${dist}libmedia`), "dist/libmedia (player codecs) is missing");
	const codecs = JSON.parse(readFileSync(new URL("./codecs.json", import.meta.url), "utf8"));
	for (const file of [...Object.keys(codecs.files), ...Object.keys(codecs.own)]) {
		const path = `${dist}libmedia/${file}`;
		const wasm = existsSync(path) && readFileSync(path).subarray(0, 4).equals(Buffer.from([0, 0x61, 0x73, 0x6d]));
		check(wasm, `dist/libmedia/${file} is missing or not wasm`);
	}
	check(existsSync(`${dist}stream-sw.js`), "dist/stream-sw.js (streaming service worker) is missing");
	check(!existsSync(`${dist}coi-sw.js`), "dist/coi-sw.js is back: isolation comes from _headers");
	const receiverPath = `${dist}receiver/index.html`;
	check(existsSync(receiverPath), "dist/receiver/index.html (the Cast receiver at /receiver/) is missing");
	if (existsSync(receiverPath)) problems.push(...receiverProblems(readFileSync(receiverPath, "utf8")));
	if (existsSync(indexPath)) problems.push(...sitePageCastProblems(readFileSync(indexPath, "utf8")));
	const hooked = existsSync(`${dist}_astro`) && readdirSync(`${dist}_astro`).filter((f) => f.endsWith(".js") && readFileSync(`${dist}_astro/${f}`, "utf8").includes("__mwCastTestAdapter"));
	check(!hooked || hooked.length === 0, `the Cast test hook is in the build (${hooked && hooked.join(", ")}): PUBLIC_CAST_TEST_HOOK must not be set for a deploy`);
}

if (problems.length > 0) {
	for (const p of problems) console.error(`FAIL ${p}`);
	process.exit(1);
}
console.log("dist ok: _headers, index.html at the root, assets");
