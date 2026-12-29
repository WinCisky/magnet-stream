# Search plugin specification, version 1

For anyone who wants to write a search plugin. You need nothing else from
the project: a complete, working example is in § 9, and § 14 goes from
nothing to a published plugin with a small kit.

## 1. In short

A search plugin is **a small web service that you host**. The user pastes
its address in the site. From then on, when they search, the site's page
asks your service and shows the torrents it returns. When they pick one,
it opens as if they had pasted its magnet link.

You write two answers, both JSON over `GET`:

| request | answer |
|---|---|
| your **manifest** (`/manifest.json`) | who you are, and where to search |
| your **search** (`/search?q=…`) | the matching torrents |

A third one, **resolve**, is only for indexes whose result list has no
magnet links (§ 6). A **list** file can name several plugins (§ 4).

What to know before starting:

- **The user's browser calls you directly.** Every response must carry the
  CORS header `Access-Control-Allow-Origin: *`, or the browser hides it
  from the page. It is the most common mistake.
- **You only return data.** None of your code runs in the site.
- **The site plays video.** Return torrents likely to contain one.

"Must" marks what the site checks: an answer that breaks it is refused.
"Should" marks what makes a plugin pleasant to use.

## 2. The address

The user types one address. It must answer `200` with a manifest (§ 3) or
a list (§ 4). It must be `https`, with no user name or password in it. It
may redirect: the address where the redirects end becomes the plugin's
address. The redirect answers need the CORS header too (§ 7): without it
the browser stops at the first one.

`http` is accepted only for a plugin on the user's own computer
(`http://127.0.0.1:<port>` or `http://localhost:<port>`), typed by the
user. It needs the CORS header like any other. Chrome and Edge ask the user
once for permission to reach apps on their device, and hide your service
from the page until they accept. Firefox is expected to do the same. Safari
may refuse such an address altogether: for its users, host the plugin on
`https`.

**Keys and accounts.** The site has no field for an API key or a password.
If your service needs one, give each user a personal address, such as
`https://plugin.example.org/<their token>/manifest.json`, from a page of
yours. The site treats the address as private: it stays in the user's
browser and is left out of reports.

## 3. The manifest

```json
{
  "schema": "magnet-stream.search-plugin/1",
  "id": "org.example.internet-archive",
  "name": "Internet Archive",
  "version": "1.0.0",
  "description": "Public-domain and freely shared films from archive.org.",
  "search": "/search"
}
```

| field | required | rule |
|---|---|---|
| `schema` | yes | exactly `magnet-stream.search-plugin/1` |
| `id` | yes | 3 to 64 characters among `a-z`, `0-9`, `.` and `-`. Use a domain you own, reversed. Keep it the same across versions |
| `name` | yes | 1 to 60 characters, shown to the user |
| `version` | yes | 1 to 32 characters, shown to the user |
| `description` | no | at most 300 characters, plain text |
| `search` | yes | URL of the search, absolute or relative to the manifest |
| `resolve` | only if you use `ref` (§ 6) | URL, same rules |

`search` and `resolve` must be on the **same origin** as the manifest
(scheme, host and port). The user agrees to one host, and only that host
is ever contacted.

The URLs may have a query of their own (`/search?lang=en`): the site adds
its parameters to it.

You release a new version by changing your service. The page reads the
manifest only when a user adds the plugin, so **keep the addresses of `search`
and `resolve` working**: those who added it before go on using them. The rest
of a new manifest reaches them when they add the plugin again.

## 4. A list of plugins (optional)

One address for several plugins. It can be a static file, for example on
GitHub Pages or `raw.githubusercontent.com`, which send the CORS header.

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

| field | required | rule |
|---|---|---|
| `schema` | yes | exactly `magnet-stream.search-list/1` |
| `name` | yes | 1 to 60 characters |
| `plugins` | yes | 1 to 100 entries |
| `plugins[].name` | yes | 1 to 60 characters |
| `plugins[].description` | no | at most 300 characters |
| `plugins[].manifest` | yes | URL of the manifest, absolute or relative to the list. Any `https` host; never the user's own computer |

The user chooses which plugins to add. A list adds nothing by itself. An
entry that breaks a rule can't be added, and the others can. If `schema`,
`name` or `plugins` itself is wrong, the whole list is refused.

