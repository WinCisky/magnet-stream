# Operations: automatic deploy of the gateway and the site

The tunnel gateway (`apps/gateway`, a Cloudflare Worker with a Durable
Object) and the site (`apps/web`, static files on Cloudflare Pages) are
deployed by `.github/workflows/deploy.yml`. The VPS service
(`services/seeders`) is deployed by hand: see `services/seeders/README.md`
(the full runbook arrives with M5-04).

## When a deploy runs

- Only after a **push to `main`** of this repository whose **CI run
  succeeded** (verify, web build, gateway bundle, workflow lint, e2e,
  dependency audit, secret scan). Never for pull requests or forks: the
  workflow is triggered by `workflow_run` and checks the event, the branch
  and the head repository.
- It checks out exactly the commit CI tested (`head_sha`), builds the site,
  checks the build (`npm run check:dist -w apps/web`), deploys the gateway
  (`wrangler deploy`), then the site (`wrangler pages deploy`). The gateway
  goes first, so a new site never talks to an old gateway.
- One deploy at a time (`concurrency: deploy-production`); a newer one waits.
- The job token is read-only (`permissions: contents: read`); actions are
  pinned to commit SHAs.

## One-time setup

### 1. Cloudflare Pages project

In the Cloudflare dashboard, *Workers & Pages › Create › Pages › Upload
assets* (direct upload, **not** Git integration), or from a shell:

```sh
npx wrangler pages project create <project-name> --production-branch main
```

The site is then served at `https://<project-name>.pages.dev` (or at a
custom domain added to the project). It is served from the root path `/`.
Response headers (cross-origin isolation for the player) come from
`apps/web/public/_headers`, which the build copies to `dist/_headers`.
The build also writes `dist/stream-sw.js`, the streaming service worker,
which must stay at the root (its scope is `/`).

### 2. API token

*My Profile › API Tokens › Create Token › Custom token*, with only:

| Permission | Access |
|---|---|
| Account › Workers Scripts | Edit |
| Account › Cloudflare Pages | Edit |

Account resources: only the account that hosts the project. No zone
permissions are needed (the gateway runs on `workers.dev`). Set an expiry
and rotate it before then. Note the **Account ID** (dashboard sidebar).

### 3. GitHub environment `production`

*Settings › Environments › New environment* `production`:

- **Deployment branches and tags:** *Selected branches* → `main` only.
- Optionally, *Required reviewers* to approve each deploy by hand.
- **Environment secrets** (never in the repository):

  | Secret | Value |
  |---|---|
  | `CLOUDFLARE_API_TOKEN` | the token from step 2 |
  | `CLOUDFLARE_ACCOUNT_ID` | the account ID |

- **Environment variables** (not secret; public URLs, checked by the
  workflow before it builds anything):

  | Variable | Example | Used for |
  |---|---|---|
  | `PAGES_PROJECT` | `magnet-stream` | `wrangler pages deploy --project-name` |
  | `SITE_URL` | `https://magnet-stream.pages.dev` | Astro `site`; its origin becomes the gateway's `ALLOWED_ORIGINS` |
  | `PUBLIC_WORKER_URL` | `https://magnet-stream-gateway.<subdomain>.workers.dev` | the gateway the site opens tunnels to |
  | `PUBLIC_SEEDERS_URL` | `https://magnet-stream.example.org` | the VPS discovery API (`GET /peers`) |
  | `PUBLIC_DEFAULT_GATEWAY` | `cloudflare` | optional: the primary tunnel gateway, `cloudflare` (unset) or `vps` (see *Default data path*) |
  | `PUBLIC_VPS_GATEWAY_URL` | `https://magnet-stream.example.org` | optional: the VPS tunnel gateway (`/v1/tunnel`) when it is not at `PUBLIC_SEEDERS_URL` |

### 4. VPS origin

The VPS only answers browsers from allowed origins (CORS, decision OQ-09):
add the site's origin (the `SITE_URL` origin) to `ALLOWED_ORIGINS` in
`/etc/magnet-stream/magnet-stream.env` and restart the service
(`sudo systemctl restart magnet-stream`). The VPS install is named
*magnet-stream* so it can run next to the PoC's magnet-seeders (files in
`services/seeders/deploy/magnet-stream.*` and `nginx-magnet-stream.conf`).

