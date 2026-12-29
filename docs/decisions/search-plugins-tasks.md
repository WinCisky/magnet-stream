# Search plugins: tasks by milestone

Status: **built** (2026-12-22 to 2026-12-23). Left to the human: SP3-06 (try
it on a phone and a desktop), SP7-03 (deploy the test plugin), SP5-03 (go
live), and SP-D7, on which SP6 waits. Companion to
`docs/decisions/search-plugins.md` ("the analysis" below): read it first,
it holds the design, the protocol and the reasons.

## How to use this file

Give an agent one milestone, or one task, with this prompt:

> Read AGENTS.md, docs/decisions/search-plugins.md and, in
> docs/decisions/search-plugins-tasks.md, "Rules" and milestone **SPn**
> (or task **SPn-nn**). Do that work and nothing beyond it. Update the
> status table and write "As built" under each task you finish.

Each task says what to read, what it touches, when it is done and how it is
tested. A task's "As built" note is the hand-over to the next agent: what
differs from the plan, and names that later tasks need.

## Rules

- AGENTS.md applies in full. In particular: never commit, push or deploy;
  `npm run verify` exits 0 after every task; the suites named by the
  milestone pass before it is called done.
- Tasks marked **(human)** are not for an agent. An agent prepares them and
  stops. The same goes for a layout question docs/design.md doesn't settle.
- **Magnet mode stays as it is.** With no plugin on, every existing e2e
  suite passes without edits. Thirteen e2e files find the bar by
  `aria-label="Magnet link"`: that label stays in magnet mode.
- Search terms, plugin addresses, plugin names and result titles never
  reach logs, diagnostics or error reports. Counters and reason codes only.
- Logic goes in `.ts` modules with unit tests; components stay thin, as
  `confirm-delete.svelte` and `confirm-delete-state.ts` do.
- Tests, examples and docs name only freely distributable content.
- `docs/architecture.md` is not edited.
- Size and suggested executor: S → sonnet/medium, M → sonnet/high,
  L → opus/high. When in doubt, one step up.

## Overview

```
SP0 decisions ─▶ SP1 protocol and search core ─┬▶ SP2 plugins page ─▶ SP3 search and results ─▶ SP5 hardening ─▶ (SP6 bridge)
                                               └▶ SP4 kit for authors ─▶ SP7 test plugin ─────┘
```

SP7 was added on 2026-12-22, after the numbers were in use: it runs after
SP4 and before SP5. SP4 needs only SP1, so it can run in parallel with SP2
and SP3. After SP1, SP2 and SP4 the site can be deployed safely: nothing in the page links to
the feature until SP3-02.

| id | task | size | depends on | status |
|---|---|---|---|---|
| SP0-01 | Check the open facts in Chromium | M | none | done |
| SP0-02 | Protocol document and design sections | M | SP0-01 | done |
| SP0-03 | **(human)** Decide SP-D1…D6 | none | none | done |
| SP1-01 | `packages/search-plugin`: types, limits, validators | L | SP0-02 | done |
| SP1-02 | Fake plugin in the harness | M | SP1-01 | done |
| SP1-03 | Plugin store | M | SP1-01 | done |
| SP1-04 | Plugin client | L | SP1-01, SP1-02 | done |
| SP1-05 | Search run: parallel, merge, sort, late results | L | SP1-04 | done |
| SP2-01 | Routes of the page in a tested module | M | SP0-02 | done |
| SP2-02 | Plugins page: list, on/off, remove | M | SP1-03, SP2-01 | done |
| SP2-03 | Add by address: manifest or list | M | SP1-04, SP2-02 | done |
| SP2-04 | `e2e:plugins` and layout states | M | SP2-03 | done |
| SP3-01 | Lookup state apart from the home step | L | SP2-01 | done |
| SP3-02 | Home bar in search mode | M | SP2-02, SP3-01 | done |
| SP3-03 | Results step | L | SP1-05, SP3-02 | done |
| SP3-04 | Picking a result | L | SP3-03 | done |
| SP3-05 | `e2e:search`, layout states, counters | M | SP3-04 | done |
| SP3-06 | **(human)** Try it on a phone and a desktop | none | SP3-05 | todo |
| SP4-01 | Kit: a plugin from one `search` function | M | SP1-01 | done |
| SP4-02 | Example: Internet Archive | S | SP4-01 | done |
| SP4-03 | Checker for a published plugin | M | SP1-01, SP1-02 | done |
| SP4-04 | Guide for authors | S | SP4-02, SP4-03 | done |
| SP7-01 | Test plugin: Torrents-CSV | M | SP4-01, SP4-03 | done |
| SP7-02 | Ready to deploy, tried with the page | M | SP7-01, SP3-05 | done |
| SP7-03 | **(human)** Deploy it and use it | none | SP7-02 | todo |
| SP5-01 | Hostile plugin pass | L | SP3-05 | done |
| SP5-02 | Documentation and index | S | SP5-01, SP4-04 | done |
| SP5-03 | **(human)** Deploy the example, real use, go live | none | SP5-02 | todo |
| SP6 | qBittorrent bridge (optional, SP-D7) | L | SP5-03 | on hold |

---

## SP0 · Decisions

**Goal:** no assumption is left under the protocol, and the human has
chosen. No product code.

**Read:** the analysis; `docs/design.md`; `apps/web/public/_headers`;
`tools/spike/cast/` for the style of a throw-away check.

### SP0-01 · Check the open facts in Chromium

- **Touches:** `tools/spike/search/` (new, throw-away), the analysis (results)
- **Do:** a page served over https with the site's own headers (COOP
  `same-origin`, COEP `require-corp`) and small local servers. Answer with
  what was seen, not from memory:
  1. A CORS `fetch` to another origin works under COEP `require-corp`.
  2. What `fetch` gives for: no CORS header, a redirect with
     `redirect: "error"`, a body cut off at a limit through the stream.
  3. From https to `http://127.0.0.1`: is it blocked, is there a permission
     prompt, does it need `targetAddressSpace: "loopback"`? State the
     Chromium version, and what stays unknown for Safari and Firefox.
  4. A magnet built from an Internet Archive `btih` with its public
     trackers gets a file list through the local stack (`npm run stack`)
     or the live site.
- **Done when:** each answer is in the analysis, marked verified, with
  version and date, and SP-D5 has a recommendation based on answer 3.
- **Tests:** the script runs headless and prints the answers. Headless may
  not show a permission prompt: if so, write the manual steps for the human.
- **As built (2026-12-22):** `tools/spike/search/check.ts` (questions 1 to 3;
  `--prompt` for the part a person must do), `archive.ts` (question 4) and
  `servers.ts`; both headless, run with `node`. Answers in the analysis,
  § 3.1, Chromium 159. What later tasks need:
  - **Client (SP1-04):** `TimeoutError` is the only failure of `fetch` with
    its own name; every other rejection is `unreachable`, a refused redirect
    included. The final address is `response.url`. `reader.cancel()` stops
    the transfer. `Retry-After` is often `null`: `rate_limited` needs an
    optional wait. `http` carries the status, which the texts show.
  - **Loopback (SP-D5: yes):** `127.0.0.1`, `localhost` and `[::1]`, only
    when typed; a plain `fetch` without `targetAddressSpace`; 60 s instead
    of 10 s for `fetchDocument` of such an address. A public address that
    redirects to loopback is refused.
  - **Fake plugin (SP1-02):** add one more fault, a redirect without the CORS
    header.
  - **Not done:** the prompt's words and whether the request waits for it
    (steps in § 3.1); a file list from the Archive's live swarm. The Archive's
    torrents rarely have seeders and its web seeds send no CORS header, which
    matters for SP4-02 and SP5-03.

### SP0-02 · Protocol document and design sections