The user sees the host of each `manifest`. If it redirects to another host,
the site shows that one and asks for a second click: give the address where
it ends.

## 5. Search

```
GET /search?q=night+of+the+living+dead
GET /search?q=night+of+the+living+dead&cursor=2
```

| parameter | meaning |
|---|---|
| `q` | what the user typed: 1 to 200 characters, tidied like any text (§ 8), UTF-8, URL-encoded. **Treat it as untrusted text**: escape it for the index you query |
| `cursor` | absent for the first page; then the `next` of your previous page, unchanged |

```json
{
  "schema": "magnet-stream.search-results/1",
  "results": [
    {
      "title": "Night of the Living Dead (1968) 1080p",
      "magnet": "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Night+of+the+Living+Dead&tr=udp%3A%2F%2Ftracker.example.org%3A1337%2Fannounce",
      "size": 1503238553,
      "seeders": 120,
      "leechers": 4,
      "published": "2008-05-30"
    },
    {
      "title": "Night of the Living Dead (1968) 720p",
      "ref": "/torrent/12345"
    }
  ],
  "next": "2"
}
```

| field | required | rule |
|---|---|---|
| `schema` | yes | exactly `magnet-stream.search-results/1` |
| `results` | yes | at most 200 per page; `[]` when nothing matches |
| `next` | no | 1 to 512 characters, any text you like. Leave it out on the last page |
| `title` | yes | 1 to 512 characters, plain text |
| `magnet` | this or `ref` | a magnet link of at most 8,192 characters with a `urn:btih:` (40 hex digits or 32 base32 characters) or `urn:btmh:` info-hash |
| `ref` | this or `magnet` | 1 to 1,024 characters that mean something to your `resolve` |
| `size` | no | bytes, an integer from 0 |
| `seeders`, `leechers` | no | integers from 0 |
| `published` | no | when the torrent was published, not the film: `2008-05-30`, or a date and time with its zone: `2008-05-30T18:00:00Z` |

- Each result has **exactly one** of `magnet` and `ref`. A `ref` breaks the
  rule when the manifest has no `resolve`.
- **Leave out what you don't know.** Don't send `-1`, `null` or `"N/A"`.
- Put trackers in the magnet (`tr=`) when you know them: peers are found
  sooner. Peer addresses (`x.pe=`) are removed.
- Put web seeds in it (`ws=`) when the index has them. The browser reads
  them directly, so they only help if they are `https` and send
  `Access-Control-Allow-Origin` on the file **and on any redirect to it**.
  Check with `curl -iL -H 'Origin: https://example.org' -r 0-99 '<file>'`.
- Send `seeders` whenever the index has it. A torrent that nobody is seeding
  and that has no usable web seed is found, but doesn't play.
- A result that breaks a rule is dropped and the others are kept. If the
  document itself is wrong (`schema`, `results`), the whole answer is. A
  `next` that breaks its rule is ignored.
- A page with nothing you hadn't already returned for this search is taken
  as your last one, even with a `next`.

## 6. Resolve (only with `ref`)

For indexes where the magnet link, or the `.torrent` file, is on each
torrent's own page. Return a `ref` in the results, and the site asks for
the torrent only when the user picks it:

```
GET /resolve?ref=%2Ftorrent%2F12345
```

Answer `200` with one of:

- JSON: `{ "magnet": "magnet:?xt=urn:btih:…" }`
- the bytes of the `.torrent` file, with
  `Content-Type: application/x-bittorrent`, at most 16 MiB

**Which one?** A magnet is enough when the torrent has peers. A `.torrent`
file is better when it has few: the site then knows the files at once,
without asking a peer for them. It carries its trackers and its web seeds
(`url-list`) with it. It doesn't bring peers: the video still has to come
from someone. Your service can fetch the file from an index that sends no
CORS header, because that rule binds browsers only.

`ref` comes back from a browser, so **it can be anything**. If you turn it
into a URL, check that it points to the index you serve: otherwise your
service becomes a proxy to any address.

## 7. HTTP rules

- **CORS:** `Access-Control-Allow-Origin: *` on every response, errors
  included, and on redirects where they are allowed (§ 2). An error without
  it reads as "can't be reached", whatever its status.
- **Requests are simple `GET`s:** no cookies, no referrer, no custom
  headers, so no preflight. You do receive the site's address in `Origin`.