The same service is the fallback tunnel gateway (`GET /v1/tunnel`, M4-01):
its `Origin` check reads the same `ALLOWED_ORIGINS`, and its limits are the
`TUNNEL_*` variables of `magnet-stream.env.example` (Cloudflare's names and
defaults). It runs as the dedicated unprivileged user of the systemd unit
and needs no secret.

**nginx in front of it** (`services/seeders/deploy/nginx-magnet-stream.conf`,
M4-10). Two things the vhost must do, or escalation fails for every
session:

- **Forward WebSocket upgrades on `/v1/tunnel`.** `Upgrade` and
  `Connection` are hop-by-hop headers: nginx drops them unless told
  otherwise, and the service then gets a plain `GET` and answers **426**
  `websocket_required`. The vhost's `location = /v1/tunnel` sets
  `proxy_http_version 1.1`, `Upgrade $http_upgrade` and `Connection`
  from a `map` (`$magnet_stream_connection_upgrade`, a name of its own so
  it cannot clash with another vhost's), no buffering, and idle timeouts
  of 600 s (`proxy_read_timeout`, `proxy_send_timeout`: nginx resets
  them on traffic either way, so they only need to be well above the
  page's 30 s ping and the service's 90 s idle timeout; the 2 h session cap
  is the service's, `TUNNEL_SESSION_TIMEOUT_S`). The rest of the site
  (`location /`) keeps `proxy_read_timeout 40s` for the 30 s `/peers`
  stream.
- **Take the client IP from `CF-Connecting-IP`.** The host is behind
  Cloudflare's proxy, so nginx's `$remote_addr` is a Cloudflare address.
  The service's per-IP limits (`/peers`, tunnel upgrades, sockets and
  announces per IP) key on `X-Real-IP` (`CLIENT_IP_HEADER`); with
  Cloudflare's address in it, all clients share one budget (30 upgrades a
  minute, 4 announced info-hashes, 6 announce rounds a minute) and get 429
  or `LIMIT_REACHED` as soon as a few are active. The vhost lists
  Cloudflare's ranges in `set_real_ip_from` with `real_ip_header
  CF-Connecting-IP` (ngx_http_realip_module, in the Debian/Ubuntu
  packages), so `X-Real-IP $remote_addr` carries the real client; a request
  from outside those ranges keeps its own address, so the header cannot be
  forged by going around Cloudflare. Cloudflare's ranges change rarely:
  refresh the list from <https://www.cloudflare.com/ips/> (`ips-v4`,
  `ips-v6`) when they announce a change. Cloudflare must also have
  WebSockets enabled for the zone (*Network › WebSockets*, on by default);
  its idle timeout (100 s) is above the page's 30 s ping.

After changing the vhost: `sudo nginx -t && sudo systemctl reload nginx`,
then the smoke test (*Escalation `unavailable`* below).

For swarms whose seeders sit behind NAT, a session may ask this gateway to
announce itself and accept inbound peers (M4-02, docs/tunnel-protocol.md ›
Announce and inbound connections). Set `TUNNEL_INBOUND_ADDR` (for example
`0.0.0.0:6883`: a port of at least 1024, free on the host for TCP and UDP,
and not `DHT_PORT`) and open that port in the VPS firewall for both, since
inbound peers connect over TCP and over uTP on UDP (M4-04e; e.g.
`sudo ufw allow 6883/tcp` and `sudo ufw allow 6883/udp`); behind a port
forward, `TUNNEL_ANNOUNCE_PORT` is the public port (forward TCP and UDP).
The port listens only while a session announces and closes when the last
one ends; without `TUNNEL_INBOUND_ADDR` the feature is off and sessions
are told so. A `TUNNEL_INBOUND_ADDR` on `DHT_PORT` turns it off too
(logged at startup). The
announce goes to the session's trackers, `DEFAULT_TRACKERS` and the DHT
(`TUNNEL_ANNOUNCE_DHT=0` to skip it). Leave `DHT_BOOTSTRAP` unset in
production (the DHT library's public routers); `none` keeps the node off
the public DHT, which is what the tests do (tools/harness
`HERMETIC_VPS_VARS`).

**Exposure of the VPS address.** While a session announces, the VPS's IP
is a peer of that torrent's swarm for trackers, the DHT and anyone who
watches them, so complaints about a torrent (copyright notices, abuse
reports) reach the VPS provider. The browser is not authenticated
(OQ-09): the `Origin` check stops other sites' pages, not a script that
forges the header, so anyone can make the gateway announce an info-hash
of their choosing. The limits bound it, not prevent it: per WebSocket
(`TUNNEL_ANNOUNCES_PER_SOCKET`, 2), per client IP or IPv6 /64
(`TUNNEL_ANNOUNCES_PER_IP`, 4) and in total (`TUNNEL_ANNOUNCES_MAX`, 64)
info-hashes at once, and announce rounds per minute per client IP
(`TUNNEL_ANNOUNCE_ROUNDS_PER_IP_PER_MINUTE`, 6) and in total
(`TUNNEL_ANNOUNCE_ROUNDS_PER_MINUTE`, 60). Pick a provider whose terms
accept BitTorrent traffic, and know that a few clients that fill
`TUNNEL_ANNOUNCES_MAX` leave the other sessions without escalation (they
are told `LIMIT_REACHED` and go on with what they have). Unset
`TUNNEL_INBOUND_ADDR` to turn the whole feature off.

Which path carried a session's bytes shows in the page's diagnostics
(M4-08): *Data path (last session)* in the Diagnostics menu, and in the
exported report `tunnel.paths` per session (bytes received and sent, and
connections, through Cloudflare and through the VPS) with totals and the
VPS share in the `tunnel` health section.

The VPS scouts the peers it streams (docs/discovery-api.md › Scouting,
decisions OQ-21, OQ-22): it keeps scores and discovery results **in memory
only**, weighed in bytes. Defaults: `SCOUT_CACHE_MB=16`, `PEERS_CACHE_MB=16`
(twice: streamed and legacy caches), `PROBE_CONCURRENCY=256` sockets,
`SCOUT_PER_STREAM=64`, `MAX_PROBE_PEERS=1000` probes per info-hash per
`SCOUT_REPROBE_SECS=600` window (an address probed more recently is answered
from memory), `SCOUT_MAX_ADDRS=1000` addresses kept per info-hash, scores
fading toward 0.2 with `SCOUT_HALF_LIFE_SECS=1800` and forgotten after
`SCOUT_IDLE_SECS=7200` without use. Probe timings:
`PROBE_CONNECT_TIMEOUT_MS=2500`, `PROBE_UNCHOKE_WAIT_MS=2500`,
`PROBE_TIMEOUT_MS=5000` in all. Info dicts (`/peers` `info` line and
`GET /metadata?ih=`): `METADATA_CACHE_MB=32`, entries over
`METADATA_CACHE_MAX_ENTRY_MB=4` not cached, `METADATA_FETCHES=4` fetches in
flight (buffers bounded to 4 × 8 MiB), `METADATA_DEADLINE_MS=15000`. All are
listed in `services/seeders/README.md` › Configuration. Check the service's
memory with `ps -o rss= -p $(systemctl show -p MainPID --value magnet-stream)`
after some use, and lower the budgets on a small host.

## Default data path

Which gateway carries a session's tunnels is a build setting, not code
(docs/architecture.md §Risks: *switching the default path is a
configuration change*). The public variable `PUBLIC_DEFAULT_GATEWAY`
names the **primary** gateway; the other one is the **fallback** (used
by escalation, M4-06):

| `PUBLIC_DEFAULT_GATEWAY` | Primary (every tunnel opens here) | Fallback |
|---|---|---|
| unset or `cloudflare` (default, decision OQ-02) | `PUBLIC_WORKER_URL` (Durable Object) | the VPS gateway |
| `vps` | the VPS gateway: `PUBLIC_VPS_GATEWAY_URL`, or `PUBLIC_SEEDERS_URL` when unset (the same service serves `/v1/tunnel`); one of them must be set | `PUBLIC_WORKER_URL` |

With `vps` a session opens no WebSocket to Cloudflare (the browser e2e
`npm run e2e:browser:vps -w tools/e2e` checks it). Any other value fails
`astro build` (and `astro dev`) with `invalid gateway configuration:
PUBLIC_DEFAULT_GATEWAY must be one of "cloudflare", "vps"`; so does a
gateway URL that is not http(s)/ws(s) or carries credentials, a query or a
fragment. The resolution is `apps/web/src/lib/magnet/gateway-config.ts`.
These are public URLs baked into the site's bundle: never put a credential
in a `PUBLIC_*` variable.

To switch the default path to the VPS (for example if Cloudflare starts
objecting to BitTorrent traffic or peers block its ranges):

1. Make sure the VPS gateway answers browsers: `ALLOWED_ORIGINS` in
   `/etc/magnet-stream/magnet-stream.env` contains the site's origin, and
   nginx forwards WebSocket upgrades on `/v1/tunnel` (the vhost's
   `location = /v1/tunnel`, *VPS origin* above).
   `curl -i https://<vps>/health` → `200`, and
   `node scripts/check-vps-tunnel.mjs --gateway https://<vps> --origin https://<site>`
   → every step `ok`.