- **Touches:** `docs/search-plugins.md`, `docs/design.md`
- **Do:** `docs/search-plugins.md` is written (2026-12-22): correct it where
  SP0-01 proves it wrong or incomplete, and keep it readable by someone who
  knows nothing of this repository. Add to `docs/design.md` the results page
  and the plugins page (§ 5.x) and the home bar's two modes, from § 6 of
  the analysis: exact texts, both viewports, loading, empty and error states,
  and the sentence for each failure code of SP1-04.
- **Done when:** someone could write a plugin from `docs/search-plugins.md`
  alone; every text in the wireframes is final wording; no screen needs a
  new primitive (or the need is listed for the human).
- **As built (2026-12-22):** `docs/design.md` § 5.1 (two modes), § 5.6
  (results), § 5.7 (plugins page), § 5.8 (every failure sentence) and the
  tables of § 4. No new primitive. They differ from § 6 of the analysis in
  three points: a picked row shows its progress, error and Retry **in the
  row** (SP3-03, SP3-04); the address field's button is "Find", and "Add" is
  only on what was found (SP2-03); the results page has a "Search" button.
  `docs/search-plugins.md` gained: CORS on redirects, what browsers do with a
  local plugin, web seeds, magnet or `.torrent`, sizes after decompression,
  and a note on the Archive under the example. For later tasks:
  - **SP1-01:** `parseDocument` of a list keeps the entries it refuses, with
    their name and the reason, because the page shows them; it counts those
    it can't read. Refusals needed by § 5.8: not an address, not https,
    credentials, private host, loopback from a list, not a plugin, newer
    version, not same origin, invalid. Beware: `new URL("localhost:8787")`
    parses, with `localhost:` as its scheme.
  - **SP1-05:** § 5.6 needs the number of plugins asked and answered, the
    results waiting, and whether further pages exist or are being asked for.
    Pages asked for when nothing was waiting join the list on arrival.
  - **SP3-02:** text containing `magnet:?` never goes to a plugin.

### SP0-03 · (human) Gate

- **Done on 2026-12-22**, before SP0-01: the decisions are in the analysis,
  § 9. The human asked for the work to go on to the end of SP4; the screens
  are reviewed by them at SP3-06.

---

## SP1 · Protocol and search core

**Goal:** from a query and a set of plugins to a validated, merged, sorted
list of results, all tested without any UI.

**Read:** `docs/search-plugins.md`; `packages/tunnel-protocol/` (package
layout, property tests); `packages/engine/src/magnet.ts`, `hosts.ts`;
`apps/web/src/lib/settings/preferences.ts`;
`apps/web/src/lib/history/history-db.ts` (reading storage as untrusted).

**Suites:** `npm run verify`.

### SP1-01 · `packages/search-plugin`

- **Touches:** `packages/search-plugin/` (new workspace),
  `packages/engine/package.json` (export `./hosts`), `package-lock.json`
- **Do:** types and the limits of § 4.6 as named constants. Pure functions,
  no I/O, no DOM or Node types in `src`:
  - `parseDocument(json, address)`: a manifest, a list, or a typed refusal
    (`not_a_plugin`, `newer_version`, `invalid`, …). Relative URLs are
    resolved, the same-origin rule and the address rules (https, public
    host, no `user:pass@`) are enforced here.
  - `parseResults(json)`: `{ results, next, dropped }`. Bad items are
    counted, never fatal.
  - `parseResolved(json)`, `cleanText()` (control and bidi override
    characters), `cleanQuery()`.
  - Magnets go through `parseMagnet` and `magnetUri`; `x.pe` is gone from
    the output.
- **Done when:** every example of `docs/search-plugins.md`, valid and
  invalid, is a test; arbitrary JSON never throws.
- **Tests:** unit, plus `fast-check` properties: no input throws; every
  output satisfies the limits; parsing an output again gives the same.
- **As built (2026-12-22):** `@magnet-stream/search-plugin`, one entry point.
  Its tsconfig has no DOM or Node types; `url.d.ts` declares the part of
  `URL` it uses.
  - `Outcome<T, F>`: `{ ok: true, value: T } | { ok: false, failure: F }`,
    used by everything here that can be refused.
  - `parseAddress(typed): Outcome<string, AddressRefusal>`: the only place
    where a typed address is normalised. `isOwnComputer(address): boolean`.
    `checkAddress(address, { ownComputer, base? })`.
    `AddressRefusal`: `not_an_address`, `not_https`, `credentials`,
    `private_host`, `own_computer`.
  - `parseDocument(json, address): Outcome<PluginDocument, DocumentRefusal>`.
    `PluginDocument`: `{ kind: "plugin", plugin: Plugin }` or `{ kind:
    "list", list: { name, entries, unreadable } }`. `Plugin`: `address`,
    `id`, `name`, `version`, `description?`, `search`, `resolve?`, URLs
    absolute. A `ListEntry` has `name`, `description?` and either `address`
    or `refused` (an `AddressRefusal`). `DocumentRefusal`: `{ code }` with an
    `AddressRefusal`, `not_a_plugin`, `newer_version` or `other_origin`, or
    `{ code: "invalid", document: "plugin" | "list" }`.
  - `parseResults(json, canResolve): ResultsPage | undefined` (`{ results,
    next?, dropped }`); `parseResolved(json): string | undefined`;
    `cleanText(text)`; `cleanQuery(typed): Outcome<string, "empty" |
    "too_long" | "magnet">`, where `magnet` is any text with `magnet:?` in it
    (SP3-02).
  - `toCopy()`, `mergeCopies()`, `Copy` and `Row`: the merge of SP1-05. It is
    here because the specification describes it and because `fast-check` is
    a dependency of this package only.
  - Decisions: a result's magnet always takes the title as its name (`dn`).
    Lengths count Unicode characters, after cleaning. An entry of a list
    whose description breaks its rule counts as unreadable: § 5.8 has no
    sentence for it. A list may name an address twice: don't key the rows by
    it. Not JSON at all is `not_a_plugin` for an address.
  - `docs/search-plugins.md` now says: how lengths are counted, that a `ref`
    needs a `resolve`, that a wrong `next` is ignored, and that a page which
    brings nothing new is the last one.

### SP1-02 · Fake plugin in the harness

- **Touches:** `tools/harness/src/search-plugin.ts`, `index.ts`, `test/`
- **Do:** `startFakePlugin(options)`, in the style of `peers-stub.ts`:
  manifest, list, search with pages, resolve (magnet or `.torrent` bytes).
  Scriptable faults: delay, never answers, status, no CORS header,
  redirect, body over the limit, not JSON, given results as they are.
  It records the requests it got (path, query, headers) for assertions.
- **Done when:** each fault has a test; loopback and free ports only.
- **As built (2026-12-22):** `startFakePlugin({ port?, manifest?, list?,
  pages?, resolve?, faults? }): Promise<FakePlugin>` in
  `@magnet-stream/harness`, with `url`, `manifestUrl`, `listUrl`, `port`,
  `requests`, `setFault(route, fault | null)` and `close()`.
  - `manifest` and `list` replace fields of the default ones; `pages` are
    results by page, unchecked; `resolve` maps a `ref` to a magnet or to
    bytes. `FAKE_RESULTS` is the default page.
  - A `PluginFault` for `manifest`, `list`, `search` or `resolve`: `delayMs`,
    `silent`, `status`, `headers`, `cors: false`, `redirect`, `body`, `gzip`,
    `endless`; they add up. `setFault` changes them while it runs.
  - Each request has `method`, `path`, `query`, `search`, `headers`, `sent`
    and `aborted` (the client hung up).
  - Plain http on 127.0.0.1 only, so its own list names a plugin that the
    page refuses. **SP2-04** needs a public https name to add from a list in
    Chromium: map one to this server, or add TLS then.

### SP1-03 · Plugin store

