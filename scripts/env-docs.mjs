#!/usr/bin/env node
// Every environment variable the code reads must be documented in
// docs/operations.md › Environment variables (M5-04), in the table of its
// component, with purpose, default and whether it is secret; every variable
// of the VPS service must also appear in its env example
// (services/seeders/deploy/magnet-stream.env.example). Rows and example
// lines for variables nothing reads any more fail too.
//
// The variables are extracted from the real config code, not from a list:
//   - VPS service (Rust, services/seeders/src): calls of `env::var`/`var_os`
//     and of every helper that hands its `key: &str` argument to one of them
//     (found by following the helpers, so a new `env_xxx` helper is picked
//     up); `EnvFilter::*_default_env` is RUST_LOG. `#[cfg(test)]` code is
//     skipped, and a read whose name is not a literal fails the check.
//   - Cloudflare gateway (apps/gateway/src): the string members of the
//     `*Env` interfaces, `env.X` reads, and wrangler.jsonc `vars`.
//   - Site build (apps/web): `import.meta.env.X` (Vite/Astro built-ins
//     aside), the `ImportMetaEnv` interface, `process.env.X` and `env.X`
//     reads of the build config.
//   - Deploy workflow (.github/workflows): `${{ vars.X }}`, `${{ secrets.X }}`
//     (a site build variable passed through needs only its Site build row).
//   - Tests and local tools (tools/*/src, scripts, apps/*/scripts):
//     `process.env.X` reads; documented in any table.
//
// Usage: node scripts/env-docs.mjs  (exit 1 and the list of problems)

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DOC = "docs/operations.md";
export const VPS_ENV_EXAMPLE = "services/seeders/deploy/magnet-stream.env.example";

const NAME = /^[A-Z][A-Z0-9_]*$/;
/** Set by Vite/Astro themselves, not by the deployer. */
const VITE_BUILTINS = new Set(["BASE_URL", "MODE", "DEV", "PROD", "SSR", "SITE", "ASSETS_PREFIX"]);
/** Set by the OS or by GitHub Actions, never by us. */
const PLATFORM = new Set(["PATH", "HOME", "CI", "GITHUB_SHA"]);

/** The components and the `###` heading (prefix) of their table in the doc. */
export const COMPONENTS = {
	gateway: "Cloudflare gateway",
	vps: "VPS service",
	site: "Site build",
	deploy: "Deploy workflow",
	tools: "Tests and local tools",
};

// ---------------------------------------------------------------- files

const SKIP_DIRS = new Set(["node_modules", "dist", ".astro", ".wrangler", "target", "public"]);

function walk(dir, accept, out = []) {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const e of entries) {
		const path = join(dir, e.name);
		if (e.isDirectory()) {
			if (!SKIP_DIRS.has(e.name)) walk(path, accept, out);
		} else if (accept(path)) out.push(path);
	}
	return out.sort();
}

const isTestFile = (p) => /\.test\.[cm]?[jt]s$/.test(p) || /[\\/]test[\\/]/.test(p);
const read = (p) => readFileSync(p, "utf8");

/** A read found in the code: where, for the report. */
function add(map, name, where) {
	if (!map.has(name)) map.set(name, where);
}

// ---------------------------------------------------------------- Rust

/**
 * A small Rust lexer: identifiers, string literals (normal, raw, byte) and
 * punctuation, without comments. Lifetimes are dropped; char literals become
 * punctuation. Enough to find calls and `#[cfg(test)]` items.
 */
