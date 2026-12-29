# Torrents-CSV test plugin

A search plugin for [torrents-csv.com](https://torrents-csv.com), that does what
qBittorrent's `torrentscsv` engine does, on Cloudflare Workers. It is a **test
tool**, to try search plugins on real data. The index is generic: what is in it
isn't necessarily licensed. Publish it for yourself and keep its address to
yourself.

**Every command runs from the root of the repository**, after `npm ci`. (From
this folder `npx` would not find the configuration: it runs in the kit's
folder.)

## Publish it

```sh
# 1. Log in. The browser opens: sign up there if you have no account.
npx wrangler login

# 2. Make a token, kept outside the repository. Without one, anyone who finds the address can search through you.
(umask 077; printf 'ACCESS_TOKEN=%s\n' "$(openssl rand -hex 24)" > ~/.torrents-csv-plugin.env)

# 3. Deploy with it, so the plugin is never open. It prints https://magnet-stream-search-torrents-csv.<you>.workers.dev
npx wrangler deploy -c tools/search-plugin-kit/examples/torrents-csv/wrangler.jsonc --secrets-file ~/.torrents-csv-plugin.env

# 4. Make the plugin's address. Put the URL of step 3 in place of this one.
. ~/.torrents-csv-plugin.env
PLUGIN="https://magnet-stream-search-torrents-csv.<you>.workers.dev/$ACCESS_TOKEN/manifest.json"
echo "$PLUGIN"

# 5. Check it: it ends with "Passed."
npm run check-plugin -- "$PLUGIN" --query sintel
```

**Add it in the site:** "Search plugins", paste the address that step 4 printed,
"Find", check that the host is your Worker's, "Add". Back on the home page,
search `sintel`. The other films of the test set are `big buck bunny`,
`tears of steel` and `cosmos laundromat`.

## Afterwards

| to | command |
|---|---|
| publish a new version (the token stays) | `npx wrangler deploy -c tools/search-plugin-kit/examples/torrents-csv/wrangler.jsonc` |
| change the token: it asks for the new one, which `openssl rand -hex 24` makes. Then add the new address in the site | `npx wrangler secret put ACCESS_TOKEN -c tools/search-plugin-kit/examples/torrents-csv/wrangler.jsonc` |
| watch it | `npx wrangler tail -c tools/search-plugin-kit/examples/torrents-csv/wrangler.jsonc` |
| delete it | `npx wrangler delete -c tools/search-plugin-kit/examples/torrents-csv/wrangler.jsonc` |

No log is kept (`observability` is off). `tail` shows each request while it
runs, **with the token and the words searched for**: don't share what it prints.
After `delete`, remove the plugin in the site and delete
`~/.torrents-csv-plugin.env`.

With a token set, only `/<token>/manifest.json` and `/<token>/search` answer;
the rest is a 404. One address can make 60 requests a minute (Cloudflare counts
them per location, roughly).

## If the index refuses Cloudflare's addresses

A Worker asks the index from Cloudflare's addresses, which an index may refuse.
It shows as `FAIL  search "sintel": answered HTTP 502` (or `504`, no answer in
time) from the checker, and "answered with an error (502)" in the site.

1. Ask the index from your computer:
   `npm run try-torrents-csv -w tools/search-plugin-kit`. If this fails too,
   the index is down or has changed.
2. If it passes, see what the index told the Worker: add
   `console.log(answer.status);` after the `fetch` in `plugin.ts`, deploy, run
   `tail` and search. Take the line out and deploy again.
3. If the index refuses Cloudflare, the plugin runs on your computer (below),
   or on any server of yours with `https` (docs/search-plugins.md § 14).

A `429` is either the plugin's own limit (wait a minute) or the index's.

## Without a Cloudflare account

```sh
# Offline tests
npm test -w tools/search-plugin-kit -- torrents-csv

# The checker against the live index, serving the plugin here
npm run try-torrents-csv -w tools/search-plugin-kit

# Serve it here, open (no token): add http://127.0.0.1:8788/manifest.json in the site
npx wrangler dev -c tools/search-plugin-kit/examples/torrents-csv/wrangler.jsonc --ip 127.0.0.1 --port 8788

# With a token, as published
npx wrangler dev -c tools/search-plugin-kit/examples/torrents-csv/wrangler.jsonc --ip 127.0.0.1 --port 8788 --var ACCESS_TOKEN:abc123

# What would be deployed, without deploying
npx wrangler deploy --dry-run -c tools/search-plugin-kit/examples/torrents-csv/wrangler.jsonc
```

## What differs from the original

- **Pages.** The original reads one page. This one follows the index's cursor,
  25 results a page (the index ignores `size`), and takes a shorter page as the
  last.
- **Words.** Only letters and digits reach the index, one space apart: its
  database reads anything else as query syntax and answers with an error. Fewer
  than 3 bytes find nothing, since the index refuses them.
- **Trackers.** Three public ones that the site's discovery service already
  asks: they matter to a service set up otherwise, and to the magnet elsewhere.
- **Counts may be old.** The index marks its answers as cacheable for a year and
  says itself when it last counted each torrent, which the plugin doesn't pass
  on.