- **Touches:** `apps/web/src/lib/search/plugin-store.ts` and its test,
  `docs/storage.md`
- **Do:** key `mw-search-plugins`: `list()`, `add(manifest, address)`,
  `remove(address)`, `setOn(address, on)`, `onChange(listener)`,
  `anyOn()`. Keyed by the manifest's address; adding it again updates the
  record. At most 20. Reads validate with SP1-01 and skip bad records; a
  record version allows later changes. `onChange` also fires for other tabs
  (`storage` event). No storage: works in memory for the visit.
- **Done when:** corrupt, foreign-version and oversized content reads as
  "no plugins" without throwing; a write failure (quota) is reported to the
  caller.
- **Tests:** unit, with a fake `Storage`.
- **As built (2026-12-22):** the shared `pluginStore`, a `PluginStore`:
  `list(): InstalledPlugin[]` (a `Plugin` with `on`),
  `add(plugin)`, `remove(address)`, `setOn(address, on)`,
  `onChange(listener): () => void`, and `kept` (false when the browser keeps
  nothing: the line of § 5.7).
  - `add` takes only the plugin, which has its address in it. The three
    writers return `null`, or a `StoreRefusal`: `{ code: "too_many" |
    "storage_full" }`. Adding again turns the plugin on.
  - `onChange` gives no argument: read `list()` again.
  - The manifest is read when a plugin is added and never again. An author
    who moves `search` breaks the plugin until the user adds it again: the
    specification (§ 3) now asks authors to keep those addresses working.

### SP1-04 · Plugin client

- **Touches:** `apps/web/src/lib/search/plugin-client.ts` and its test
- **Do:** `fetchDocument(address)`, `search(plugin, query, cursor)`,
  `resolve(plugin, ref)`, each with an `AbortSignal`.
  `credentials: "omit"`, `referrerPolicy: "no-referrer"`,
  `cache: "no-store"`; bodies read through the stream and cut at the limit;
  timeouts of § 4.6. Redirects are followed only for the address the user
  types, whose final URL is checked and becomes the plugin's address. An
  existing query in the plugin's URL is kept. Loopback as decided by SP-D5.
  Failures are a closed set of codes: `unreachable`, `timeout`,
  `rate_limited` (with the wait), `http`, `too_large`, `invalid`.
- **Done when:** every fault of SP1-02 maps to its code; an aborted call
  leaves no timer and no open request; the fake plugin sees no cookie, no
  referrer and no custom header.
- **Tests:** integration against the fake plugin. CORS is a browser rule,
  so that case is covered in SP2-04.
- **As built (2026-12-22):** they never throw for a failure; they reject only
  when `signal` is aborted, with its reason.
  - `fetchDocument(typed, signal?): Promise<Outcome<PluginDocument,
    AddressFailure>>`. It normalises the address itself: give it what is in
    the field, or a list entry's `address`. For an entry the answer can be
    another list: treat it as "There is no plugin at its address."
  - `search(plugin, query, cursor?, signal?): Promise<Outcome<ResultsPage,
    PluginFailure>>`; `resolve(plugin, ref, signal?):
    Promise<Outcome<Resolved, PluginFailure>>`, `Resolved` being `{ magnet }`
    or `{ torrent: ArrayBuffer }`. The bytes are not checked: SP3-04 should
    show a file that doesn't parse as `invalid`.
  - `PluginFailure`: `{ code: "unreachable", ownComputer }`, `{ code:
    "timeout", seconds }`, `{ code: "rate_limited", waitSeconds? }`, `{ code:
    "http", status }`, `{ code: "too_large" }`, `{ code: "invalid" }`.
    `AddressFailure` is these, with the `DocumentRefusal`s for `invalid`.
    `waitSeconds` is 1 to 3600, else left out: the text without a wait.
  - A resolve answer is read up to 16 MiB, as the specification says; the
    page's `MAX_TORRENT_BYTES` is 256 KiB more, and a test compares them.

### SP1-05 · Search run

- **Touches:** `apps/web/src/lib/search/search-run.ts`, `results-view.ts`
  and their tests, `apps/web/src/lib/boundaries.test.ts`
- **Do:** `SearchRun` asks every plugin that is on, in parallel, and
  exposes a snapshot: rows, per-plugin state (`waiting`, `answered`,
  `failed` with its code), count of late results, whether more pages
  exist. Rules of § 5 and § 6.2 of the analysis:
  - merge by info-hash (v1, or v2 cut to 20 bytes, as `infoHashHex` does);
  - first list when all have answered or 3 s after the first results; later
    ones wait until `showMore()`, which also asks for the next pages;
  - `retry()` asks only the plugins that failed; `cancel()` stops
    everything; at most 1,000 rows.
  - `results-view.ts`: the three orders (stable, unknown values last) and
    the row's second line.
  - Boundary test: `search/` imports nothing from `player/`, `torrent/` or
    `diagnostics/`.
- **Done when:** visible rows change order only on the user's action; a
  slow or failing plugin never delays the others.
- **Tests:** unit with fake timers and a fake client; a property test that
  merging gives the same rows whatever the arrival order.
- **As built (2026-12-22):** `new SearchRun({ query, plugins, order?,
  onChange })` asks at once; then `snapshot`, `showMore()`, `setOrder(order)`,
  `retry()`, `cancel()`. `query` comes from `cleanQuery`, `plugins` are those
  that are on, in the order of the plugins page. `onChange(snapshot)` is
  never called from the constructor nor after `cancel()`.
  - `SearchSnapshot`: `rows`, `order`, `plugins` (`{ plugin, status:
    "waiting" | "answered" | "failed", failure? }`), `searching`, `waiting`,
    `asking`, `more`. The button of § 5.6, first match: `waiting > 0` "Show N
    more results", `asking` the spinner, `more` "Show more results", else
    none. "No results" is no `rows` and not `searching`; the limit is
    `MAX_ROWS` rows.
  - `Row`: `key` (use it for `{#each}`, focus and the picked row), `title`,
    `size?`, `seeders?`, `leechers?`, `published?`, `plugins` (names), and
    `open`: `{ magnet }` or `{ plugin, ref }`.
  - `results-view.ts`: `SortOrder` (`seeders`, `size`, `newest`),
    `sortRows()`, `rowMeta(row): { kind, text }[]`. The page joins the texts
    and hides `leechers` below `sm`. `test-helpers.ts`: `plugin(name)`.
  - **Copies of rows already shown** wait too. They aren't in `waiting`, and
    join at the next `showMore()` or `setOrder()`. When nothing else waits
    and there are no further pages, there is no button for them: the row
    does without a tracker until the order changes.
  - Pages asked for when nothing waited join as each one arrives. What
    `retry()` brings waits, unless no row is shown yet.
  - **Merging.** Title, size and date are those of the first copy that has
    them, by plugin and then by place in its answers; seeders and leechers
    are the highest. Equal rows are ordered by place in the answers, the
    plugins in turn, so an index without seeders keeps its own order.
    Trackers are taken from each copy in turn, and so are web seeds, so that
    no plugin crowds the others out. Web seeds come first in `magnetUri()`:
    since SP5-01 they leave the trackers half of the room, or what they need.
  - **Differs from the plan:** the key is the v1 hash, else the *whole* v2
    hash. Cut to 20 bytes, a plugin could claim it as a v1 hash. A hybrid
    torrent merges with its v1 copy. The merged magnet then has a v2 hash
    only if all copies give the same one: the v1 hash is enough, and a wrong
    v2 beside it would make the metadata check fail. A copy that has only the
    v2 hash of a hybrid stays a row of its own.
  - A plugin has no further page after one that repeats its own results or
    its own `next`. The rows stop at 1,000 in the order they arrive.

---

## SP2 · Plugins page

**Goal:** the user adds, turns off and removes plugins at `?plugins`.
Nothing links there yet.