export function lexRust(src) {
	const tokens = [];
	let i = 0;
	let line = 1;
	const n = src.length;
	while (i < n) {
		const c = src[i];
		if (c === "\n") {
			line++;
			i++;
		} else if (/\s/.test(c)) {
			i++;
		} else if (c === "/" && src[i + 1] === "/") {
			while (i < n && src[i] !== "\n") i++;
		} else if (c === "/" && src[i + 1] === "*") {
			let depth = 1;
			i += 2;
			while (i < n && depth > 0) {
				if (src[i] === "/" && src[i + 1] === "*") {
					depth++;
					i += 2;
				} else if (src[i] === "*" && src[i + 1] === "/") {
					depth--;
					i += 2;
				} else {
					if (src[i] === "\n") line++;
					i++;
				}
			}
		} else if ((c === "r" || (c === "b" && src[i + 1] === "r")) && /^b?r#*"/.test(src.slice(i, i + 260))) {
			const m = /^b?r(#*)"/.exec(src.slice(i, i + 260));
			const close = '"' + m[1];
			const start = i + m[0].length;
			const end = src.indexOf(close, start);
			const value = src.slice(start, end < 0 ? n : end);
			tokens.push({ kind: "str", value, line });
			line += value.split("\n").length - 1;
			i = end < 0 ? n : end + close.length;
		} else if (c === '"' || (c === "b" && src[i + 1] === '"')) {
			let j = c === "b" ? i + 2 : i + 1;
			let value = "";
			while (j < n && src[j] !== '"') {
				if (src[j] === "\\") {
					value += src[j + 1];
					j += 2;
				} else {
					value += src[j];
					j++;
				}
			}
			tokens.push({ kind: "str", value, line });
			line += value.split("\n").length - 1;
			i = j + 1;
		} else if (c === "'") {
			// Char literal ('a', '\n', '\u{1F600}') or a lifetime ('a, 'static).
			if (src[i + 1] === "\\") {
				const end = src.indexOf("'", i + 2);
				i = end < 0 ? n : end + 1;
				tokens.push({ kind: "punct", value: "'", line });
			} else if (src[i + 2] === "'") {
				i += 3;
				tokens.push({ kind: "punct", value: "'", line });
			} else {
				i++;
				while (i < n && /\w/.test(src[i])) i++;
			}
		} else if (/[A-Za-z_]/.test(c)) {
			let j = i + 1;
			while (j < n && /\w/.test(src[j])) j++;
			tokens.push({ kind: "ident", value: src.slice(i, j), line });
			i = j;
		} else if (/\d/.test(c)) {
			let j = i + 1;
			while (j < n && /[\w.]/.test(src[j]) && !(src[j] === "." && src[j + 1] === ".")) j++;
			tokens.push({ kind: "num", value: src.slice(i, j), line });
			i = j;
		} else if (c === ":" && src[i + 1] === ":") {
			tokens.push({ kind: "punct", value: "::", line });
			i += 2;
		} else {
			tokens.push({ kind: "punct", value: c, line });
			i++;
		}
	}
	return tokens;
}

const is = (t, value) => t !== undefined && t.value === value && t.kind !== "str";

/** Index just past the brace block that starts at `open` (a `{` token). */
function blockEnd(tokens, open) {
	let depth = 0;
	for (let k = open; k < tokens.length; k++) {
		if (is(tokens[k], "{")) depth++;
		else if (is(tokens[k], "}") && --depth === 0) return k + 1;
	}
	return tokens.length;
}

/**
 * Drop `#[cfg(test)]` items. Returns the remaining tokens and the names of
 * out-of-line test modules (`#[cfg(test)] mod foo;`), whose files are skipped.
 */
export function stripTestItems(tokens) {
	const out = [];
	const testModules = [];
	for (let k = 0; k < tokens.length; k++) {
		const cfgTest =
			is(tokens[k], "#") && is(tokens[k + 1], "[") && is(tokens[k + 2], "cfg") && is(tokens[k + 3], "(") && is(tokens[k + 4], "test") && is(tokens[k + 5], ")") && is(tokens[k + 6], "]");
		if (!cfgTest) {
			out.push(tokens[k]);
			continue;
		}
		// Skip the attribute, then the item: up to its `;` or its `{ … }`.
		let j = k + 7;
		while (j < tokens.length && is(tokens[j], "#")) {
			// Further attributes on the same item.
			let depth = 0;
			for (j = j + 1; j < tokens.length; j++) {
				if (is(tokens[j], "[")) depth++;
				else if (is(tokens[j], "]") && --depth === 0) break;
			}
			j++;
		}
		if (is(tokens[j], "mod") && tokens[j + 1]?.kind === "ident" && is(tokens[j + 2], ";")) testModules.push(tokens[j + 1].value);
		while (j < tokens.length && !is(tokens[j], ";") && !is(tokens[j], "{")) j++;
		k = is(tokens[j], "{") ? blockEnd(tokens, j) - 1 : j;
	}
	return { tokens: out, testModules };
}

const READ_FNS = new Set(["var", "var_os"]);

/**
 * Environment variables read by Rust sources: `[{ file, src }]`. Returns the
 * names (with where they are read), the helpers found and the reads whose
 * name is not a literal outside a helper (problems).
 */
export function rustEnvVars(sources) {
	const files = sources.map(({ file, src }) => ({ file, tokens: stripTestItems(lexRust(src)).tokens }));
	// 1. Functions taking a `name: &str` parameter, with their body.
	const fns = [];
	for (const { file, tokens } of files) {
		for (let k = 0; k < tokens.length; k++) {
			if (!is(tokens[k], "fn") || tokens[k + 1]?.kind !== "ident") continue;
			let j = k + 2;
			if (is(tokens[j], "<")) while (j < tokens.length && !is(tokens[j], "(")) j++;
			if (!is(tokens[j], "(") || tokens[j + 1]?.kind !== "ident" || !is(tokens[j + 2], ":") || !is(tokens[j + 3], "&") || !is(tokens[j + 4], "str")) continue;
			const param = tokens[j + 1].value;
			let b = j;
			while (b < tokens.length && !is(tokens[b], "{") && !is(tokens[b], ";")) b++;
			if (!is(tokens[b], "{")) continue;
			fns.push({ name: tokens[k + 1].value, param, file, tokens, start: b, end: blockEnd(tokens, b) });
		}
	}
	// 2. Helpers: functions that pass their parameter first to env::var or to a helper (fixpoint).
	const helpers = new Set();
	const callsWithParam = (fn, targets) => {
		for (let k = fn.start; k < fn.end; k++) {
			const t = fn.tokens[k];
			if (t.kind === "ident" && targets(t.value, fn.tokens, k) && is(fn.tokens[k + 1], "(") && fn.tokens[k + 2]?.kind === "ident" && fn.tokens[k + 2].value === fn.param) return true;
		}
		return false;
	};
	const isRead = (name, tokens, k) => READ_FNS.has(name) && is(tokens[k - 1], "::") && tokens[k - 2]?.value === "env";
	for (let changed = true; changed; ) {
		changed = false;
		for (const fn of fns) {
			if (helpers.has(fn.name)) continue;
			if (callsWithParam(fn, (name, tokens, k) => isRead(name, tokens, k) || (helpers.has(name) && !is(tokens[k - 1], ".")))) {
				helpers.add(fn.name);
				changed = true;
			}
		}
	}
	// 3. Every call of a read or a helper: a literal name, or a problem.
	const vars = new Map();
	const problems = [];
	for (const { file, tokens } of files) {
		const inHelper = (k) => fns.some((fn) => fn.tokens === tokens && helpers.has(fn.name) && k > fn.start && k < fn.end);
		for (let k = 0; k < tokens.length; k++) {
			const t = tokens[k];
			if (t.kind !== "ident") continue;
			if ((t.value === "try_from_default_env" || t.value === "from_default_env") && is(tokens[k - 1], "::") && tokens[k - 2]?.value === "EnvFilter") {
				add(vars, "RUST_LOG", `${file}:${t.line}`);
				continue;
			}
			const call = (isRead(t.value, tokens, k) || (helpers.has(t.value) && !is(tokens[k - 1], ".") && !is(tokens[k - 1], "fn"))) && is(tokens[k + 1], "(");
			if (!call) continue;
			const arg = tokens[k + 2];
			if (arg?.kind === "str" && NAME.test(arg.value)) add(vars, arg.value, `${file}:${t.line}`);
			else if (!inHelper(k)) problems.push(`${file}:${t.line}: environment read whose name is not a literal (${t.value}(…)): the check cannot see which variable it is`);
		}
	}
	return { vars, helpers, problems };
}

/** The Rust sources of a crate, without out-of-line `#[cfg(test)]` modules. */
export function crateSources(srcDir, root = ROOT) {
	const files = walk(srcDir, (p) => p.endsWith(".rs"));
	const testFiles = new Set();
	for (const file of files) {
		for (const name of stripTestItems(lexRust(read(file))).testModules) {
			testFiles.add(join(dirname(file), `${name}.rs`));
			testFiles.add(join(dirname(file), name, "mod.rs"));
		}
	}
	return files.filter((f) => !testFiles.has(f)).map((file) => ({ file: relative(root, file), src: read(file) }));
}

// ---------------------------------------------------------------- TypeScript / JavaScript

function parse(file, text) {
	const kind = file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS;
	return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
}

/** Whether `expr` is an environment object: `process.env`, `import.meta.env`, `env`, `x.env`, `this.env`. */
function isEnvObject(expr) {
	if (ts.isIdentifier(expr)) return expr.text === "env";
	if (ts.isPropertyAccessExpression(expr)) return expr.name.text === "env";
	return false;
}

/**
 * Environment reads in a TS/JS source: `<env>.X`, `<env>["X"]` and
 * `const { X } = <env>`, where `<env>` is an environment object. With
 * `only`, just one kind: "process" (process.env), "import.meta" (import.meta.env).
 */
export function jsEnvReads(file, text, only, root = ROOT) {
	const sf = parse(file, text);
	const out = new Map();
	const kindOk = (expr) => {
		if (!isEnvObject(expr)) return false;
		if (only === undefined) return true;
		const t = expr.getText(sf);
		return only === "process" ? t === "process.env" : t === "import.meta.env";
	};
	const where = (node) => `${relative(root, file)}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`;
	const visit = (node) => {
		if (ts.isPropertyAccessExpression(node) && kindOk(node.expression) && NAME.test(node.name.text)) add(out, node.name.text, where(node));
		else if (ts.isElementAccessExpression(node) && kindOk(node.expression) && ts.isStringLiteralLike(node.argumentExpression) && NAME.test(node.argumentExpression.text))
			add(out, node.argumentExpression.text, where(node));
		else if (ts.isVariableDeclaration(node) && node.initializer && kindOk(node.initializer) && ts.isObjectBindingPattern(node.name)) {
			for (const el of node.name.elements) {
				const key = el.propertyName ?? el.name;
				if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && NAME.test(key.text)) add(out, key.text, where(el));
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return out;
}

/** Members of the interfaces whose name matches `interfaceName`, split into string variables and bindings. */
export function interfaceMembers(file, text, interfaceName, root = ROOT) {
	const sf = parse(file, text);
	const strings = new Map();
	const others = new Set();
	const visit = (node) => {
		if (ts.isInterfaceDeclaration(node) && interfaceName.test(node.name.text)) {
			for (const m of node.members) {
				if (!ts.isPropertySignature(m) || !m.name || !(ts.isIdentifier(m.name) || ts.isStringLiteralLike(m.name))) continue;
				const name = m.name.text;
				if (!NAME.test(name)) continue;
				if (m.type && m.type.kind === ts.SyntaxKind.StringKeyword) add(strings, name, `${relative(root, file)}:${sf.getLineAndCharacterOfPosition(m.getStart(sf)).line + 1}`);
				else others.add(name);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return { strings, others };
}

const scriptFile = (p) => /\.(ts|mts|mjs|js)$/.test(p) && !p.endsWith(".d.ts") && !isTestFile(p);

/** The Cloudflare gateway: `*Env` interfaces (string members), `env.X` reads, wrangler.jsonc `vars`. */
export function gatewayEnvVars(root = ROOT) {
	const vars = new Map();
	const bindings = new Set();
	const files = walk(join(root, "apps/gateway/src"), scriptFile);
	for (const file of files) {
		const { strings, others } = interfaceMembers(file, read(file), /Env$/, root);
		for (const [name, where] of strings) add(vars, name, where);
		for (const name of others) bindings.add(name);
	}
	const wrangler = join(root, "apps/gateway/wrangler.jsonc");
	const { config, error } = ts.parseConfigFileTextToJson(wrangler, read(wrangler));
	if (error) throw new Error(`cannot parse ${relative(root, wrangler)}`);
	for (const name of Object.keys(config.vars ?? {})) add(vars, name, "apps/gateway/wrangler.jsonc vars");
	for (const b of config.durable_objects?.bindings ?? []) bindings.add(b.name);
	for (const b of config.ratelimits ?? []) bindings.add(b.name);
	for (const file of files) {
		for (const [name, where] of jsEnvReads(file, read(file), undefined, root)) if (!bindings.has(name)) add(vars, name, where);
	}
	return vars;
}

/** The site build: `import.meta.env.X`, `ImportMetaEnv`, `process.env.X` and `env.X` in the build config. */
export function siteEnvVars(root = ROOT) {
	const vars = new Map();
	const web = join(root, "apps/web");
	for (const file of walk(join(web, "src"), (p) => /\.(ts|js|mjs|svelte|astro)$/.test(p) && !isTestFile(p))) {
		const text = read(file);
		if (file.endsWith(".d.ts")) {
			for (const [name, where] of interfaceMembers(file, text, /^ImportMetaEnv$/, root).strings) add(vars, name, where);
		} else if (/\.(svelte|astro)$/.test(file)) {
			// Components: the script parts, by the property access itself.
			for (const m of text.matchAll(/import\.meta\.env\.([A-Z][A-Z0-9_]*)/g)) add(vars, m[1], relative(root, file));
		} else {
			for (const [name, where] of jsEnvReads(file, text, "import.meta", root)) add(vars, name, where);
			for (const [name, where] of jsEnvReads(file, text, "process", root)) add(vars, name, where);
		}
	}
	for (const file of walk(web, (p) => /^astro\.config\.[cm]?[jt]s$/.test(p.split(/[\\/]/).pop()))) {
		for (const [name, where] of jsEnvReads(file, read(file), undefined, root)) add(vars, name, where);
	}
	for (const name of VITE_BUILTINS) vars.delete(name);
	return vars;
}

/** GitHub Actions: `${{ vars.X }}` and `${{ secrets.X }}` in the workflows. */
export function workflowVars(root = ROOT) {
	const vars = new Map();
	for (const file of walk(join(root, ".github/workflows"), (p) => /\.ya?ml$/.test(p))) {
		const text = read(file);
		for (const m of text.matchAll(/\$\{\{[^}]*?\b(vars|secrets)\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
			if (m[1] === "secrets" && m[2] === "GITHUB_TOKEN") continue;
			add(vars, m[2], relative(root, file));
		}
	}
	return vars;
}

/** Tests and local tools: `process.env.X` in tools/*\/src, scripts/ and apps/*\/scripts. */
export function toolEnvVars(root = ROOT) {
	const vars = new Map();
	const files = [
		...walk(join(root, "tools"), (p) => scriptFile(p) && /[\\/]src[\\/]/.test(p)),
		...walk(join(root, "scripts"), scriptFile),
		...walk(join(root, "apps/gateway/scripts"), scriptFile),
		...walk(join(root, "apps/web/scripts"), scriptFile),
	];
	for (const file of files) for (const [name, where] of jsEnvReads(file, read(file), "process", root)) add(vars, name, where);
	for (const name of PLATFORM) vars.delete(name);
	return vars;
}

// ---------------------------------------------------------------- the doc

const REQUIRED_COLUMNS = ["variable", "purpose", "default", "secret"];

/**
 * The variable tables of `## Environment variables`: per `###` subsection,
 * the rows `| \`NAME\` | … |`. Checks that each table has the columns
 * Variable, Purpose, Default, Secret and that no cell is empty.
 */
export function documentedVars(markdown) {
	const sections = new Map();
	const problems = [];
	const lines = markdown.split("\n");
	const start = lines.findIndex((l) => /^## Environment variables\s*$/.test(l));
	if (start < 0) return { sections, problems: [`${DOC} has no "## Environment variables" section`] };
	let section = null;
	let header = null;
	for (let i = start + 1; i < lines.length && !/^## /.test(lines[i]); i++) {
		const line = lines[i];
		if (/^### /.test(line)) {
			section = line.slice(4).trim();
			sections.set(section, new Map());
			header = null;
			continue;
		}
		if (!line.startsWith("|") || section === null) {
			if (!line.startsWith("|")) header = null;
			continue;
		}
		const cells = line.replace(/^\|/, "").replace(/\|\s*$/, "").split(/(?<!\\)\|/).map((c) => c.trim());
		if (header === null) {
			header = cells.map((c) => c.toLowerCase());
			const missing = REQUIRED_COLUMNS.filter((c) => !header.includes(c));
			if (missing.length > 0) problems.push(`${DOC}:${i + 1}: table in "${section}" lacks the column(s) ${missing.join(", ")}`);
			continue;
		}
		if (/^[-:\s|]+$/.test(line)) continue;
		const names = [...cells[0].matchAll(/`([A-Z][A-Z0-9_]*)`/g)].map((m) => m[1]);
		if (names.length === 0) continue;
		if (cells.length < header.length || cells.slice(0, header.length).some((c) => c === "")) problems.push(`${DOC}:${i + 1}: row for ${names.join(", ")} has an empty cell`);
		for (const name of names) sections.get(section).set(name, i + 1);
	}
	return { sections, problems };
}

/** The variables of an env example file: `NAME=` lines, commented out or not. */
export function exampleVars(text) {
	const out = new Set();
	for (const line of text.split("\n")) {
		const m = /^\s*#?\s*([A-Z][A-Z0-9_]*)=/.exec(line);
		if (m) out.add(m[1]);
	}
	return out;
}

// ---------------------------------------------------------------- the check

/** Everything the code reads, by component. */
export function codeVars(root = ROOT) {
	const rust = rustEnvVars(crateSources(join(root, "services/seeders/src"), root));
	return {
		vars: { gateway: gatewayEnvVars(root), vps: rust.vars, site: siteEnvVars(root), deploy: workflowVars(root), tools: toolEnvVars(root) },
		problems: rust.problems,
	};
}

export function checkEnvDocs(root = ROOT) {
	const { vars, problems } = codeVars(root);
	const doc = documentedVars(read(join(root, DOC)));
	problems.push(...doc.problems);
	const table = (component) => {
		const entry = [...doc.sections].find(([title]) => title.startsWith(COMPONENTS[component]));
		if (!entry) problems.push(`${DOC}: no "### ${COMPONENTS[component]}…" table under "## Environment variables"`);
		return entry?.[1] ?? new Map();
	};
	const tables = Object.fromEntries(Object.keys(COMPONENTS).map((c) => [c, table(c)]));
	const anywhere = (name) => Object.values(tables).some((t) => t.has(name));
	const accepted = {
		gateway: (name) => tables.gateway.has(name),
		vps: (name) => tables.vps.has(name),
		site: (name) => tables.site.has(name),
		deploy: (name) => tables.deploy.has(name) || tables.site.has(name),
		tools: anywhere,
	};
	for (const [component, found] of Object.entries(vars)) {
		for (const [name, where] of found) {
			if (!accepted[component](name)) problems.push(`${name} (read at ${where}) is missing from ${DOC} › Environment variables › ${COMPONENTS[component]}`);
		}
	}
	// Rows for variables the component no longer reads.
	const readBy = { ...vars, deploy: new Map([...vars.deploy, ...vars.site]) };
	for (const component of Object.keys(COMPONENTS)) {
		for (const [name, line] of tables[component]) {
			const read = component === "tools" ? Object.values(vars).some((m) => m.has(name)) : readBy[component].has(name) || (component === "site" && vars.deploy.has(name));
			if (!read) problems.push(`${DOC}:${line}: ${name} is documented under ${COMPONENTS[component]} but nothing reads it`);
		}
	}
	// The VPS env example names every variable of the service, and only those.
	const example = exampleVars(read(join(root, VPS_ENV_EXAMPLE)));
	for (const [name, where] of vars.vps) if (!example.has(name)) problems.push(`${name} (read at ${where}) is missing from ${VPS_ENV_EXAMPLE}`);
	for (const name of example) if (!vars.vps.has(name)) problems.push(`${VPS_ENV_EXAMPLE}: ${name} is not read by the service`);
	return { vars, problems };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const { vars, problems } = checkEnvDocs();
	if (problems.length > 0) {
		console.error(`environment variables: ${problems.length} problem(s)`);
		for (const p of problems) console.error(`  - ${p}`);
		process.exit(1);
	}
	const counts = Object.entries(vars).map(([c, m]) => `${c} ${m.size}`);
	console.log(`environment variables: all documented (${counts.join(", ")})`);
}