2. Set the environment variable `PUBLIC_DEFAULT_GATEWAY=vps` in the
   GitHub environment `production` (and `PUBLIC_VPS_GATEWAY_URL` if the
   tunnel endpoint is not on the `PUBLIC_SEEDERS_URL` host).
3. Re-run the last *Deploy* (or push to `main`): the site is rebuilt with
   the new primary. Check DevTools › Network: the `/v1/tunnel` WebSockets
   go to the VPS host, none to `workers.dev`.

To switch back, delete the variable (or set `cloudflare`) and deploy again.
The gateway Worker keeps being deployed either way, so the switch is
instant in both directions. VPS bandwidth: with `vps` every byte crosses
the VPS (docs/architecture.md §Cost model).

Locally: `PUBLIC_DEFAULT_GATEWAY=vps PUBLIC_SEEDERS_URL=http://127.0.0.1:8080 npm run dev -w apps/web`
(the VPS service started with `ALLOWED_ORIGINS=http://localhost:4321` and
`ALLOW_PRIVATE_PEERS=1` for loopback peers).

## Escalation to the VPS gateway

On a thin swarm a session asks the VPS gateway to join it (M4-06,
docs/architecture.md §Chunk recovery › Swarms with few seeders): when fewer
than 2 peers deliver (counted once the `/peers` stream is over and its live
addresses are used up), or the download rate stays under the video's
bitrate, for 90 s in a row, it opens one WebSocket to the VPS gateway and
sends `announce` with the info-hash and the magnet's trackers (nothing
else). Inbound peers then take part in the download and in the upload like
any other. With the VPS primary, the announce goes on the session's own
tunnels. After 30 s under the bitrate the page says so and offers to keep
buffering; the file completes either way. The announce lasts only while it
is needed: once the peers the session found on its own (not the inbound or
uTP peers the escalation brought) deliver enough, and at the video's
bitrate when it is known, for 10 min in a row, the session withdraws it
(the gateway sends `stopped` and leaves the swarm; peers already connected
stay) and a thin swarm later escalates again. Nothing escalates while only the
file list is being looked up.