**Read:** `docs/design.md` §§ 1 to 5, with the sections of SP0-02;
`magnet-flow.svelte`, `library-step.svelte`, `list-row.svelte`,
`confirm-delete.svelte`; `tools/e2e/src/library-session.ts` and
`tools/e2e/src/layout/`.

**Suites:** `npm run verify`, `e2e:library`, `e2e:lookup`,
`e2e:torrent-file`, `e2e:plugins`, `e2e:layout`.

### SP2-01 · Routes of the page in a tested module

- **Touches:** `apps/web/src/lib/flow/route.ts` and its test,
  `magnet-flow.svelte`
- **Do:** move the reading and writing of the page's address out of
  `updateUrl` and `syncFromUrl`: `parseRoute(url)` and `routeUrl(route)`
  for home, library (with the old `?saved`), magnet with file, `plugins`
  and `search` with `q`. When several are present: library, plugins,
  magnet, `q`. Until SP3, `?q=` goes home.
- **Done when:** today's addresses behave as before, with the browser's
  back and forward; the suites above pass unedited.
- **Tests:** unit for every route, bad values and precedence.
- **As built (2026-12-22):** `apps/web/src/lib/flow/route.ts`:
  - `Route`: `{ page: "home" }`, `{ page: "library", tab }`, `{ page:
    "plugins" }`, `{ page: "magnet", magnet, file? }`, `{ page: "search",
    query }`. `parseRoute(url: URL): Route`, `routeUrl(route, currentHref):
    string`, `needsRewrite(url, route)` for `?saved` and unknown tabs.
    `LibraryTab` lives here now.
  - In `magnet-flow.svelte`, `navigate(route)` and `updateUrl(route, "push" |
    "replace")` take a `Route`. `syncFromUrl` handles `library` and
    `plugins`, then treats everything but `magnet` as home: **SP3** adds its
    branch for `search` there (and sends it home with no plugin on).
  - An empty `magnet` or `q` counts as absent. The address isn't rewritten
    for `?q=`.

### SP2-02 · Plugins page: list, on/off, remove

- **Touches:** `apps/web/src/lib/components/plugins-step.svelte` (new),
  `magnet-flow.svelte`
- **Do:** the page of § 6.3 without the add row's behaviour: top bar with
  Back, title, the privacy sentence, rows (`ListRow` with name, host and
  version; `Switch` and `ConfirmDelete` as trailing actions), empty state.
  Changes in another tab show at once.
- **Watch:** a `ListRow`'s name is a button. Use what SP0-02 settled for
  its click (as in design § 5.7: it opens the description under the name, with
  `expanded`).
- **Done when:** it works by keyboard alone and at both viewports; focus
  goes to a sensible place after a removal, as in the Library.
- **As built (2026-12-22):** `components/plugins-step.svelte` (prop
  `onBack`), shown at `?plugins`. It reads `pluginStore.list()` and follows
  `onChange`. No composite changed: `ListRow` takes the `Switch` and
  `ConfirmDelete` as `slots={2}` actions, and a multi-line meta as block
  spans. There is no `StatusLine` component: the page writes its line itself,
  as the home box does. The decisions where § 5.7 was silent are now written
  there.

### SP2-03 · Add by address

- **Touches:** `plugins-step.svelte`,
  `apps/web/src/lib/search/add-plugin.ts` and its test,
  `apps/web/src/lib/search/messages.ts` and its test
- **Do:** the address field and "Add". A state machine in
  `add-plugin.ts`: idle, loading, one plugin to confirm, a list to choose
  from, error. A list's plugin has its manifest fetched when the user
  presses its "Add". Already installed plugins show as added. An address
  without a scheme gets `https://`. `messages.ts` turns every failure code
  into the sentence of `docs/design.md`; `unreachable` names both causes
  (the host is down, or it doesn't allow this site).
- **Done when:** the host is visible before anything is added; nothing from
  a list is added without its own click; a second click while loading does
  nothing.
- **As built (2026-12-22):** the button is "Find" (design § 5.7).
  - `search/add-plugin.ts`: `AddPlugin({ store, onChange, fetch? })` with
    `find`, `addFound`, `addEntry(index)`, `edited`, `close`, `destroy`;
    `AddState`, `Found`, `AddFailure` (`AddressFailure | StoreRefusal`),
    `foundRows(found, installed)`, `installedAt(address, installed)`,
    `hostOf(address)`.
  - `search/messages.ts`, the four columns of § 5.8: `addressMessage(failure)`,
    `entryMessage(failure)`, and for **SP3** `searchMessage(failure)` (what
    follows "<plugin>: ") and `pickedMessage(pluginName, failure)`. Each
    switch has no default, so a new code doesn't compile. Also
    `installedSummary`, `foundLine`, `unreadableLine`.
  - **Redirects.** `pluginStore.add(plugin, askedAt?)` keeps the address
    asked for when it differs (`InstalledPlugin.askedAt`, docs/storage.md),
    so a list entry stays "Added" after a reload. A redirect can change the
    host: since SP5-01 the row then shows the final one, and it takes a
    second press.
  - The same service under another address (another key, say) is another
    plugin, so it reads "Add".

### SP2-04 · `e2e:plugins` and layout states

- **Touches:** `tools/e2e/src/plugins-session.ts` (new),
  `tools/e2e/src/layout/states.ts`, `fixtures.ts`, `tools/e2e/package.json`,
  root `package.json` (CI group)
- **Do:** in Chromium with the built site: add from a manifest and from a
  list, reload, turn off, remove, two tabs, a plugin without CORS, an
  address that isn't a plugin, a list naming a loopback plugin (refused).
  Layout states: empty, a list to choose from, installed with a long name,
  error, removal armed.
- **Done when:** both pass; the time added to its CI group is written in
  "As built" (the layout session stops itself at 12 minutes).
- **As built (2026-12-22):** `npm run e2e:plugins -w tools/e2e`
  (`plugins-session.ts`), in the `e2e:browser-1` group after
  `e2e:torrent-file`: **6 s** on this Mac, the site build included. It starts
  no gateway. Public names are `*.example.org`, mapped with
  `--host-resolver-rules` to a TLS front (certificate made with `openssl`)
  of fake plugins, so CORS and redirects are Chromium's own.
  - Layout: five states, area `plugins` (`plugins-empty`,
    `-installed-long`, `-list-found`, `-error`, `-remove-armed`), about
    **7 s** of `e2e:browser-2`. The whole suite: 90/90 in 289 s.
  - The layout fixtures start a fake plugin for the list; installed plugins
    are planted in `localStorage`.

---

## SP3 · Search and results

**Goal:** the whole feature: type a term, pick a torrent, watch it.

**Read:** the analysis §§ 5 and 6; `docs/design.md` (the sections of SP0-02);
`magnet-flow.svelte`, `magnet-form.svelte`, `magnet-input-step.svelte`;
`apps/web/src/lib/torrent/page-session.ts`, `torrent-input.ts`,
`lookup-wait.ts`; "As built" of SP1 and SP2.

**Suites:** `npm run verify`, then all of `npm run e2e`.

### SP3-01 · Lookup state apart from the home step

- **Touches:** `magnet-flow.svelte`, `apps/web/src/lib/flow/lookup.ts` and
  its test
- **Do:** `runVerification` sets `step = "input"` and writes the magnet in
  the bar, so a lookup can only be shown on the home page. Separate the two:
  the lookup (progress, error, retry, cancel, the failed session kept for
  two minutes) is one state; where it is shown (`home` now, `results` later)
  is another. The outcomes stay the same: single video, file list, file from
  the address, no video, failure.
- **Done when:** nothing changes for the user and the e2e suites pass
  **unedited**. This task adds no feature.
- **Tests:** unit tests of the outcomes with a fake session.
- **As built (2026-12-23):** `flow/lookup.ts`, `Lookup({ open, diagnostics,
  onChange })`: `look({ magnet, file, torrent? })` resolves to
  `{ ok: true, torrent: OpenTorrent, file }` (`file` null: a list to pick
  from), `{ ok: false, message }`, or **undefined when it was given up**, so
  a caller can't act on a late answer. `cancel()` gives up the lookup under
  way, `close()` also the session that is open or kept. `state` is
  `{ looking, progress, failed }`. A turn counter decides what is late. The
  class knows nothing of pages: `magnet-flow.svelte` shows it.
  `progressText()` and `LookupFailedError` are in `torrent/lookup-wait.ts`.
  - Every suite passed with the e2e files unedited before SP3-02 began.
  - Small differences, all in corner cases: a lookup left for the Library is
    closed and can't navigate later (it could); "File not found in this
    magnet." closes its session; after Retry of an address with a file, the
    address is the torrent's again (it stayed the home's).