- **No redirects** on search and resolve: they are refused.
- **Content type:** `application/json` for JSON. Only the resolve answer's
  type is checked.
- **Errors:** use the status. The body is never shown to the user.

| status | what the user is told |
|---|---|
| `429` | the plugin is busy, with the wait if you send `Retry-After` in seconds (1 to 3600). The browser hides that header unless you also send `Access-Control-Expose-Headers: Retry-After` |
| any other than `200` | the plugin answered with an error |
| no answer, or no CORS header | the plugin can't be reached, or doesn't allow the site: the page can't tell which |

## 8. Limits, and what the site does with your answer

| | limit |
|---|---|
| time to answer: manifest or list / search / resolve | 10 s / 15 s / 20 s |
| size of a manifest / list / page of results | 64 KiB / 256 KiB / 2 MiB |
| results shown for one search, from all plugins | 1,000 |

Beyond a limit, the answer is refused and the connection closed. Sizes
count after decompression.

- **Answer fast.** All the user's plugins are asked at once, and the list
  appears when all have answered, or 3 seconds after the first results.
  Later results wait behind a "Show more" button. Aim for 2 seconds, and
  cache what your index returns.
- **Your order is not kept.** Results of all plugins are sorted together,
  by seeders unless the user chooses otherwise. Unknown values go last.
- **Same torrent, one row.** Results with the same info-hash are merged,
  within a page, between pages and between plugins: the highest number of
  seeders and all the trackers are kept.
- **Text is text.** HTML is shown as typed; control characters and
  characters that change the reading direction are removed, and a run of
  spaces or line breaks becomes one space. Of combining marks and invisible
  characters, at most six in a row are kept. Lengths are counted after that,
  in Unicode characters, and a text with nothing visible in it is empty.

## 9. A complete example

A Cloudflare Worker for the Internet Archive, with no dependencies. The
same file runs in Deno and Bun, which use the same `fetch(request)`
handler. Checked against the live index on 2026-12-22.

It shows how to search, not an ideal index: most of the Archive's torrents
have no seeders (3 of the 20 checked that day had one), its search doesn't
say how many, and its web seeds send no CORS header. Many of these results
are found but don't play.

```js
const CORS = { "access-control-allow-origin": "*" };
const PAGE_SIZE = 50;
const TRACKERS = ["http://bt1.archive.org:6969/announce", "http://bt2.archive.org:6969/announce"];

const MANIFEST = {
  schema: "magnet-stream.search-plugin/1",
  id: "org.example.internet-archive",
  name: "Internet Archive",
  version: "1.0.0",
  description: "Public-domain and freely shared films from archive.org.",
  search: "/search",
};

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
    if (url.pathname === "/manifest.json") return json(MANIFEST);
    if (url.pathname === "/search") {
      try {
        return json(await search(url.searchParams.get("q") ?? "", url.searchParams.get("cursor")));
      } catch {
        return json({ error: "the index did not answer" }, 502);
      }
    }
    return json({ error: "not found" }, 404);
  },
};

async function search(query, cursor) {
  const page = /^[1-9]\d{0,3}$/.test(cursor ?? "") ? Number(cursor) : 1;
  // Only words reach the index: its query syntax has operators and brackets.
  const words = query.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length === 0) return results([]);

  const api = new URL("https://archive.org/advancedsearch.php");
  api.searchParams.set("q", `title:(${words.join(" ").toLowerCase()}) AND mediatype:movies AND btih:*`);
  for (const field of ["title", "btih", "item_size", "publicdate"]) api.searchParams.append("fl[]", field);
  api.searchParams.append("sort[]", "downloads desc");
  api.searchParams.set("rows", String(PAGE_SIZE));
  api.searchParams.set("page", String(page));
  api.searchParams.set("output", "json");

  const answer = await fetch(api, { signal: AbortSignal.timeout(12_000) });
  if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
  const { response } = await answer.json();
  return results(
    response.docs.map((item) => ({
      title: String(item.title),
      magnet: magnet(item.btih, String(item.title)),
      size: item.item_size,
      published: item.publicdate,
    })),
    page * PAGE_SIZE < response.numFound ? String(page + 1) : undefined,
  );
}

function results(list, next) {
  return { schema: "magnet-stream.search-results/1", results: list, next };
}

function magnet(infoHash, name) {
  const trackers = TRACKERS.map((t) => `&tr=${encodeURIComponent(t)}`).join("");
  return `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(name)}${trackers}`;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
```