| Public build variable | Default | Meaning |
|---|---|---|
| `PUBLIC_VPS_GATEWAY_URL` | `PUBLIC_SEEDERS_URL` if set | the escalation target; `off`, or neither variable set: no VPS gateway, escalation off (a build error with `PUBLIC_DEFAULT_GATEWAY=vps`; the built-in seeders address of builds without variables is never taken for a tunnel gateway) |
| `PUBLIC_ESCALATION_AFTER_SECONDS` | `90` | few peers or a rate under the bitrate this long: escalate (1–3600) |
| `PUBLIC_SLOW_NOTICE_SECONDS` | `30` | a rate under the bitrate this long: the page says so (1–3600) |
| `PUBLIC_ESCALATION_MIN_PEERS` | `2` | "few peers" is fewer than this many delivering (1–64) |
| `PUBLIC_ESCALATION_WITHDRAW_SECONDS` | `600` | escalated, and the session's own peers enough this long: withdraw the announce (1–3600) |

An invalid value fails `astro build` with `invalid gateway configuration:
…`. The VPS needs `TUNNEL_INBOUND_ADDR` (see *VPS origin*); without it the
announce is refused and the page shows that the relay could not join. The
diagnostics report counts escalated sessions, by reason, the inbound
peers and the failed attempts on the VPS gateway by outcome
(`health.tunnel.details.escalation`; see *Escalation `unavailable`*).