### SP3-02 · Home bar in search mode

- **Touches:** `magnet-form.svelte`, `magnet-input-step.svelte`,
  `magnet-flow.svelte`
- **Do:** § 6.1. The bar's mode follows `anyOn()`, live. In search mode:
  its own placeholder, accessible name ("Search for a video") and tooltip
  text; a pasted magnet opens as in magnet mode and no plugin is asked
  (SP-D2); a term goes to `?q=`. Add the "Search plugins" button beside
  Preferences, with the number that are on. A `?magnet=` address opened in
  search mode still shows its progress and errors on the home page, without
  leaving the magnet in the bar afterwards.
- **Done when:** the page never shows the magnet placeholder and then the
  search one while loading (it is prerendered: keep the placeholder empty
  until the store has been read); the last plugin turned off brings magnet
  mode back.
- **As built (2026-12-23):** `flow/bar.ts`: `readBar(text, searching)` gives
  `{ magnet }`, `{ query }`, `{ refused }` or undefined; `REFUSED` has the
  sentences. `magnet-form.svelte` takes `pluginsOn` (null until read) and
  `onShowPlugins`. The page keeps the list of plugins that are on, so
  `pluginStore.anyOn()` had no user and is gone. Enter while an input method
  is composing no longer submits.
  - `plugins-session.ts` was edited in two places: with a plugin on, the box
    it goes back to is now "Search for a video".

### SP3-03 · Results step

- **Touches:** `apps/web/src/lib/components/results-step.svelte` (new),
  `magnet-flow.svelte`
- **Do:** § 6.2: title, search field, status line, one line per failed
  plugin and one Retry, sort menu (`DropdownMenu` with radio items), rows,
  "Show N more results", empty state "No results for '…'.". The search run
  lives in `magnet-flow.svelte`, so leaving for the player and coming back
  keeps it. A new term replaces it and cancels the old requests. `?q=`
  opened with no plugin on goes home.
- **Done when:** no row moves without the user's action; progress is
  announced politely (`aria-live`) and once per change; both viewports hold
  a 512-character title.
- **As built (2026-12-23):** `components/results-step.svelte`;
  `search/kept-search.ts`, `KeptSearch({ onChange, search? })` with
  `start`, `resume`, `showMore`, `retry`, `setOrder`, `end` and `shown`
  (`{ query, snapshot, place }`); `searchStatus()` and `moreButton()` in
  `results-view.ts`, `failedLines()` in `messages.ts`. How long a search
  lasts is in design § 5.6: `resume` (an address) keeps the search only for
  the same words and the same plugins, `start` (a submit) always asks.
  - 1,000 rows (375 px, Chromium), CPU as it is / ÷4 / ÷6: sort 77 / 300 /
    470 ms, pick 16–85 / 37 / 52 ms, Back to them 0.12 / 0.5 / 0.8 s, to the
    next frame. No virtual list.
  - A plugin that failed after the list was shown added its line above the
    rows and moved them once. Since SP5-01 the lines are below the list.
  - `FileName` isolates right-to-left names: "… 1080p" after an Arabic title
    came out as "1080 … p". Same markup otherwise, for every user of it.

### SP3-04 · Picking a result

- **Touches:** `magnet-flow.svelte`, `results-step.svelte`,
  `apps/web/src/lib/torrent/torrent-input.ts` (accept bytes as well as a
  file)
- **Do:** a magnet starts the lookup shown on the results page. A `ref` is
  resolved first: a magnet, or `.torrent` bytes that take the existing file
  path. While one is loading, picking another cancels the first. On failure
  or "no video" the list stays, with the message and Retry. On success the
  address becomes `?magnet=…&file=…` as today, and History records it as
  today.
- **Done when:** back from the player or the file list shows the same rows
  and scroll position with no new request; a reload on the results searches
  again; Incognito and "Save partial video chunks" behave as with a pasted
  magnet.
- **As built (2026-12-23):** `flow/pick.ts`, `ResultPick({ lookup,
  diagnostics, onChange, resolve? })`: `pick(row)` resolves to the open
  torrent or undefined, `picked` is what the row shows (`asking`, `looking`,
  `failed` with `retry`), `cancel()` aborts the request to the plugin and
  closes the session. `readTorrentFile()` also takes an `ArrayBuffer`; bytes
  that aren't a torrent are the plugin's `invalid`.
  - **Races:** one pick at a time, over the page's one `Lookup`. Another
    pick, a search, any navigation (`syncFromUrl`) and leaving the page
    first cancel it; the plugin's late answer is dropped by its abort
    signal, the lookup's by its turn. A `.torrent` dropped on the home page
    and read after the user left is dropped too.
  - After Back and Forward, a torrent that came as `.torrent` bytes is
    looked up again by its magnet, as a dropped file always was.

### SP3-05 · `e2e:search`, layout states, counters

- **Touches:** `tools/e2e/src/search-session.ts` (new), layout states,
  package scripts, `magnet-flow.svelte`,
  `apps/web/src/lib/diagnostics/` (only if the report needs a label)
- **Do:** in Chromium, with fake plugins and fake peers: search, the merged
  row, pick, play to complete; a `ref` to a magnet and one to a `.torrent`;
  back and forward; one plugin slow, one failing, then Retry; a magnet
  pasted in search mode (it opens, and the fake plugins got no request); all plugins off.
  Counters: `search_submitted`, `search_failed_<code>`,
  `search_result_picked`, `plugin_added`, `plugin_removed`. The visit keeps
  at most 40 distinct counters, about 20 exist today.
- **Done when:** the exported diagnostics of that session contain no term,
  title, plugin name, host or address (checked as
  `torrent-file-session.ts` does).
- **As built (2026-12-23):** `npm run e2e:search -w tools/e2e`
  (`search-session.ts`), in `e2e:browser-1` after `e2e:plugins`: **29 s** on
  this Mac, the site build and `wrangler dev` included. The TLS front and the focus probe it shares with `plugins-session.ts` are
  in `plugin-page.ts`; `stored-plugins.ts` writes plugins as the page keeps
  them. The harness's `pages` may be a function of the words.
  - Counters: the ones above and `search_resolve_failed`; at most 11 new
    names, about 31 in all.
  - Layout: ten states, `home-search`, `home-search-magnet-error` and
    `results*` (area `results`): about **24 s** more in `e2e:browser-2`. The
    whole suite: 110/110, 307 s of states.
  - The `plugins-*` layout states no longer go through the home page: with a
    plugin on, its box is called "Magnet link" only until the plugins are
    read, so waiting for that name was a race.
  - Five breaks made on purpose, each caught by `e2e:search`, and (a), (c),
    (e) by unit tests too: a late answer of a superseded pick used, a pasted
    magnet sent to a plugin, Back searching again, the words in a counter's
    name, late results joining the list.

### SP3-06 · (human) Try it

- **Do:** on a phone and a desktop: add, search, pick, back, turn off. The
  agent prepares the checklist, and a local stack with a fake plugin.