Try it before publishing:

```sh
npx wrangler dev worker.js        # then, in another terminal:
curl -i 'http://localhost:8787/manifest.json'
curl -i 'http://localhost:8787/search?q=night+of+the+living+dead'
```

Then publish it and paste `https://<your worker>/manifest.json` in the
site.

## 10. From a qBittorrent plugin

The part that reads the index carries over; the output changes.

| qBittorrent | here |
|---|---|
| `name`, `url`, `# VERSION` | `name`, `id`, `version` in the manifest |
| `search(self, what, cat)` | the handler of `/search`. `what` arrives URL-encoded in qBittorrent; here `q` is plain text once the URL is parsed |
| `supported_categories` | not used: return videos |
| `prettyPrinter({...})` per result | one object in `results` |
| `link` that is a magnet | `magnet` |
| `link` to a page or a `.torrent` file | `ref`, with `download_torrent` becoming `/resolve` |
| `name`, `size`, `seeds`, `leech`, `pub_date` | `title`, `size`, `seeders`, `leechers`, `published`: the size in bytes, the date as ISO 8601 rather than a Unix time |
| `-1` for unknown | leave the field out |
| `engine_url`, `desc_link` | not used |
| a loop over the index's pages | one page per request, with `next` |

## 11. Versions

The number at the end of `schema` is the version of this specification. The
site refuses a number it doesn't know. New optional fields can appear
within version 1, and **unknown fields are ignored** on both sides.

## 12. Your responsibilities

- What you return, and whether you may query the index the way you do, is
  between you, the index and the law where you operate. The site includes
  no plugin and recommends none.
- You receive what people search for, and their IP address. Don't log
  either beyond what you need to run the service, and say what you keep.
- Protect your service: limit requests per address, set a time limit
  towards the index, and never fetch a URL just because a request
  contains it.

## 13. Before you publish

- [ ] The address is `https` and answers the manifest without a login.
- [ ] `Access-Control-Allow-Origin: *` is on the manifest, on the search
      **and on an error** (`curl -i '…/nope'`).
- [ ] If the address redirects, each redirect has that header too.
- [ ] `search` and `resolve` are on the manifest's own host, and answer
      without a redirect.
- [ ] A search with accents, quotes and brackets works; one with no match
      gives `"results": []`.
- [ ] The second page, asked with `next`, works; the last page has no
      `next`.
- [ ] Unknown values are left out. Sizes are in bytes, dates are ISO 8601.
- [ ] `resolve` refuses a `ref` you never returned.
- [ ] A search answers in about 2 seconds.

## 14. Write a plugin