Locally, the "only NATed peers" scenario: `npm run stack -w tools/e2e -- --nat` prints a
magnet and the `npm run dev -w apps/web` command with the variables (short
thresholds); the page shows the escalation, the seed connects in through
the VPS, and the notice that the swarm is slower than the video.

## Escalation `unavailable`

The page shows that the relay could not join, the Diagnostics menu's *VPS
relay* lines are red, or an exported report has sessions with
`health.tunnel.details.escalation.unavailable` > 0 and no bytes through the
VPS (`paths.vps.downloaded` 0). The session tried the VPS gateway and gave
up: after up to 5 WebSockets (`upgrades`, retried 5, 10, 20, 40 s apart) or
at the first refused announce.

### What happened on 2026-11-24 (M4-09 review, root cause)

The only escalated session ended `unavailable` after 5 upgrades, 0
accepted, 0 bytes through the VPS, while `/peers` and `/metadata` on the
same host answered. Five upgrades is the retry limit, so no WebSocket ever
got as far as an answered announce (a refused announce stops at one).
Checked on production the same day: `GET /v1/tunnel` answered **404**, as
for an unknown route, even without an upgrade (the current code answers
426 there), while `/metadata` (M3-09) existed: **the binary on the VPS
predates M4-01** and has no tunnel gateway. Behind it, two more faults
would have failed the same way once the binary was current:

1. **nginx did not forward the upgrade.** The vhost's single `location /`
   had no `Upgrade`/`Connection` forwarding (it was left to M5-04) and
   `proxy_read_timeout 40s`: every upgrade would reach the service as a
   plain `GET` and get **426** `websocket_required` (verified with the old
   vhost in front of a current binary). Fixed in the vhost: `location =
   /v1/tunnel` (*VPS origin › nginx in front of it*).
2. **The client IP was Cloudflare's.** `X-Real-IP $remote_addr` carried a
   Cloudflare address: every client shared the per-IP limits. Fixed in the
   vhost with `real_ip_header CF-Connecting-IP` for Cloudflare's ranges.

A page cannot see why a WebSocket upgrade failed (the browser reports
only an error and close code 1006), so the diagnostics now say which of
three things happened, and a smoke test reproduces the escalation's first
steps from a shell.

### The smoke test

From any machine with Node (no install; the repository checkout is
enough):

```sh
node scripts/check-vps-tunnel.mjs --gateway https://<vps> --origin https://<site>
# optional: also check the inbound port through the firewall, on the VPS's
# own address (not a Cloudflare-proxied name), while the announce is active
node scripts/check-vps-tunnel.mjs --gateway https://<vps> --origin https://<site> --inbound <vps-ip>:6883
```

`--gateway` is the site's `PUBLIC_VPS_GATEWAY_URL` (or `PUBLIC_SEEDERS_URL`
when that is unset), `--origin` the `SITE_URL` origin. It runs DNS, TCP,
TLS, the WebSocket upgrade of `/v1/tunnel` with that `Origin` and
`Sec-WebSocket-Protocol: magnet-tunnel.v1`, checks the subprotocol, sends
`announce` for a random info-hash (no tracker), `withdraw`s it at once and
closes, one line per step; exit 0 only when all are `ok`, else 1 with the
likely cause. It prints no resolved address and no info-hash. The announce
is real: for a moment the gateway announces that random info-hash to its
default trackers and the DHT (one announce round of the 6 per client IP per
minute), then `stopped`.