- **Start:** `npm run stack -w tools/e2e -- --search` (about 15 s; Ctrl-C
  stops it). It serves the built site on http://localhost:4321, prints the
  addresses of three fake plugins, a magnet to paste, and the `adb reverse`
  line for an Android phone on USB. An iPhone can't reach it: try there once
  the site is deployed, with the plugin of SP7.
- **Checklist,** on both, in light and dark:
  1. Home with no plugin: as before, plus "Search plugins". Add the three
     addresses; is it clear what you are adding, and from whom?
  2. Back: the box now searches. Type "films", Enter. The list comes after
     about 3 s: the line above it says "1 of 3 plugins failed", and below it
     are "Broken Index: answered with an error (503)" and Retry.
  3. Wait 6 s without touching: "Show 1 more result" appears and no row
     moves. Press it. Try the sort menu.
  4. Open "Night of the Living Dead": it plays. Back: same place, same row.
     Open "Big Buck Bunny", the last row: Back must come to the bottom.
  5. Open "Two files of noise" (a file list), and "Nobody.Has.This.One…"
     (fails in its row): read the texts, press Retry, then open another row.
  6. Search "nothing" in the field above the list. Then the browser's Back.
  7. Paste a magnet in either box: it opens. Turn every plugin off in
     another tab: the box takes magnets only.
  8. On the phone: does the keyboard cover anything, are the rows easy to
     hit, does the list jump under your finger at any time?
  9. **Changed in SP5-01 on the agent's recommendation, look at it:** the
     plugins that failed are named below the list and "Show more", not above.
     With many rows they are far down: is the status line enough to notice?
- **Done when:** the wording and the layout are accepted, or a list of
  changes exists.

---

## SP4 · Kit for authors

**Goal:** someone who has written a qBittorrent plugin can publish one here
in an afternoon.

**Read:** `docs/search-plugins.md`; `packages/search-plugin`; the
analysis § 4.7; `tools/README.md`.

**Suites:** `npm run verify`.

### SP4-01 · Kit

- **Touches:** `tools/search-plugin-kit/` (new workspace)
- **Do:** `definePlugin({ id, name, version, description, search, resolve })`
  returns a `Request → Response` handler that works in a Cloudflare Worker,
  Deno, Bun, and Node through a small adapter. It serves the manifest, CORS,
  `OPTIONS`, errors by status, a time limit, and validates its own output
  with `packages/search-plugin`. Helpers: `magnetFor(infoHash, name,
  trackers)` and `parseSize("1.4 GB")`. No runtime dependency outside this
  repository, and one bundled file that an author can copy.
- **Done when:** a plugin is one file with one function; the page's client
  (SP1-04) accepts what it serves, in a test.
- **As built (2026-12-23):** `@magnet-stream/search-plugin-kit`. Everything
  public is in `src/index.ts`, which imports the protocol package for every
  rule; `src/rules.ts` says which rule a field breaks, by asking the package
  again with one field at a time.
  - `definePlugin({ id, name, version, description?, search, resolve? }):
    { fetch(request): Promise<Response> }`. It throws at once on a field the
    site would refuse. `search({ query, cursor, signal })` returns `{ results,
    next? }`; `resolve({ ref, signal })` returns a magnet or `.torrent` bytes.
  - `magnetFor(infoHash, name, trackers?, webSeeds?): string | undefined`
    (40 hex or 32 base32; no v2), `parseSize(text): number | undefined`,
    `rateLimited(seconds?)`, `notFound()`, `indexFailed()` (429, 404, 502, to
    be thrown), `errorResponse(error): Response` for a wrapper such as a rate
    limit, `serve(plugin, { port?, host? }): Promise<{ url, close }>` for Node
    (it uses `process.getBuiltinModule`, so the file has no import).
  - `npm run build -w tools/search-plugin-kit` writes in `dist/` (not
    versioned) `search-plugin-kit.mjs`, `search-plugin-kit.d.mts` (from
    `index.ts`, by `transpileDeclaration`) and `check-plugin.mjs`.
  - Decisions: routes are the last segment of the path and the manifest's URLs
    are relative, so a plugin works under a personal path. Time limits are the
    page's less 3 s (12 and 17 s), answered 504 even if `search` ignores
    `signal`. Any other exception is 500; the log has its kind and first stack
    line, never its message. Results are sent as returned, so the page and the
    checker see them; what the page would drop is a `console.warn` with the
    rule, how many and the first index, in development and production alike.
    Only what would make the page refuse the whole answer is changed: results
    after the 200th, or over 2 MiB, are left out. `parseSize` counts KB and
    KiB as 1,024; one comma before three digits is a thousands separator, one
    point is decimal.
  - Not tried: Bun, Deno Deploy. Tried by hand: `wrangler dev`, `deno serve`
    (2.9.9), Node.

### SP4-02 · Example: Internet Archive

- **Touches:** `tools/search-plugin-kit/examples/internet-archive/`
- **Do:** the plugin of § 4.7 with a `wrangler.jsonc` to publish it. The
  user's words are escaped for the Archive's query syntax. Trackers as
  found in SP0-01.
- **Done when:** its tests run on recorded answers, offline; a manual
  command tries the live service. An agent doesn't deploy it.
- **As built (2026-12-23):** `plugin.ts`, `plugin.test.ts` (the answer in
  `recorded/` was taken that day), `wrangler.jsonc` with observability off,
  and `live.ts`: `npm run try-archive -w tools/search-plugin-kit [-- <term>]`
  serves the plugin and runs the checker on it against archive.org. From the
  kit's folder (`npx` runs a workspace's commands there): `npx wrangler dev -c
  examples/internet-archive/wrangler.jsonc`. `wrangler deploy --dry-run`,
  `wrangler dev` and the live check passed (50 results a page; no seeders, as
  expected). Nothing was deployed. An SP7 example takes the same files: the
  workspace's `tsconfig.json` and tests already include `examples/`.

### SP4-03 · Checker

- **Touches:** `tools/search-plugin-kit/src/check.ts`, root `package.json`
  (`npm run check-plugin -- <address> [--query <term>]`)
- **Do:** checks a published plugin as the page would: https, CORS on
  success and on errors, manifest, same origin, a search, its next page, a
  resolve, limits, time. One line per check, with what to change.
- **Done when:** every fault of the fake plugin gives a clear line and exit
  code 1; a good one gives 0.
- **As built (2026-12-23):** `npm run check-plugin -- <address> [--query
  <term>]` (default "big buck bunny"): `src/check-cli.ts` over `check(address,
  { query?, print, fetch?, seconds? }): Promise<failures>` in `src/check.ts`.
  Exit 0 passed (warnings allowed), 1 failed, 2 wrong usage. Lines start with
  `ok`, `warn` or `FAIL`. It asks: the address, redirects followed one by one;
  an unknown path; the search, its next page and a query of quotes and
  accents matching nothing; a resolve, and one with a `ref` never returned.
  For a list, each entry's manifest, not its search. It wants
  `Access-Control-Allow-Origin: *` exactly. Warnings: over 3 s, no seeders, no
  trackers, `Retry-After` not exposed, a next page with nothing new, a `ref`
  never returned answered 200, a `null` next. The faults are a table in
  `test/check.test.ts`; `fetch` there maps a public name to the fake plugin.

### SP4-04 · Guide for authors

- **Touches:** `docs/search-plugins.md` (section "Write a plugin")
- **Do:** from nothing to a published plugin: kit, local run, checker,
  publishing, a list on GitHub. The table from qBittorrent's functions to
  this protocol, and what to do for sites without magnets in the list.
- **Done when:** an agent with only this section and the kit writes a
  working plugin for a made-up index.