With the kit you write one function, `search`. The kit does the rest of this
document: the manifest, CORS, errors, a time limit and the shape of the
answers. You need [Node.js](https://nodejs.org) 22.18 or later.

### Get the kit

| file | what |
|---|---|
| `search-plugin-kit.mjs` | the kit: one file that needs nothing else |
| `search-plugin-kit.d.mts` | its types, for TypeScript and for your editor (optional) |
| `check-plugin.mjs` | the checker: it asks your plugin what the site asks, and says what is wrong |

If you weren't given them with this document, build them from the source code
of magnet-stream: run `npm ci`, then
`npm run build -w tools/search-plugin-kit`, and copy the three files from
`tools/search-plugin-kit/dist/`.

### The plugin

Put the files in an empty folder, with `plugin.mjs` beside them.
`films.example.org` and its answer are made up: put your index there.

```js
import { definePlugin, indexFailed, magnetFor, parseSize, rateLimited } from "./search-plugin-kit.mjs";

const TRACKERS = ["udp://tracker.example.org:1337/announce"];

export default definePlugin({
  id: "org.example.films",
  name: "Example films",
  version: "1.0.0",
  description: "Freely shared films from films.example.org.",

  async search({ query, cursor, signal }) {
    const page = /^[1-9]\d{0,3}$/.test(cursor ?? "") ? Number(cursor) : 1;
    const url = new URL("https://films.example.org/api/search");
    url.searchParams.set("q", query);
    url.searchParams.set("page", String(page));

    const answer = await fetch(url, { signal });
    if (answer.status === 429) throw rateLimited(60);
    if (!answer.ok) throw indexFailed();
    const data = await answer.json();

    return {
      results: data.items.map((item) => ({
        title: item.name,
        magnet: magnetFor(item.hash, item.name, TRACKERS),
        size: parseSize(item.size), // "1.4 GB" becomes bytes
        seeders: item.seeds,
        leechers: item.peers,
        published: item.added, // "2008-05-30"
      })),
      next: data.more ? String(page + 1) : undefined,
    };
  },
});
```

`definePlugin` takes `id`, `name`, `version` and `description` (§ 3),
`search`, and `resolve` if you need it. A field the site would refuse stops it
at once, with the rule.

**What `search` gets:**

- `query`: what the user typed, already tidied, 1 to 200 characters. Escape
  it for your index; `URLSearchParams`, as above, does it for a URL.
- `cursor`: `undefined` for the first page, then the `next` you returned. It
  comes from a browser, so check it.
- `signal`: pass it to every `fetch`. You have 12 seconds (17 in `resolve`);
  then the kit answers for you.

**What it returns:** `{ results, next }`, with the fields of § 5. A field you
don't know is left out or `undefined`, **never `-1`, `null` or `"N/A"`**:
where your index writes those, turn them into `undefined`
(`seeders: item.seeds >= 0 ? item.seeds : undefined`). `next` is text, and is
left out on the last page. `published` is `2008-05-30`, or a date and time
with its zone: for a Unix time, as qBittorrent's `pub_date`, write
`new Date(seconds * 1000).toISOString()`. A result the site would drop is
reported on the console, with the rule and its place in `results`, never its
title.

**When something goes wrong,** throw:

| | the answer |
|---|---|
| `rateLimited(seconds)` | 429, with `Retry-After` |
| `notFound()` | 404 |
| `indexFailed()` | 502: the index is down, or answers what you can't read |
| anything else | 500 |

The kit never puts an exception's message in an answer or on the console: it
may hold your key or the user's words. For an unexpected one it prints its
kind and the line that threw it. While you develop, `console.log` what you
want to see, and take it out before publishing.

**Two helpers:**

- `magnetFor(infoHash, name, trackers, webSeeds)` takes an info-hash of 40
  hex digits or 32 base32 characters and gives `undefined` for anything else.
  If your index has magnet links, use them as they are.
- `parseSize(text)` reads `"1.4 GB"`, `"700 MiB"`, `"1,4 GB"`, `"1,234 MB"`
  and `"123"` (bytes). KB and KiB are both 1,024 bytes, as in qBittorrent. A
  comma before exactly three digits separates thousands, and a single point
  is the decimal point. What it can't read gives `undefined`.

### Sites without magnets in the result list

Give each result a `ref` in place of `magnet`, and add `resolve`: it is asked
only for the result the user picks (§ 6). It returns the magnet link as text,
or the bytes of the `.torrent` file.

```js
import { definePlugin, indexFailed, notFound } from "./search-plugin-kit.mjs";

const SITE = "https://films.example.org";

export default definePlugin({
  id: "org.example.films",
  name: "Example films",
  version: "1.0.0",

  async search({ query, signal }) {
    const answer = await fetch(`${SITE}/search?q=${encodeURIComponent(query)}`, { signal });
    if (!answer.ok) throw indexFailed();
    const rows = (await answer.text()).matchAll(/<a href="(\/torrent\/\d+)">([^<]+)<\/a>/g);
    return { results: [...rows].map(([, ref, title]) => ({ title, ref })) };
  },

  async resolve({ ref, signal }) {
    // Anyone can send any `ref`: accept only what you could have returned.
    if (!/^\/torrent\/\d+$/.test(ref)) throw notFound();
    const answer = await fetch(SITE + ref, { signal });
    if (!answer.ok) throw indexFailed();
    const magnet = /href="(magnet:\?[^"]+)"/.exec(await answer.text())?.[1];
    if (!magnet) throw notFound();
    return magnet.replaceAll("&amp;", "&");
  },
});
```

For a `.torrent` file, end `resolve` with
`return new Uint8Array(await file.arrayBuffer())`, where `file` is the answer
of your `fetch` of it. A title read from HTML keeps its entities (`&amp;`):
decode them. Regular expressions break when a page changes; you can also use
an HTML parser from npm, which `wrangler` puts in your plugin.

### Run it

Write `serve.mjs`:

```js
import { serve } from "./search-plugin-kit.mjs";
import plugin from "./plugin.mjs";

console.log((await serve(plugin, { port: 8787 })).url);
```

```sh
node serve.mjs                 # then, in another terminal:
curl -i 'http://127.0.0.1:8787/search?q=sintel'
```

`npx wrangler dev plugin.mjs` (Cloudflare) and
`deno serve --port 8787 plugin.mjs` run `plugin.mjs` itself, without
`serve.mjs`. You can already add `http://127.0.0.1:8787/manifest.json` in the
site, on your own computer (§ 2).

### Check it

With the plugin running:

```sh
node check-plugin.mjs http://127.0.0.1:8787/manifest.json --query sintel
```

```
warn  an address on your own computer: only you can use this plugin. Publish it on https to share it
ok    manifest: "Example films" 1.0.0, id org.example.films
ok    errors carry the CORS header
ok    search "sintel": 12 results, and a "next"
ok    next page: 3 results
ok    search with quotes, brackets and accents, matching nothing: 0 results
Passed.
```

`FAIL` is something the site refuses, and the command then ends with code 1.
`warn` works, but not well. Give `--query` a term your index finds
(`big buck bunny` without it). The checker makes a handful of requests, so
your index gets a few too. It takes the address of a list as well.

### Publish it on Cloudflare Workers

The free plan is enough to start. Add `wrangler.jsonc` to the folder:

```jsonc
{
  "name": "example-films-search",
  "main": "plugin.mjs",
  "compatibility_date": "2026-09-01",
  "workers_dev": true,
  // The words searched for are in the request's address: keep no log of them.
  "observability": { "enabled": false }
}
```

```sh
npx wrangler login             # opens the browser: sign up there if you have no account
npx wrangler deploy            # prints https://example-films-search.<you>.workers.dev
node check-plugin.mjs https://example-films-search.<you>.workers.dev/manifest.json --query sintel
```

When the check passes, that manifest address is what people paste in the site.
`npx wrangler deploy` again publishes a new version (keep the name),
`npx wrangler tail` shows what it prints while you watch, search addresses
included, and `npx wrangler delete` removes it. Your index sees Cloudflare's
addresses, not yours, and some refuse them: the check shows it.

A key for your index goes in a secret, never in the file:
`npx wrangler secret put INDEX_KEY`, then
`import { env } from "cloudflare:workers";` and `env.INDEX_KEY`. That import
works under `wrangler` only, which reads local values from a `.dev.vars` file
(keep it out of git).

To limit requests per address (§ 12), add to `wrangler.jsonc`:

```jsonc
"ratelimits": [{ "name": "LIMITER", "namespace_id": "2001", "simple": { "limit": 60, "period": 60 } }]
```

with a `namespace_id` that no other Worker of your account uses (they would
share the counts), and put the plugin behind a check, with `errorResponse`,
which answers as the kit does, CORS included:

```js
import { definePlugin, errorResponse, rateLimited } from "./search-plugin-kit.mjs";

const plugin = definePlugin({ /* as above */ });

export default {
  async fetch(request, env) {
    const key = request.headers.get("cf-connecting-ip") ?? "";
    if (env?.LIMITER && !(await env.LIMITER.limit({ key })).success) return errorResponse(rateLimited(60));
    return plugin.fetch(request);
  },
};
```

The kit answers `manifest.json`, `search` and `resolve` under any path, so
the same wrapper can serve personal addresses (§ 2): answer
`errorResponse(notFound())` unless the path starts with a token you gave out.

**Elsewhere:** the same `plugin.mjs` runs on Deno Deploy, on Bun, or with
`node serve.mjs` on any server of yours behind `https`.

### A list on GitHub

For several plugins, or to give out one short address: put a `list.json` like
the one in § 4 in a public repository, with the full address of each
manifest, such as
`https://example-films-search.you.workers.dev/manifest.json`. The list's
address is then
`https://raw.githubusercontent.com/<you>/<repository>/main/list.json`. Check
it with `node check-plugin.mjs <that address>`. The list only names your
plugins: they still run where you published them.