| Step fails with | Likely cause | Fix |
|---|---|---|
| DNS `ENOTFOUND` | wrong host in the URL | `PUBLIC_VPS_GATEWAY_URL` / `PUBLIC_SEEDERS_URL`, the DNS record |
| TCP `ECONNREFUSED`, timeout | nginx down, firewall on 443 | `systemctl status nginx`, `ufw status` |
| TLS | expired or wrong certificate, `http` port | `certbot renew`, the URL's scheme |
| upgrade **404** | binary older than M4-01 (no `/v1/tunnel`), or another service at that URL | redeploy (below); the URL |
| upgrade **426** `websocket_required` (or a 200 page) | nginx does not forward `Upgrade`/`Connection` | the vhost's `location = /v1/tunnel`, reload nginx |
| upgrade **403** `origin_not_allowed` | the site's origin is not in `ALLOWED_ORIGINS` | add it, `systemctl restart magnet-stream` |
| upgrade **403** without that code | a Cloudflare WAF / firewall rule or an nginx `deny` | the rule |
| upgrade **429** | per-IP limit; for everyone at once: nginx passes Cloudflare's address | wait a minute; `real_ip_header CF-Connecting-IP` |
| upgrade **502/503/504** | nginx cannot reach the service | `systemctl status magnet-stream`, `proxy_pass` vs `BIND_ADDR` |
| upgrade **52x** (through Cloudflare) | Cloudflare cannot reach or trust the origin | nginx, firewall for Cloudflare's ranges, origin certificate |
| subprotocol missing | old binary, or a proxy dropping `Sec-WebSocket-Protocol` | redeploy; the proxy |
| announce `UNSUPPORTED` | `TUNNEL_INBOUND_ADDR` unset, or on `DHT_PORT` (logged at startup) | set it (e.g. `0.0.0.0:6883`), restart |
| announce `LIMIT_REACHED` | `TUNNEL_ANNOUNCES_*` or announce rounds used up | retry in a minute; check the limits |
| announce `INTERNAL_ERROR` | the inbound port could not be opened (taken) | `ss -lntup`, `journalctl -u magnet-stream` |
| no answer / closed 1002 | a binary older than M4-02, or a proxy buffering frames | redeploy; `proxy_buffering off` |
| inbound TCP (with `--inbound`) | the inbound port is closed in the firewall | `ufw allow 6883/tcp` and `6883/udp` |

The smoke test cannot check UDP (uTP on the inbound port): open it with
the TCP rule. `npm run e2e:check-vps -w tools/e2e` runs the script against
local gateways (all ok; origin refused; inbound off; a proxy without
upgrade; a 404 binary; a closed port; TLS on a plain port).

### Reading the diagnostics

The engine counts every failed attempt on the VPS gateway once, by what
went wrong (M4-10), with cause names and close codes only (no address, URL
or info-hash):

| Outcome | Keys | Means |
|---|---|---|
| never opened (`notOpened`) | `error` | the upgrade got an HTTP status other than 101, or DNS/TCP/TLS failed (the page cannot tell which: run the smoke test) |
| | `timeout` | no answer to the upgrade within 10 s |
| | `subprotocol` | it opened without `magnet-tunnel.v1` |
| closed after opening (`closed`) | a WebSocket close code (`1006`, `4000`, `4002`, `1002`, ...) | the WebSocket opened, then closed before the session was done with it: 1006 dropped (a proxy timeout or reset), 4000 idle, 4001 session timeout, 4002 gateway shutdown, 1002 protocol error (docs/tunnel-protocol.md › Session lifetime) |
| | `no_answer` | the announce got no answer within 10 s |
| announce refused (`refused`) | `unsupported`, `limit_reached`, `internal_error`, `stopped` | the `announced` status (docs/tunnel-protocol.md › Announce and inbound connections) |

Where to find them: the Diagnostics menu, *VPS relay (last escalated
session)*: state, connections opened, then *Never opened*, *Closed after
opening*, *Announce refused* by cause; in the exported report, per session
`visits[].sessions[].tunnel.escalation.attempts`, and summed in
`health.tunnel.details.escalation.failedAttempts` (`notOpened`, `closed`,
`refused`, `byCause`) with a `hint` naming the first thing to check and a
line in the tunnel summary. Records from before M4-10 have no `attempts`
and count nothing. The 2026-11-24 session would read `notOpened: { error:
5 }`.

### Redeploy (by hand, on the VPS)

