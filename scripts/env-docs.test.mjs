// node --test scripts/env-docs.test.mjs (root `npm test`, hence `npm run verify`).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkEnvDocs, codeVars, documentedVars, exampleVars, jsEnvReads, rustEnvVars } from "./env-docs.mjs";

test("every environment variable the code reads is documented (docs/operations.md, VPS env example)", () => {
	const { problems } = checkEnvDocs();
	assert.deepEqual(problems, [], `\n${problems.join("\n")}`);
});

test("a variable missing from the doc or the example, and a stale row, are named", () => {
	const root = mkdtempSync(join(tmpdir(), "env-docs-"));
	try {
		const files = {
			"services/seeders/src/config.rs": `fn env_u(key: &str) -> u64 { std::env::var(key).ok().and_then(|v| v.parse().ok()).unwrap_or(1) }\npub fn load() { let _ = (env_u("VPS_DOCUMENTED"), env_u("VPS_NEW")); }\n`,
			"apps/gateway/src/index.ts": `export interface Env { GW_NEW?: string; TUNNEL: DurableObjectNamespace }\n`,
			"apps/gateway/wrangler.jsonc": `{ "vars": {} }\n`,
			"apps/web/src/a.ts": `export const x = import.meta.env.PUBLIC_NEW;\n`,
			".github/workflows/deploy.yml": "env:\n  T: ${{ secrets.DEPLOY_NEW }}\n",
			"tools/x/src/a.ts": `export const y = process.env.TOOL_NEW;\n`,
			"services/seeders/deploy/magnet-stream.env.example": "VPS_DOCUMENTED=1\n# OLD_ONE=2\n",
			"docs/operations.md": [
				"## Environment variables",
				...["Cloudflare gateway", "Site build", "Deploy workflow", "Tests and local tools"].map((t) => `### ${t}\n\n| Variable | Purpose | Default | Secret |\n|---|---|---|---|\n`),
				"### VPS service\n\n| Variable | Purpose | Default | Secret |\n|---|---|---|---|\n| `VPS_DOCUMENTED` | x | 1 | no |\n| `GONE` | x | 1 | no |\n",
			].join("\n"),
		};
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), text);
		}
		const { problems } = checkEnvDocs(root);
		const expected = [
			/^VPS_NEW \(read at services\/seeders\/src\/config\.rs:2\) is missing from docs\/operations\.md › Environment variables › VPS service$/,
			/^GW_NEW \(read at .*\) is missing from .* › Cloudflare gateway$/,
			/^PUBLIC_NEW \(read at .*\) is missing from .* › Site build$/,
			/^DEPLOY_NEW \(read at .*\) is missing from .* › Deploy workflow$/,
			/^TOOL_NEW \(read at .*\) is missing from .* › Tests and local tools$/,
			/GONE is documented under VPS service but nothing reads it/,
			/^VPS_NEW \(read at .*\) is missing from services\/seeders\/deploy\/magnet-stream\.env\.example$/,
			/magnet-stream\.env\.example: OLD_ONE is not read by the service/,
		];
		for (const re of expected) assert.ok(problems.some((p) => re.test(p)), `no problem matches ${re}:\n${problems.join("\n")}`);
		assert.equal(problems.length, expected.length, problems.join("\n"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the extraction finds the variables of every component", () => {
	const { vars, problems } = codeVars();
	assert.deepEqual(problems, []);
	const expect = {
		vps: ["BIND_ADDR", "ALLOWED_ORIGINS", "DEFAULT_TRACKERS", "DHT_BOOTSTRAP", "CLIENT_IP_HEADER", "METADATA_CACHE_MB", "TUNNEL_INBOUND_ADDR", "TUNNEL_ANNOUNCE_DHT", "TUNNEL_SESSION_TIMEOUT_S", "RUST_LOG"],
		gateway: ["ALLOWED_ORIGINS", "ALLOW_PRIVATE_PEERS", "TUNNEL_FAILED_CONNECT_HOLD_MS", "TUNNEL_UPGRADES_PER_MINUTE"],
		site: ["PUBLIC_WORKER_URL", "PUBLIC_DEFAULT_GATEWAY", "PUBLIC_WEBRTC_ICE_SERVERS", "PUBLIC_LOOKUP_CAP_SECONDS", "SITE_URL"],
		deploy: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "PAGES_PROJECT", "SITE_URL"],
		tools: ["E2E_GATEWAY", "REQUIRE_BROWSER_E2E", "REQUIRE_INTEROP_E2E"],
	};
	for (const [component, names] of Object.entries(expect)) {
		for (const name of names) assert.ok(vars[component].has(name), `${component}: ${name} not found`);
	}
	// Bindings and Vite built-ins are not variables.
	assert.ok(!vars.gateway.has("TUNNEL") && !vars.gateway.has("UPGRADE_LIMITER"));
	assert.ok(!vars.site.has("BASE_URL"));
	assert.ok(vars.vps.size >= 50, `only ${vars.vps.size} VPS variables found`);
});