- **As built (2026-12-23):** § 14 of the specification. Tried outside the
  repository with the three built files: a plugin for a made-up index with
  refs, text sizes, `-1` seeders and Unix dates passed the checker under Node
  and `deno serve`; the section's own code blocks were run against stand-in
  answers, and the rate limit and secret under `wrangler dev`. The writer of
  the guide did this, not a fresh agent. § 7 now says `Retry-After` is read
  from 1 to 3600. Open for the human: how authors without the repository get
  the three files (a release, or the site itself).

---

## SP7 · Test plugin on real data

**Goal:** a plugin that works like one of qBittorrent's, on a Cloudflare
Worker of the human's, so the feature can be tried on real torrents. It is
a test tool: the site doesn't suggest it and doesn't ship it.

**Which plugin.** `torrentscsv`, one of the engines that come with
qBittorrent
([source](https://github.com/qbittorrent/search-plugins/blob/master/nova3/engines/torrentscsv.py)).
Checked on 2026-12-22: `https://torrents-csv.com/service/search?q=…&size=…`
answers JSON with info-hash, name, size, date, seeders and leechers, and
has further pages (`after=<next>`). It holds freely licensed films with
many seeders, which make the test set: Big Buck Bunny (474 seeders), Sintel
(272), Tears of Steel (94), Cosmos Laundromat (88).

Not chosen: Academic Torrents (its data has no seeders, and the 3.5 MB file
is too much for a free Worker), Internet Archive (few seeders, analysis
§ 3.1), and the well-known indexes that carry mostly unlicensed films. A
public service that searches those, under the human's own account, is an
exposure this project avoids (analysis § 7), and several are blocked by
court order in Italy.

**Read:** `docs/search-plugins.md`; "As built" of SP4; the source above.

**Suites:** `npm run verify`.

### SP7-01 · The plugin

- **Touches:** `tools/search-plugin-kit/examples/torrents-csv/` (new)
- **Do:** the behaviour of `torrentscsv.py` on the kit: search, magnet from
  the info-hash with public trackers, size, seeders, leechers, date. What
  the original doesn't do and the specification asks for: pages through
  `cursor` (`after`), and no `next` on the last page. The index returns a
  `next` even then, so a page shorter than asked is the last. The index is
  untrusted too: check its answer before using it.
  Write it from the API. If anything is copied from the original, such as
  its tracker list, keep its licence notice.
- **Done when:** the kit's checker passes against it.
- **Tests:** offline, on recorded answers for the test set above. One manual
  command asks the live index.
- **As built (2026-12-23):** `examples/torrents-csv/` of the kit: `plugin.ts`,
  `plugin.test.ts`, `recorded/` (that day's answers, cut to the four films),
  `live.ts` (`npm run try-torrents-csv -w tools/search-plugin-kit [-- <term>]`,
  "sintel" by default; it passed), `wrangler.jsonc`, `README.md`. Nothing was
  copied from `torrentscsv.py`. What the index does, read in its server's
  source (codeberg.org/heretic/torrents-csv-server) and, where the four films
  allow it, seen live:
  - **`size` is ignored** and a page is 25 results (source only: no film of the
    set has more than 3, so neither the page size nor a larger `size` could be
    tried). A page shorter than 25 is the last.
  - `after` is a clean cursor: results are ordered by `id` and it takes those
    after it, so pages don't overlap. `next` is the last `id`, also on the last
    page, and `null` on an empty one.
  - `q` under 3 bytes is a 400. Its words are joined with `&` into a Postgres
    `to_tsquery` as they are, so a double space or a bracket is a 500 (seen).
    The plugin sends letters and digits only, one space apart.
  - **Trackers:** of the original's ten, those that answered a scrape for the
    four films are in the VPS's `DEFAULT_TRACKERS` already, or gave the same
    counts as one of them. So with that configuration the magnet's trackers add
    nothing to this site's discovery. The plugin keeps three of them.

### SP7-02 · Ready to deploy, tried with the page

- **Touches:** the plugin's `wrangler.jsonc` and `README.md`; the root
  `package.json` if a command helps
- **Do:** a Worker configuration with no secret and no account id, with a
  rate limit per client address (as `apps/gateway/wrangler.jsonc` does) and
  no logging of queries. The README gives the exact commands to log in,
  deploy, check, watch and delete it. Then try the whole path locally: the
  plugin under `wrangler dev`, added to a local build of the site as a
  plugin on this computer, a search for a film of the test set, and the
  pick up to the file list.
- **Done when:** `wrangler deploy --dry-run` passes, the checker passes
  against `wrangler dev`, and "As built" says how far the local trial went
  and with what. An agent doesn't deploy.
- **As built (2026-12-23):** `wrangler.jsonc` has a limit of 60 requests a
  minute per address (`namespace_id` 2001: the gateway has 1001, and Workers of
  one account share a namespace's counters), `observability` off and
  `preview_urls` off. With the secret `ACCESS_TOKEN`, only `/<token>/…`
  answers; an empty one opens nothing. The README deploys with
  `--secrets-file`, so the published plugin is never open. The dry run passed;
  under `wrangler dev` with a token the checker passed on live data ("big buck
  bunny"), other paths were 404, and the 61st request of a minute was 429 with
  `Retry-After`. `deploy`, `secret put`, `tail` and `delete` need an account and
  were not run.
  - **The trial** went to playback, in Chromium 159: the site built locally,
    the gateway under `wrangler dev`, `services/seeders` with real trackers
    (its DHT logged that it could not bootstrap), the plugin on 127.0.0.1 with
    a token, "Share with peers" off. Searches took 0.2 s or less ("sintel": 3
    results, "big buck bunny": 1). From the pick to the player: 0.6 and 0.7 s,
    with no file list since each torrent has one video. **Sintel** (123 MB):
    native player, first frame 2.4 s after Play, 9 s of film in 10, complete
    15 s after the pick at 9.3 MB/s, 6 of 6 dials connected, 6 seeds. **Big
    Buck Bunny** (263 MB): the libmedia player, playing about 6 s after Play,
    10 s of film in 10, 48 % after some 16 s at 9.5 MB/s, complete in a first
    run within 90 s. The exported diagnostics held no term, plugin address or
    token. About 18 requests to the index in all.
  - **Not exercised on real data:** the merge (one plugin, distinct hashes),
    further pages, a file list, a failing plugin's texts, a real phone.
  - **Seen, and done in SP5-01:** on the plugins page "No
    plugins yet. Add one by its address…" stays under a plugin just found and
    not yet added (now not while something is found); a row's
    date is the day the torrent was made, not the film's, and nothing said
    which. (§ 14 of the specification had the gateway's `namespace_id` in its
    rate limit example: changed in the review, and it says why.)

### SP7-03 · (human) Deploy it and use it

- **Do:** deploy with the README's commands, run
  `npm run check-plugin -- https://<worker>/manifest.json`, add it in the
  site, search "sintel", play it. A Worker leaves from Cloudflare's
  addresses, which the index might refuse: the checker shows it.
- **Done when:** a film found by the plugin plays, or what stopped it is
  written here.
- **Steps:** `tools/search-plugin-kit/examples/torrents-csv/README.md`, from
  "Publish it" (five commands, then add the address in the site) and, if the
  checker answers 502, "If the index refuses Cloudflare's addresses".

---

## SP5 · Hardening and release

**Goal:** safe with hostile plugins, documented, live.

**Read:** the analysis § 7; every "As built" note.

**Suites:** `npm run verify`, `npm run e2e`.

### SP5-01 · Hostile plugin pass

- **Touches:** tests, and fixes where they are needed
- **Do:** go through the analysis § 7 line by line and prove each answer
  with a test: markup, control and right-to-left characters in titles, huge
  and endless bodies, thousands of results, magnets with `x.pe` or private
  web seeds, redirects to private addresses, a manifest that later changes
  origin, a stored record edited by hand. Then a review of the whole diff
  for the same questions, and an accessibility pass of the new screens
  (keyboard, names, focus, 44 px targets).
  Known so far: a name or title made only of invisible characters (U+200B,
  U+3164) is accepted; web seeds of about 8 KiB in one copy leave no room
  for trackers in the merged magnet; a list's entry that redirects to
  another host is added on one click, though the user saw the first host
  only; every "Add" button of a list has the same accessible name.
- **Done when:** each line of § 7 names its test in "As built"; a page
  under a hostile plugin still searches with the others.
- **As built (2026-12-23):** the answers of § 7 and their tests (`P/` is
  `packages/search-plugin/test/`, `S/` is `apps/web/src/lib/search/`,
  `e2e:search` its hostile section, on a 375 px phone):

  | line of § 7 | proved by |
  |---|---|
  | hostile JSON | `P/documents`, `P/property` ("nothing throws, whatever it is given", "results keep every limit…", "own keys named after the prototype change nothing"); `S/plugin-client` ("stops reading at 2 MiB, decompressed", "waits 15 s for the whole answer", also trickling); `S/search-run` ("doesn't go on for ever with a plugin that repeats itself", "stops at 1,000 rows"); `e2e:search` |
  | hostile titles | `P/documents` › text; `e2e:search` (markup, `svg onload`, right-to-left, stacked marks, invisible) |
  | reaching the home network | `P/address`; `S/plugin-client` ("checks that address again", "takes the address where the redirects end…", "refuses a manifest that later names another host…", "waits 20 s, and refuses a redirect"); `S/plugin-store` ("skips the records that break a rule…"); `e2e:plugins` (a loopback entry of a list) |
  | a list leads to another host | `S/add-plugin` › "from another host than the one shown"; `e2e:plugins` |
  | off or removed while its results show | `S/kept-search` ("asks nothing more of a plugin turned off meanwhile…"); `e2e:search` |
  | hostile magnets | `P/documents` ("rebuilds magnets…"), `P/merge`; `packages/engine/test/webseed.test.ts` ("no credentials, no private or loopback host…"); `services/seeders/src/netguard.rs` |
  | fake results | nothing to prove; `P/merge` ("gives a torrent found under several names the first plugin's…") |
  | a link `?q=…` | `flow/route`; `e2e:search` (with no plugin on it goes home, no request) |
  | search terms | `e2e:search` (exported diagnostics, console, title, everything the browser stores) |
  | addresses with a key | the same, for hosts, ports and paths; `e2e:plugins` (`?key=` never on screen). Nothing in `search/` or `flow/` calls `diagnostics.error` |

  With four hostile plugins on (one never ends its answer, one trickles it,
  one fails late, one sends bad titles), the good plugin's rows show in under
  5 s and never move: `e2e:search`.
  - **Fixed:** names and titles with nothing visible (refused, dropped);
    stacked combining marks that drew over the rows of other plugins (six in a
    row are kept); a list's entry on another host than shown added by one
    press; a plugin turned off or removed in another tab still asked by "Show
    more" and Retry; web seeds that left the trackers no room in a merged
    magnet (they now get half of it, or what they need); the same accessible
    name on every "Add" and Retry; a live region that read the counts of peers
    twice a second; "No plugins yet" beside a plugin just found; a date that
    didn't say of what (`title` and screen readers; no new visible label).
  - **Layout change for SP3-06:** the plugins that failed are below the list
    and "Show more", and the status line counts them.
  - `targetAddressSpace: "public"` is **not used**: analysis § 3.1.
  - **Left as they are:** a plugin can claim any number of seeders and so
    come first, and the first plugin of the list names a torrent that several
    found. 1,000 rows of the worst titles (512 characters, wide or
    full of dots) take 0.6 s to sort and 0.9 s to come back to, 2.5 and 4.1 s
    on a CPU four times slower; ordinary ones 0.08 and 0.12 s. The home
    page's own progress line still reads the counts aloud, as before.
  - **Tests changed with the behaviour:** `S/add-plugin` and `e2e:plugins`
    expected a redirected entry added on one press; `S/results-view`,
    `e2e:search` and the layout states had the old status text, button names
    and place of Retry. No suite of magnet mode changed.
  - The harness's fake plugin has a `trickle` fault. Five breaks made on
    purpose, each caught. Tried by hand and held, without a test: `.torrent`
    files made to be slow (deep, a million entries, 16 MiB: under 0.5 s).

### SP5-02 · Documentation and index

- **Touches:** `README.md`, `AGENTS.md` (layout, commands),
  `docs/README.md`, `docs/operations.md` (troubleshooting: "a plugin can't
  be reached"), `tools/README.md`, `apps/web/README.md`; this file and the
  analysis (status)
- **Do:** describe what is there now. `AGENTS.md` still lacks
  `packages/search-plugin` in its layout and, in its list of suites,
  "`e2e:plugins`: the search plugins page (add from an address or a list,
  on/off, remove; public names mapped to local fake plugins)" and
  "`e2e:search`: search, results and picks, with fake plugins and peers",
  and in its commands "`npm run stack -w tools/e2e -- --search`: the built
  site on :4321 with fake search plugins and films that play". Propose to the human, in "As built",
  the lines `docs/architecture.md` would need.
- **Done when:** the docs describe the feature as built and nothing says
  "proposal" any more.
- **As built (2026-12-23):** `docs/operations.md` has "A search plugin can't
  be reached" and "Give the kit to plugin authors" (a GitHub release made by
  hand; none exists, so § 14 of the specification still says to build the
  files). `AGENTS.md` was edited apart, with the lines above and below; one
  more would help, in the row of `tools/spike`: "and what Chromium lets a page
  ask of a plugin (`search/`)".
  - **Proposed for `docs/architecture.md`** (the human's):
    - *Summary*, last paragraph: "Search is optional and not ours: the user
      adds search plugins, small web services hosted by third parties, and the
      page asks them directly from the browser. A picked result opens as a
      pasted magnet. The site ships no plugin."
    - *Target architecture*, one row or bullet: "Search plugins (third
      parties): `GET` over https with CORS, JSON validated and rebuilt in the
      page; no request passes through the gateway or the VPS, so they add
      nothing to the request budget."
    - *Storage and database*: "Installed plugins: localStorage
      (`mw-search-plugins`), at most 20. Search terms are not stored."
    - *Risks*: "A hostile or dead plugin: strict limits on size and time, text
      only, one origin per plugin, no private host; the other plugins' results
      don't wait for it. What a plugin finds is between the user and its
      host."
- **From SP4, for `AGENTS.md`:** in the layout, "`tools/search-plugin-kit` |
  for plugin authors: `definePlugin` and a Node adapter, the checker, the
  build of the one-file kit, `examples/` (Workers)"; in the commands, "`npm run
  check-plugin -- <address> [--query <term>]`" and "`npm run build -w
  tools/search-plugin-kit`".

### SP5-03 · (human) Go live

- **Do:** use the test plugin of SP7 on the deployed site, from a phone and
  a desktop. Decide SP-D7.

---

## SP6 · qBittorrent bridge (optional, on hold until SP-D7)

**Goal:** a user who runs one container can use their qBittorrent `.py`
plugins here.

To be split into tasks if it is chosen. Outline:

- `tools/qbt-bridge/`: a small Python service in a Docker image. The user
  puts `.py` engines in a folder; the bridge serves a list with one
  manifest per engine, search through the engine's `search()`, and resolve
  through its `download_torrent()`.
- Engines are third-party code: a container without privileges, one process
  per search with time and memory limits, bound to loopback unless
  configured otherwise. The repository ships no engine.
- It depends on SP-D5: on the user's computer it is a loopback plugin.
  Otherwise it needs a host with https, and then a personal address,
  because anyone who knows it can search through it.
- Search only at first: engines that need cookies or a login come later.