1. **Binary** (from the repository's current `main`):

   ```sh
   cd /tmp/magnet-stream && git pull      # or a fresh clone
   cargo build --release -p magnet-seeders
   sudo systemctl stop magnet-stream
   sudo cp target/release/magnet-seeders /opt/magnet-stream/magnet-stream
   sudo systemctl start magnet-stream
   curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8096/v1/tunnel   # 426 (not 404): the route exists
   ```

2. **Environment** (`/etc/magnet-stream/magnet-stream.env`, compare with
   `services/seeders/deploy/magnet-stream.env.example`): `ALLOWED_ORIGINS`
   has the site's origin; `TUNNEL_INBOUND_ADDR` is set (e.g.
   `0.0.0.0:6883`), not on `DHT_PORT`; `CLIENT_IP_HEADER=X-Real-IP`.
   Firewall: `sudo ufw allow 6883/tcp && sudo ufw allow 6883/udp`. Then
   `sudo systemctl restart magnet-stream` and check
   `journalctl -u magnet-stream -n 50` (no "TUNNEL_INBOUND_ADDR uses DHT_PORT ... inbound peers are off" warning; the startup `cfg` line shows `inbound_addr: Some(...)`).
3. **nginx**: copy the new `services/seeders/deploy/nginx-magnet-stream.conf`
   over `/etc/nginx/sites-available/magnet-stream`, keeping your
   `server_name` and the `listen 443 ssl` / certificate lines certbot added
   (or re-run `sudo certbot --nginx -d <host>`), then
   `sudo nginx -t && sudo systemctl reload nginx`.
4. **Site variables**: `PUBLIC_VPS_GATEWAY_URL` (or `PUBLIC_SEEDERS_URL`) of
   the GitHub environment `production` point at this host over `https`;
   `SITE_URL`'s origin is the `--origin` above.
5. **Check**: the smoke test from your machine → every step `ok`. Then a
   real session on a slow or thinly seeded torrent: the escalation reaches
   `joined`, and the Diagnostics menu shows bytes received through the VPS
   (*Data path*) and no failed attempts (*VPS relay*).

## Configuration the deploy sets

- **Gateway `ALLOWED_ORIGINS`.** `wrangler.jsonc` lists only
  `http://localhost:4321` (local development). The workflow replaces it at
  deploy time with the origin of `SITE_URL` (`--var ALLOWED_ORIGINS:<origin>`).
  A manual `npm run deploy -w apps/gateway` must pass the same `--var`, or
  the site gets 403 on every tunnel.
- `ALLOW_PRIVATE_PEERS` is never deployed (a test keeps it out of
  `wrangler.jsonc`).
- The Durable Object stores nothing, so deploys need no data migration;
  open tunnels drop on deploy and the browser reconnects (docs/architecture.md
  §Risks).

## Checking a deploy

- *Actions › Deploy*: the run lists the gateway upload and the Pages
  deployment URL.
- `curl -i https://<gateway>/health` → `200 ok`; `curl -i https://<gateway>/v1/blocks` → `404`.
- `curl -sI https://<site>/ | grep -i cross-origin` → COOP `same-origin`,
  COEP `require-corp`.
- `curl -sI https://<site>/stream-sw.js` → `200`, a JavaScript type.
- Open the site, paste a magnet: the file list appears; DevTools › Network
  shows one `/peers` request and 1–3 WebSockets to the primary gateway
  (`PUBLIC_DEFAULT_GATEWAY`).

## Rollback

- **Site.** *Workers & Pages › <project> › Deployments*, pick the previous
  production deployment › *Rollback to this deployment*. Instant, no build.
- **Gateway.** List versions and roll back:

  ```sh
  cd apps/gateway
  npx wrangler deployments list
  npx wrangler rollback <version-id> --message "rollback: <reason>"
  ```

  (or *Workers & Pages › magnet-stream-gateway › Deployments › Rollback*).
  A rollback keeps the variables of the version it restores.
- Then revert the faulty commit on `main`; the next green CI deploys the
  fix. To stop deploys meanwhile, disable the *Deploy* workflow
  (*Actions › Deploy › ⋯ › Disable workflow*) or add a required reviewer
  to the `production` environment.

## Local checks (what CI runs)

```sh
npm run build -w apps/web && npm run check:dist -w apps/web
(cd apps/gateway && npx wrangler deploy --dry-run --outdir /tmp/gateway-bundle)
actionlint .github/workflows/*.yml
```