test("Rust: helpers are followed, comments, strings and test code are not reads", () => {
	const src = `
use std::env;
// env_parse("IN_A_COMMENT", 1)
/* env::var("IN_A_BLOCK") /* nested */ */
const URL: &str = "udp://tracker.example:1337/announce"; // not a comment start
fn env_parse<T: std::str::FromStr>(key: &str, default: T) -> T {
    match env::var(key) { Ok(raw) => raw.parse().unwrap_or(default), Err(_) => default }
}
fn env_secs(name: &str, d: u64) -> u64 { env_parse(name, d) }
fn not_a_helper(key: &str) -> usize { key.len() }
fn lifetimes<'a>(x: &'a str) -> char { let _ = x; 'x' }
pub fn load() {
    let a = env_secs("A_SECS", 3);
    let b: u16 = env_parse("B_PORT", 1);
    let c = std::env::var("C_FLAG").is_ok();
    let d = env::var_os("D_RAW");
    let e = not_a_helper("NOT_ENV");
    let f = tracing_subscriber::EnvFilter::try_from_default_env();
    let s = r#"env::var("IN_A_RAW_STRING")"#;
}
#[cfg(test)]
mod tests {
    #[test]
    fn t() { super::env_parse("TEST_ONLY", 1u8); }
}
`;
	const { vars, helpers, problems } = rustEnvVars([{ file: "x.rs", src }]);
	assert.deepEqual([...vars.keys()].sort(), ["A_SECS", "B_PORT", "C_FLAG", "D_RAW", "RUST_LOG"]);
	assert.deepEqual([...helpers].sort(), ["env_parse", "env_secs"]);
	assert.deepEqual(problems, []);
	// A read whose name is computed cannot be checked: it is reported.
	const dynamic = rustEnvVars([{ file: "y.rs", src: `fn f(prefix: String) { let _ = std::env::var(format!("{prefix}_X")); }` }]);
	assert.equal(dynamic.problems.length, 1);
	assert.match(dynamic.problems[0], /y\.rs:1: environment read whose name is not a literal/);
});

test("JS: property, element and destructuring reads of env objects", () => {
	const text = `
const a = process.env.ALPHA;
const b = process.env["BETA"];
const { GAMMA, other: DELTA_ALIAS } = process.env;
const c = import.meta.env.PUBLIC_C;
const d = config.env.PUBLIC_D;
const e = obj.environment.NOT_ENV;
`;
	assert.deepEqual([...jsEnvReads("x.mjs", text).keys()], ["ALPHA", "BETA", "GAMMA", "PUBLIC_C", "PUBLIC_D"]);
	assert.deepEqual([...jsEnvReads("x.mjs", text, "process").keys()], ["ALPHA", "BETA", "GAMMA"]);
	assert.deepEqual([...jsEnvReads("x.mjs", text, "import.meta").keys()], ["PUBLIC_C"]);
});

test("doc tables: rows per section, required columns, empty cells", () => {
	const md = `
# Ops
## Environment variables
### VPS service
| Variable | Purpose | Default | Secret |
|---|---|---|---|
| \`BIND_ADDR\` | listen address | \`0.0.0.0:8080\` | no |
| \`A\`, \`B\` | two at once | 1 | no |
| \`EMPTY\` | | 1 | no |
### Site build
| Variable | Default |
|---|---|
| \`PUBLIC_X\` | 1 |
## Next
| \`OUTSIDE\` | x | y | z |
`;
	const { sections, problems } = documentedVars(md);
	assert.deepEqual([...sections.get("VPS service").keys()], ["BIND_ADDR", "A", "B", "EMPTY"]);
	assert.ok(![...sections.values()].some((s) => s.has("OUTSIDE")));
	assert.equal(problems.length, 2);
	assert.match(problems[0], /EMPTY has an empty cell/);
	assert.match(problems[1], /lacks the column\(s\) purpose, secret/);
	assert.match(documentedVars("# nothing").problems[0], /no "## Environment variables" section/);
});

test("env example: set and commented-out variables", () => {
	assert.deepEqual([...exampleVars("A=1\n# B=2\n#C=\n# not a var: D\n  E=x\n")], ["A", "B", "C", "E"]);
});
