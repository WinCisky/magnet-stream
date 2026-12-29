# Technical analysis: search plugins

Status: **decided 2026-12-22** (§ 9) and **built**; not deployed yet. Left to
the human: trying it on a phone and a desktop (SP3-06), deploying the test
plugin (SP7-03) and the site (SP5-03), and SP-D7. The work, with what was
built, is in `docs/decisions/search-plugins-tasks.md`; the protocol as built
is `docs/search-plugins.md`, the screens `docs/design.md` §§ 5.1 and 5.6 to 5.8.

Facts are marked **verified** (seen in this repository's code, or checked
with a request on 2026-12-22), **from docs** (read in the source named), or
**to verify** (an assumption that task SP0-01 had to settle: § 3.1). Anything not
marked is reasoning.

## 1. What is asked

1. The user can add search plugins, in the spirit of qBittorrent's
   ([unofficial list](https://github.com/qbittorrent/search-plugins/wiki/Unofficial-search-plugins)).
2. With at least one plugin, the home bar takes a **search term** instead
   of a magnet. An intermediate step lists the matching torrents. Picking
   one goes on exactly as if its magnet had been pasted.
3. Plugins are hosted by third parties and are optional. The user decides,
   and adding or removing one is easy: type the address where they live.

## 2. How qBittorrent does it, and what carries over

A qBittorrent plugin is a Python file. The app runs it on the user's
machine and it prints one line per result (from docs,
[How to write a search plugin](https://github.com/qbittorrent/search-plugins/wiki/How-to-write-a-search-plugin)).

| qBittorrent | here |
|---|---|
| class attributes `name`, `url`, `supported_categories` | the manifest: `id`, `name`, `description`, `version` |
| `search(what, cat)` | `GET <search>?q=…` |
| `link\|name\|size\|seeds\|leech\|engine_url\|desc_link\|pub_date` | a JSON result: `magnet` or `ref`, `title`, `size`, `seeders`, `leechers`, `published` |
| `download_torrent(url)`, for sites whose list page has no magnet | `GET <resolve>?ref=…`, asked only for the result the user picks |
| `-1` for an unknown number | the field is left out |
| a `.py` per plugin, most on `raw.githubusercontent.com` | a manifest per plugin, plus an optional list file that names several |
| "not guaranteed to be safe […] review the script before installing" | no third-party code runs on the user's side (§ 3) |

## 3. The main decision: what a plugin *is*

qBittorrent is a desktop program: it can fetch any site and run Python. A
web page can do neither. A page reads another site's response only if that
site sends CORS headers, and torrent indexes mostly don't:

| index | readable from our page? (verified, one request each) |
|---|---|
| Internet Archive (`advancedsearch.php`) | yes: `Access-Control-Allow-Origin: *`, and results carry the info-hash (`btih`) |
| Linux Tracker | no CORS header |
| Academic Torrents | no CORS header |

So something outside the browser has to fetch most sites. The options:

| option | how | verdict |
|---|---|---|
| **A. HTTP service** | the plugin is a small web service on its author's host. It fetches and parses the site; our page asks it with `fetch` and gets JSON | **recommended** |
| B. JavaScript run in our page | the plugin's code is downloaded and run in a sandboxed frame or worker | no: it still can't read sites without CORS, so it needs a proxy that fetches any URL. That is an open proxy on our VPS, already refused for `.torrent` URLs (IMP-01, `docs/improvements.md` in the git history). It also runs third-party code beside the user's data |
| C. Code run on our VPS | the VPS downloads and runs plugins | no: remote code execution by design, one user's plugin affects all the others, and our server's address does the searching |
| D. Declarative file (URL template plus field mapping) | a static JSON file; our page makes the requests | too narrow alone: it only works for sites with CORS |

**Option A** is the model of Stremio's add-ons: a `manifest.json` at an
address the user pastes, and JSON answers with CORS open to all
([protocol](https://unpkg.com/stremio-addon-sdk@1.6.10/docs/protocol.md)).

What it gives:

- **Nothing on our servers changes.** The gateway and the VPS are not
  involved: no cost, no new abuse surface, no searches through our address.
- **No third-party code** in the page. A plugin can only return data, and
  the page validates all of it.
- **No update mechanism.** The author updates the service.

What it costs, to accept knowingly:

- **qBittorrent's `.py` files don't work as they are.** Each needs a
  service in front of it. SP4 gives authors a kit (the parsing part of a
  plugin is what remains to write) and SP6, optional, is a bridge that a
  user runs to expose existing `.py` engines through this protocol.
- **A plugin needs a host that runs code**, not only static files. A free
  Cloudflare Worker is enough.
- **The plugin's host sees the search terms and the user's IP address.**
  The page says so before adding it.

### 3.1 Facts checked in Chromium (SP0-01)

**Verified** on 2026-12-22 with Chromium 159.0.8154.6 (Chrome for Testing,
headless, macOS), by `node tools/spike/search/check.ts`: a page over https
with the headers of `apps/web/public/_headers`, and scriptable servers on
other origins.

**1. CORS under COEP `require-corp`: works.** With
`Access-Control-Allow-Origin: *` and no `Cross-Origin-Resource-Policy`, the
page reads the answer while `crossOriginIsolated` is true. (A `no-cors`
request to the same address fails, so COEP was in force.) The plugin
receives a plain `GET`: no preflight, cookie or referrer, but `Origin` with
the site's address.

**2. What `fetch` gives:**

| case | the page sees |
|---|---|
| no CORS header; or nothing listens; or an error status without CORS | the same `TypeError: Failed to fetch` for all: they can't be told apart |
| an error status with CORS | a response with its `status` |
| no answer, `AbortSignal.timeout()` | `TimeoutError`, distinct from the above |
| redirect, `redirect: "error"` | `TypeError: Failed to fetch`, as if unreachable |
| redirect, `redirect: "follow"` | the final address in `response.url`, and `redirected: true`, across origins too |
| redirect whose own answer lacks CORS, `"follow"` | `TypeError`; the target is never asked. Authors must be told |
| `Retry-After` | `null`, unless `Access-Control-Expose-Headers: Retry-After` is there |
| endless body, 1 MiB limit through the reader | the transfer really stops: the server saw the connection close at once and had sent 1.06 MiB. `reader.cancel()` and `AbortController.abort()` do the same |
| gzip body | the reader counts decompressed bytes, so a small compressed answer can't get past the limit |

**3. From the https page to `http://127.0.0.1`: allowed, after a
permission.** All the servers of the check are on loopback, where Chromium
asks nothing. `--ip-address-space-overrides` declares the page's address
public. That it took effect is visible: without the flag the same request
passes with no permission, and with it Chromium's error names the
"`loopback` address space".

| permission `loopback-network` | plain `fetch` | with `targetAddressSpace: "loopback"` |
|---|---|---|
| granted | works | works |
| denied, or nobody answers (headless denies by itself) | `TypeError`; the server receives nothing | same |

- `http://127.0.0.1`, `http://localhost` and `http://[::1]` behave alike.
  None is blocked as mixed content, and **none needs
  `targetAddressSpace`**. `"local"` is wrong for them and always fails.
- The page can't tell a refused permission from a plugin that isn't
  running. The plugin still needs CORS. There is no preflight.
- With the permission granted, a public plugin that redirects to loopback,
  or a public name that resolves to it, gets through. Adding
  `targetAddressSpace: "public"` stops both, and the loopback server
  receives nothing. **Not used** (SP5-01, Chromium 159): behind an HTTP proxy
  Chromium doesn't know a server's address space ("target IP address space of
  `public` yet the resource is in address space `unknown`"), so every public
  plugin fails there. A browser that doesn't know the value throws (Safari
  26.2 did for `"loopback"`,
  [WebKit 304164](https://bugs.webkit.org/show_bug.cgi?id=304164)); that could
  be detected, the proxy can't. What it would prevent is small: one `GET`
  without credentials, whose answer is refused, and only for a user who has
  let the site reach their computer.

**Not verified: the prompt itself.** Headless shows none. Unknown: its
words, whether the request waits while it is open, and what dismissing it
leaves behind. By hand, on a desktop:

1. `node tools/spike/search/check.ts --prompt`. A window opens and makes one
   request; a prompt should appear near its address bar.
2. Note its words. Wait 20 s, then press Allow. The terminal prints the
   outcome with its time: about 20,000 ms means that the wait counts.
3. Run it again and press Block, then again and close the prompt. The
   terminal prints the outcome and the permission left behind.

**Other browsers, from docs, not tried.** Chrome asks since version 142
([blog](https://developer.chrome.com/blog/local-network-access)) and split
the permission in two, `local-network` and `loopback-network`, in 145.
Firefox has the same kind of prompt
([policy](https://firefox-admin-docs.mozilla.org/reference/policies/localnetworkaccess/));
from which version for everyone is unclear. Safari treats http on loopback
as mixed content
([WebKit 171934](https://bugs.webkit.org/show_bug.cgi?id=171934), still
open, with reports of blocked users in 2026).

**4. Internet Archive torrents: found, but mostly not playable.**
**Verified** the same day by `node tools/spike/search/archive.ts`, which runs
the example of `docs/search-plugins.md` § 9 as printed. The search works
(50 results and a next page). For the first 10 results of two searches
("night of the living dead", "charlie chaplin"), asked to the Archive's own
tracker:

- 3 of 20 torrents had a seeder. 12 to 14 of 20, depending on the run, had no
  peer at all.
- No peer was on the Archive's network (its address ranges and reverse DNS):
  it doesn't seed there, it counts on web seeds.
- Those web seeds **can't be read by a page**: neither
  `archive.org/download/…` nor the server it redirects to sends a CORS
  header.

A `.torrent` through `resolve` is better than a bare magnet, by one step
only: its file list needs no peer (6 files read from a 4.5 KB file), and the
plugin's service can fetch it although the page can't. The video still has
nowhere to come from, so the user sees a file list and then a player that
waits, instead of "No peers were found".

**Not verified:** a file list from a bare Archive magnet through the live
swarm. `npm run stack` can't do it, since its peers are fake, and the swarm's
peers are private people's computers, which this check didn't contact. By
hand: paste one of the 3 magnets with a seeder on the deployed site.

## 4. Plugin structure (protocol v1)

The specification is `docs/search-plugins.md`, written to be handed to
plugin authors. **It wins over this section**, which keeps the reasons.

### 4.1 The address

The user types one address. It answers with one of two JSON documents:

- a **manifest**: one plugin;
- a **list**: several plugins, each with the address of its manifest. A
  list is a static file, so it can live on GitHub raw or Pages (verified:
  `raw.githubusercontent.com` sends `Access-Control-Allow-Origin: *`; it
  answers `text/plain`, so the content type is not checked).

```json
{
  "schema": "magnet-stream.search-list/1",
  "name": "Example plugins",
  "plugins": [
    {
      "name": "Internet Archive",
      "description": "Public-domain and freely shared films.",
      "manifest": "https://ia-search.example.org/manifest.json"
    }
  ]
}
```

### 4.2 The manifest

```json
{
  "schema": "magnet-stream.search-plugin/1",
  "id": "org.example.internet-archive",
  "name": "Internet Archive",
  "version": "1.0.0",
  "description": "Public-domain and freely shared films from archive.org.",
  "search": "/search",
  "resolve": "/resolve"
}
```

| field | required | rule |
|---|---|---|
| `schema` | yes | exactly this string; another number means "made for a newer version of this site" |
| `id` | yes | `[a-z0-9.-]`, 3 to 64 characters |
| `name` | yes | 1 to 60 characters |
| `version` | yes | 1 to 32 characters, shown only |
| `description` | no | at most 300 characters |
| `search` | yes | URL, relative to the manifest or absolute |
| `resolve` | only if results use `ref` | same |

**One plugin, one origin.** `search` and `resolve` must have the
manifest's origin. The host the user agreed to is then the only one ever
contacted, and a changed manifest can't redirect searches elsewhere.

**Keys and accounts.** The site has no field for them. A service that needs
a key gives each user a personal address (`https://host/<token>/manifest.json`),
as Stremio add-ons do. An address is therefore treated as a secret: never
in logs, diagnostics or error reports.

### 4.3 Search

```
GET <search>?q=night+of+the+living+dead
GET <search>?q=night+of+the+living+dead&cursor=<next of the previous page>
```

```json
{
  "schema": "magnet-stream.search-results/1",
  "results": [
    {
      "title": "Night of the Living Dead (1968) 1080p",
      "magnet": "magnet:?xt=urn:btih:…",
      "size": 1503238553,
      "seeders": 120,
      "leechers": 4,
      "published": "2008-05-30"
    },
    { "title": "Another release", "ref": "/torrent/12345" }
  ],
  "next": "2"
}
```

| field | rule |
|---|---|
| `title` | required, 1 to 512 characters |
| `magnet` or `ref` | exactly one. `ref` is opaque to us, at most 1,024 characters |
| `size` | bytes, integer ≥ 0; left out when unknown |
| `seeders`, `leechers` | integers ≥ 0; left out when unknown |
| `published` | ISO 8601 date or date-time |
| `next` | opaque cursor, at most 512 characters; left out on the last page |

Unknown fields are ignored, so the format can grow without a new version.
The site plays video, so a plugin should return only torrents likely to
contain one.

### 4.4 Resolve

`GET <resolve>?ref=<ref>`, only for the result picked. The answer is
either `{ "magnet": "magnet:?…" }` or the bytes of a `.torrent` file
(`Content-Type: application/x-bittorrent`), which then takes the same path
as a file dropped on the home page.

### 4.5 HTTP rules

- `https` only. `http` is allowed for a loopback address that the user
  typed (a plugin on their own computer), never for one named by a list or
  reached by a redirect from a public address. The request is a plain
  `fetch`, without `targetAddressSpace` (§ 3.1).
- `Access-Control-Allow-Origin: *` on every response, errors included.
- Requests are plain `GET`s without custom headers (no preflight),
  cookies or referrer.
- Errors by status: `429` (with `Retry-After`, readable by the page only if
  `Access-Control-Expose-Headers` names it), `4xx`, `5xx`. The page writes its own words and never shows a plugin's error text.

### 4.6 Limits the page enforces

| what | limit |
|---|---|
| list / manifest / results page / resolved `.torrent` | 256 KiB / 64 KiB / 2 MiB / the existing `MAX_TORRENT_BYTES` |
| plugins in a list / installed | 100 / 20 |
| results per page / shown per search | 200 / 1,000 |
| time for a manifest or list / search / resolve | 10 s (60 s for a loopback address that is being added, § 3.1) / 15 s / 20 s |
| query | 200 characters |

Bodies are read as a stream and aborted at the limit; `Content-Length` is
not trusted. A bad document fails that plugin only. One bad result is
dropped and the rest are kept.

### 4.7 What writing one looks like

A sketch, written before the kit. The kit as built, with its guide, is in
`docs/search-plugins.md` § 14.

```ts
export default definePlugin({
  id: "org.example.internet-archive",
  name: "Internet Archive",
  version: "1.0.0",
  async search({ query, cursor, signal }) {
    const page = Number(cursor ?? 1);
    const url = new URL("https://archive.org/advancedsearch.php");
    url.searchParams.set("q", `(${plainWords(query)}) AND mediatype:movies AND btih:*`);
    for (const f of ["identifier", "title", "btih", "item_size", "publicdate"]) url.searchParams.append("fl[]", f);
    url.searchParams.set("rows", "50");
    url.searchParams.set("page", String(page));
    url.searchParams.set("output", "json");
    const { response } = await (await fetch(url, { signal })).json();
    return {
      results: response.docs.map((d) => ({
        title: d.title,
        magnet: magnetFor(d.btih, d.title),
        size: d.item_size,
        published: d.publicdate,
      })),
      next: page * 50 < response.numFound ? String(page + 1) : undefined,
    };
  },
});
```

## 5. How it works in the page

```
 home bar ──q──▶ search run ──GET──▶ plugin A (its own host)
                    │        ──GET──▶ plugin B
                    ▼
              validate · normalise · merge by info-hash · sort
                    ▼
              results step ──pick──▶ resolve (only for a ref)
                    ▼
              runVerification(magnet | .torrent)   ← today's code, unchanged from here
                    ▼
              file select / player
```

- **Protocol code** lives in a new package, `packages/search-plugin`
  (types, limits, validators). The site, the test plugin, the kit and the
  checker for authors share it, so an author's check and the page agree.
- **Page code** lives in `apps/web/src/lib/search/`: the store, the client,
  the search run. It imports nothing from the player or the torrent
  session.
- **Storage:** `localStorage`, key `mw-search-plugins`. It holds a few
  small records and is read synchronously, so the home page knows its mode
  at once. A record has the manifest's address, its validated fields, and
  on/off. Read back as untrusted, like every stored value here.
- **Merging:** results with the same info-hash become one row: the highest
  seeder count, the trackers of all (within the magnet's 8 KiB), the names
  of the plugins that found it. A `ref` has no hash and is never merged.
- **Magnets are rebuilt** with `parseMagnet` and `magnetUri`. That drops
  `x.pe` peer addresses, so a plugin can't choose what our gateways dial.
- **`magnet-flow.svelte`** today returns to the home step while it looks a
  magnet up. From the results the wait must show there, so that logic is
  separated first (SP3-01), with no change in behaviour.

## 6. The user's side

First wireframes. **`docs/design.md` §§ 5.1, 5.6, 5.7 and 5.8 are the final
ones and win over this section.** What changed there: a picked row shows its
progress and its error in the row, not below the toolbar, which can be out of
sight; the plugins that failed are named below the list, where they move no
row; the button beside the address field is "Find", because "Add" is what
confirms; the results page has a "Search" button. Only existing primitives
are used.

### 6.1 Home

```
no plugin on (today)                     at least one plugin on
+----------------------------------+     +----------------------------------+
| Paste a magnet link, or drop a…  |     | Search for a video, or paste a…  |
| Enter to search  [.torrent] (^)  |     | Enter to search  [.torrent] (^)  |
+----------------------------------+     +----------------------------------+
[Preferences v] [Search plugins]         [Preferences v] [Search plugins · 2]
```

- The mode follows the plugins that are **on**. Turning them all off brings
  the magnet bar back without removing anything.
- In search mode the bar is first of all a search. A magnet pasted there
  **opens anyway**, as in magnet mode, and is never sent to a plugin
  (SP-D2). The placeholder says both: "Search for a video, or paste a
  magnet link".
- The `.torrent` button, Library, History and `?magnet=` addresses work in
  both modes.

### 6.2 Results (`?q=…`)

```
+--------------------------------------------------------------+
|[H]                                                       [o] |
| Search results                                               |
| [(s) night of the living dead                              ] |
| 84 results · 2 of 3 plugins answered       [Sort: Seeders v] |
| Example Index: no answer                            [Retry]  |
|+------------------------------------------------------------+|
|| Night of the Living Dead (1968) 1080p                      ||
|| 1.4 GB · 120 seeders · 4 leechers · 2008 · Internet Archive ||
|+------------------------------------------------------------+|
| [Show 24 more results]                                       |
+--------------------------------------------------------------+
```

- **Rows never move under the pointer.** The list appears when every plugin
  has answered or 3 s after the first results. Whatever comes later waits
  behind "Show N more results".
- Picking a row shows a spinner in it and the lookup's progress line below
  the toolbar. A failure (no peers, no video) stays on this page with
  Retry, and the other rows stay usable.
- Back from the player returns to the same list without searching again.
- Order: seeders (default), size, newest. Unknown values go last.

### 6.3 Search plugins (`?plugins`)

```
+--------------------------------------------------------------+
|[<- Back]                                                 [o] |
| Search plugins                                               |
| Plugins are made and hosted by others. A plugin that is on   |
| sees what you search for and your IP address.                |
| [ Address of a plugin or a plugin list              ] [Add]  |
|+------------------------------------------------------------+|
|| Internet Archive                               (on)  [del] ||
|| ia-search.example.org · 1.0.0                              ||
|+------------------------------------------------------------+|
+--------------------------------------------------------------+
```

- A manifest's address shows that plugin with its host, and "Add" confirms.
  A list shows its plugins, each with its own "Add"; **nothing is added or
  turned on by the list itself**.
- A plugin is on as soon as it is added. A `Switch` turns it off and
  `ConfirmDelete` removes it.
- Empty state: "No plugins yet. Add one by its address to search from the
  home page." It suggests none.

## 7. Security and privacy

| risk | answer |
|---|---|
| hostile JSON (huge, deep, wrong types) | limits of § 4.6, field-by-field validation, results are plain objects built by us |
| hostile titles (markup, control or right-to-left override characters) | rendered as text only; control and bidi override characters removed, combining marks limited, nothing visible = dropped; at most 512 characters |
| a plugin used to reach the user's home network | `https` and public hosts only (`publicHost`), same origin as the manifest, redirects refused on search and resolve; loopback only if typed by the user. The browser's own permission stands behind it: without it nothing reaches loopback. Once the user has granted it for a local plugin, a public plugin's manifest redirect, or a public name that resolves to loopback, can send one `GET` there (verified, § 3.1); the answer is refused after the fact. `targetAddressSpace: "public"` would stop it, but breaks every plugin behind a proxy (§ 3.1) |
| a list shows one host and leads to another | the row then shows the real host, and a second press is needed to add it (design § 5.7) |
| a plugin turned off or removed while its results are shown | asked for nothing more, and what it still sends is dropped |
| hostile magnets | `parseMagnet`, rebuilt, no `x.pe`; the engine's filters on trackers and web seeds apply as today |
| fake results (wrong name for a torrent) | not detectable before opening. The file list from the verified metadata is shown, as for any magnet |
| a link `?q=…` makes the page search | same exposure as `?magnet=` today: only the user's own plugins are asked |
| search terms are personal | never stored or logged by us, not even outside Incognito; they are in the page's address, so in the browser's history, as magnets are |
| plugin addresses may hold a key | never in diagnostics. `scrub()` keeps a URL's path (verified, `stats.ts`), so addresses must not reach `diagnostics.error` at all |

Each line's test is named in the tasks file, SP5-01, "As built".

**Legal exposure.** The site ships no plugin, no list and no suggestion of
where to find them; its documentation and tests use freely distributable
content only. What a plugin finds is between the user and its host, as with
qBittorrent.

## 8. Risks

| risk | likelihood | mitigation |
|---|---|---|
| few plugins exist, since authors must run a service | high at the start | the kit, a working example and a checker (SP4); the qBittorrent bridge (SP6) |
| a plugin forgets CORS and the user sees only "can't reach it" (a page can't tell the two apart) | high | the message names both causes; the checker tests CORS first |
| Chrome asks permission for a page that contacts the user's own computer (Local Network Access, from Chrome 142, [from docs](https://developer.chrome.com/blog/local-network-access)) | certain for loopback plugins only | a plain `fetch` is enough (§ 3.1). The page says beforehand that the browser may ask, and allows 60 s instead of 10 s for the address of a loopback plugin, since the prompt may be open meanwhile |
| the Internet Archive example finds torrents that don't play (§ 3.1) | certain | the specification says so; the real use goes through the test plugin of SP7, whose index has seeded, freely licensed films |
| the results step complicates `magnet-flow.svelte`, which has no unit test | medium | routes and lookup state move to tested modules before the feature (SP2-01, SP3-01) |
| new screens lengthen the layout suite (12 min cap inside, 25 min CI job) | medium | measure in SP2-04; move a suite between CI groups if needed |

## 9. Decisions

SP-D1 to SP-D3 were decided by the human on 2026-12-22. For SP-D4 to SP-D6
the human started the work without commenting on the recommendation, so it
stands; they can still be changed.

| id | question | decision |
|---|---|---|
| SP-D1 | What a plugin is (§ 3) | **A**: a small web service hosted by its author. **Decided** |
| SP-D2 | A magnet pasted while plugins are on | it **opens anyway**; searching stays the bar's main use while a plugin is on. **Decided** |
| SP-D3 | What decides the bar's mode | plugins that are **on**, not merely installed. **Decided** |
| SP-D4 | Where the plugins page opens from | a `ghost sm` button beside "Preferences" (recommendation) |
| SP-D5 | Plugins on the user's own computer (`http://localhost`) | **yes, in v1**, for an address the user types (outcome of SP0-01, § 3.1). A plain `fetch`, no `targetAddressSpace`. It works in Chromium after one permission; Firefox is untried; in Safari it probably doesn't work, and the page's error says what to check. The prompt's words are still to be seen by the human |
| SP-D6 | Keys for private sites | personal addresses only, no key fields (recommendation) |
| SP-D7 | qBittorrent bridge (SP6) | open: after SP5, with the feature in use |

## 10. Not in v1

Categories, per-plugin filters, saved searches, plugin icons, links to a
result's page, Torznab (Jackett, Prowlarr) as a native format, a public
directory of plugins. Each can be added later without breaking the
protocol: unknown fields are ignored.
