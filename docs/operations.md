# Operations runbook

What runs where, how each part is deployed, configured, checked and
rolled back, and what to look at when something fails.

| Component | Runs on | Deploy | Section |
|---|---|---|---|
| Site (`apps/web`) | Cloudflare Pages (static files) | automatic, after a green CI on `main` | *Automatic deploy of the gateway and the site* |
| Tunnel gateway (`apps/gateway`) | Cloudflare Worker + Durable Object | automatic, same workflow | same |
| VPS service (`services/seeders`): `GET /peers`, `GET /metadata`, the fallback tunnel gateway `GET /v1/tunnel` | a VPS: systemd unit behind nginx, behind Cloudflare's proxy | by hand (decision OQ-20) | *VPS service: manual deploy* |
| Cast receiver (`/receiver/` of the site) | Cloudflare Pages, with the site; loaded by the Chromecast | with the site | *Chromecast* |

No component stores anything persistently and there is no database
(decision OQ-22): no deploy needs a data migration, and a restart only
clears in-memory caches. Every environment variable of every component is
listed in *Environment variables* (a test keeps that list complete:
`scripts/env-docs.mjs`).

## Automatic deploy of the gateway and the site

`.github/workflows/deploy.yml` deploys the gateway and the site (M2-10).

### When a deploy runs

- Only after a **push to `main`** of this repository whose **CI run
  succeeded** (verify, web build, gateway bundle, workflow lint, e2e,
  dependency audit, secret scan). Never for pull requests or forks: the
  workflow is triggered by `workflow_run` and checks the event, the branch
  and the head repository.
- It checks out exactly the commit CI tested (`head_sha`), checks the
  environment's variables, builds the site, checks the build
  (`npm run check:dist -w apps/web`), deploys the gateway
  (`wrangler deploy`), then the site (`wrangler pages deploy`). The gateway
  goes first, so a new site never talks to an old gateway.
- One deploy at a time (`concurrency: deploy-production`); a newer one waits.
- The job token is read-only (`permissions: contents: read`); actions are
  pinned to commit SHAs.

### One-time setup

#### 1. Cloudflare Pages project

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

#### 2. API token

*My Profile › API Tokens › Create Token › Custom token*, with only:

| Permission | Access |
|---|---|
| Account › Workers Scripts | Edit |
| Account › Cloudflare Pages | Edit |

Account resources: only the account that hosts the project. No zone
permissions are needed (the gateway runs on `workers.dev`). Set an expiry
and rotate it before then. Note the **Account ID** (dashboard sidebar).

#### 3. GitHub environment `production`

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
  | `PUBLIC_WEBRTC_ICE_SERVERS` | `stun:stun.example.org:3478` | optional: the WebRTC peers' STUN servers (see *Web seeds and WebRTC peers*) |
  | `PUBLIC_CAST_APP_ID` | `1A2B3C4D` | optional: the Cast App ID whose receiver is `<SITE_URL>/receiver/` (see *Chromecast*); unset, no Cast button. Checked by the workflow: 8 hex digits |
  | `PUBLIC_ESCALATION_*`, `PUBLIC_SLOW_NOTICE_SECONDS`, `PUBLIC_LOOKUP_CAP_SECONDS` | `90` | optional tuning, unset in normal use (*Environment variables › Site build*) |

#### 4. The VPS answers the site

The site's origin (the `SITE_URL` origin) must be in the VPS service's
`ALLOWED_ORIGINS` (CORS for `/peers` and `/metadata`, and the `Origin`
check of `/v1/tunnel`; decision OQ-09): *VPS service: manual deploy ›
3. Environment file*.

### Configuration the deploy sets

- **Gateway `ALLOWED_ORIGINS`.** `wrangler.jsonc` lists only
  `http://localhost:4321` (local development). The workflow replaces it at
  deploy time with the origin of `SITE_URL` (`--var ALLOWED_ORIGINS:<origin>`).
  A manual `npm run deploy -w apps/gateway` must pass the same `--var`, or
  the site gets 403 on every tunnel.
- The gateway's other variables are the `vars` of `wrangler.jsonc` (none
  but `ALLOWED_ORIGINS` today: every limit is at its default). `wrangler
  deploy` replaces the Worker's variables with these on every deploy, so a
  value set in the dashboard is lost at the next push: change limits in
  `wrangler.jsonc` (*Request limits*).
- `ALLOW_PRIVATE_PEERS` is never deployed (a test keeps it out of
  `wrangler.jsonc`).
- The gateway has no secret (`npx wrangler secret list` is empty). A
  future one goes through `npx wrangler secret put <NAME>`, never `vars`.
- The Durable Object stores nothing, so deploys need no data migration;
  open tunnels drop on deploy and the browser reconnects (docs/architecture.md
  §Risks).

### Checking a deploy

- *Actions › Deploy*: the run lists the gateway upload and the Pages
  deployment URL.
- `curl -i https://<gateway>/health` → `200 ok`; `curl -i https://<gateway>/v1/blocks` → `404`.
- `curl -sI https://<site>/ | grep -i cross-origin` → COOP `same-origin`,
  COEP `require-corp`.
- `curl -sI https://<site>/stream-sw.js` → `200`, a JavaScript type.
- `curl -sI https://<site>/receiver/` → `200`, `text/html`, COOP/COEP as
  above (the Cast receiver; `/receiver` without the slash → 308 to it).
- Open the site, paste a magnet: the file list appears; DevTools › Network
  shows one `/peers` request and 1–3 WebSockets to the primary gateway
  (`PUBLIC_DEFAULT_GATEWAY`).

### Rollback of the site and the gateway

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

### By hand, when the workflow cannot run

Only as a stopgap (GitHub down, a fix that cannot wait for CI): the same
steps as the workflow, from a clean checkout of the commit to deploy, with
a token of step 2 in the shell (never in a file of the repository).

```sh
npm ci
export CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<account id>
# The site: the same build variables as the environment `production`.
SITE_URL=https://<site> PUBLIC_WORKER_URL=https://<gateway> PUBLIC_SEEDERS_URL=https://<host> \
  npm run build -w apps/web
npm run check:dist -w apps/web
# The gateway first, with the site's origin (else 403 on every tunnel).
(cd apps/gateway && npx wrangler deploy --var "ALLOWED_ORIGINS:https://<site>")
(cd apps/gateway && npx wrangler pages deploy ../web/dist --project-name <project-name> --branch main)
unset CLOUDFLARE_API_TOKEN
```

Then *Checking a deploy*. The next automatic deploy replaces both with
what `main` holds.

## VPS service: manual deploy

The VPS service is one binary (crate `magnet-seeders`) installed as
**magnet-stream**, so it can run next to the PoC's `magnet-seeders`
install on the same host (different unit, binary, config, HTTP port and
DHT port). It is the discovery API and the fallback tunnel gateway; it
needs no secret and keeps everything in memory. Ready-made files are in
`services/seeders/deploy/`: `magnet-stream.service`,
`magnet-stream.env.example`, `nginx-magnet-stream.conf` (the
`magnet-seeders.*` files describe the PoC-era install, kept for reference).

| What | Where | Owner, mode |
|---|---|---|
| Binary (and the previous one, for rollback) | `/opt/magnet-stream/magnet-stream`, `magnet-stream.prev`; `REVISION`, `REVISION.prev` (their commits) | `root:root`, 755 (`REVISION*` 644) |
| Environment file (and its last version) | `/etc/magnet-stream/magnet-stream.env`, `.env.bak` | `root:root`, **600** |
| systemd unit | `/etc/systemd/system/magnet-stream.service` | `root:root`, 644 |
| nginx vhost (and its last version) | `/etc/nginx/sites-available/magnet-stream`, `magnet-stream.bak`; symlink in `sites-enabled` | `root:root`, 644 |
| Logs | the journal (`journalctl -u magnet-stream`); `/var/log/nginx/magnet-stream.{access,error}.log` | |

| Port | Protocol | Open to | Why |
|---|---|---|---|
| 443 (and 80 for certbot and the redirect) | TCP | the Internet (Cloudflare) | nginx: `/peers`, `/metadata`, `/v1/tunnel`, `/health` |
| `BIND_ADDR`, `127.0.0.1:8096` | TCP | loopback only | the service, behind nginx; never open it |
| `DHT_PORT`, 6882 | UDP | optional inbound | the DHT node; replies to its own queries pass a stateful firewall anyway |
| `TUNNEL_INBOUND_ADDR` port, 6883 | TCP **and** UDP | the Internet, on the VPS's own IP | inbound peers and uTP of an escalated session; listens only while a session announces |

The commands below assume Debian or Ubuntu, a sudo user, and a hostname
`<host>` (for example `magnet-stream.example.org`) whose DNS record is
proxied by Cloudflare. `<site>` is the site's `SITE_URL`.

### Prerequisites

- **Packages:** `sudo apt-get install -y git build-essential pkg-config nginx certbot python3-certbot-nginx`
  (the C toolchain is for the `ring` crate). Rust through rustup:
  `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y`,
  then `source "$HOME/.cargo/env"`; the repository's
  `rust-toolchain.toml` picks the version at the first build.
- **nginx with the realip module** (the vhost takes the client from
  `CF-Connecting-IP`): `nginx -V 2>&1 | grep -o with-http_realip_module`
  prints `with-http_realip_module` (Debian and Ubuntu packages have it).
- **Cloudflare zone of `<host>`:** the DNS record proxied (orange cloud);
  *Network › WebSockets* **on** (else every `/v1/tunnel` upgrade fails);
  *SSL/TLS › Overview* **Full (strict)** (Cloudflare checks the origin's
  certificate: the Let's Encrypt one from certbot). Cloudflare proxies
  HTTP(S) only: the inbound port (6883) is reached on the VPS's own IP, and
  trackers learn that address from the announce itself. Cloudflare's idle
  timeout on WebSockets (100 s) is above the page's 30 s ping.
- **A provider whose terms accept BitTorrent traffic** (*Exposure of the
  VPS address* below).
- **Free ports:** `sudo ss -lntup` shows nothing on 8096/tcp, 6882/udp,
  6883/tcp and 6883/udp (the PoC's install uses 8080 and UDP 6881).

### 1. Build

On the VPS, as your normal user (not root), from the repository root:

```sh
git clone <repository-url> ~/src/magnet-stream     # first time
cd ~/src/magnet-stream && git fetch && git checkout --detach origin/main
cargo build --release -p magnet-seeders            # -j 1 on a host with 1 GiB of RAM
git rev-parse --short HEAD                         # the commit you are deploying
```

The binary is `target/release/magnet-seeders` (the workspace's `target/`,
at the repository root).

### 2. Install the binary

```sh
sudo install -d -o root -g root -m 0755 /opt/magnet-stream
# Update only: keep the running binary for rollback.
[ -e /opt/magnet-stream/magnet-stream ] && sudo cp -p /opt/magnet-stream/magnet-stream /opt/magnet-stream/magnet-stream.prev
[ -e /opt/magnet-stream/REVISION ] && sudo cp -p /opt/magnet-stream/REVISION /opt/magnet-stream/REVISION.prev
# Copy next to it, then rename: a running binary cannot be overwritten in place.
sudo install -o root -g root -m 0755 target/release/magnet-seeders /opt/magnet-stream/magnet-stream.new
sudo mv /opt/magnet-stream/magnet-stream.new /opt/magnet-stream/magnet-stream
git rev-parse HEAD | sudo tee /opt/magnet-stream/REVISION >/dev/null
```

The new binary runs from the next (re)start, step 4 or 7.

### 3. Environment file

First install:

```sh
sudo install -d -o root -g root -m 0755 /etc/magnet-stream
sudo install -o root -g root -m 0600 services/seeders/deploy/magnet-stream.env.example /etc/magnet-stream/magnet-stream.env
sudoedit /etc/magnet-stream/magnet-stream.env
```

Set at least `ALLOWED_ORIGINS` to the `<site>` origin (comma-separated if
several; scheme and host, no path). Check `BIND_ADDR` (loopback, the port
of the vhost's `proxy_pass`), `DHT_PORT` and `TUNNEL_INBOUND_ADDR` (a free
port ≥ 1024 for TCP and UDP, not `DHT_PORT`; unset: no escalation to this
host). Leave `DHT_BOOTSTRAP` and `ALLOW_PRIVATE_PEERS` unset. Every
variable is described in *Environment variables › VPS service*; memory
budgets in *Memory budgets*.

The file holds no secret, but it stays `root:root` 600: the unit runs as a
`DynamicUser`, and systemd reads `EnvironmentFile=` as root before
dropping privileges, so the service user never needs to read it. Check
with `sudo stat -c '%U:%G %a' /etc/magnet-stream/magnet-stream.env` →
`root:root 600`.

Update: `sudo cp -p /etc/magnet-stream/magnet-stream.env /etc/magnet-stream/magnet-stream.env.bak`,
then compare with the new example and add what is new:

```sh
diff <(sudo grep -oE '^[A-Z][A-Z0-9_]*' /etc/magnet-stream/magnet-stream.env | sort -u) \
     <(grep -oE '^#? ?[A-Z][A-Z0-9_]*=' services/seeders/deploy/magnet-stream.env.example | tr -d '#= ' | sort -u)
```

Lines `>` are variables the file does not set (all optional: unset takes
the default; copy a line from the example to change one). Lines `<` are
variables the service no longer reads: since
M5-01, **delete `WORKER_TOKEN_SECRET`, `TOKEN_TTL_SECS`,
`REFRESH_INTERVAL_SECS` and `ACTIVE_TTL_SECS`** (the PoC's `/swarm` and
tokens). They are ignored, and a secret left there serves nothing.

### 4. systemd unit

```sh
[ -e /etc/systemd/system/magnet-stream.service ] && sudo cp -p /etc/systemd/system/magnet-stream.service /etc/systemd/system/magnet-stream.service.bak
sudo install -o root -g root -m 0644 services/seeders/deploy/magnet-stream.service /etc/systemd/system/magnet-stream.service
sudo systemd-analyze verify /etc/systemd/system/magnet-stream.service   # no output: fine
sudo systemctl daemon-reload
sudo systemctl enable --now magnet-stream     # first install; an update: sudo systemctl restart magnet-stream
```

The unit runs the service as a dedicated unprivileged user that systemd
creates at start (`DynamicUser=yes`, user `magnet-stream`), with
`NoNewPrivileges`, an empty `CapabilityBoundingSet` and
`AmbientCapabilities` (no capability at all: every port is ≥ 1024), a
read-only system (`ProtectSystem=strict`), no home, private `/tmp` and
devices, a system-call filter (`@system-service`), only IPv4/IPv6, unix
and netlink sockets, and `MemoryHigh`/`MemoryMax` (*Memory budgets*).
`systemd-analyze security magnet-stream` rates it about 1.7 ("OK"). If it
fails to start under the sandbox, the unit's comments say which options to
try first. Host-specific changes (memory limits) go in a drop-in,
`sudo systemctl edit magnet-stream`, so the shipped unit can be replaced as
is at the next update.

### 5. Firewall

Two layers, both must let the inbound port through: the host's
(ufw or iptables) and, on most clouds, the provider's network firewall.

**Host.** With ufw:

```sh
sudo ufw allow 80/tcp && sudo ufw allow 443/tcp
sudo ufw allow 6883/tcp && sudo ufw allow 6883/udp    # TUNNEL_INBOUND_ADDR's port
sudo ufw allow 6882/udp                                # optional: DHT_PORT, a fully reachable DHT node
```

Never open `BIND_ADDR`'s port (8096): it is on loopback and only nginx
talks to it. Images without ufw use iptables directly. Oracle Cloud's
Ubuntu images, for one, end the `INPUT` chain with a `REJECT`, so a rule
appended after it never matches: insert the rules before it and save them.

```sh
sudo iptables -L INPUT -n --line-numbers         # the line number <n> of the final REJECT
sudo iptables -I INPUT <n> -p tcp -m state --state NEW --dport 6883 -j ACCEPT
sudo iptables -I INPUT <n> -p udp --dport 6883 -j ACCEPT
sudo netfilter-persistent save                   # survives a reboot (package iptables-persistent)
```

(and the same for 80/443 if they are not open yet; `ip6tables` likewise
when the host has IPv6).

**Provider.** Add an ingress rule for the same port in the provider's
firewall (Oracle Cloud: the subnet's *Security List* or the instance's
*Network Security Group*; elsewhere *security group*, *cloud firewall*):
source `0.0.0.0/0` (and `::/0`), **destination** port 6883 (the source
port stays *all*), protocol TCP, and a second rule for UDP; stateful.
*Troubleshooting › Inbound port unreachable* tells which layer drops
the packets.

### 6. nginx

`services/seeders/deploy/nginx-magnet-stream.conf` does four things, or
escalation fails for every session:

- **Forwards WebSocket upgrades on `/v1/tunnel`.** `Upgrade` and
  `Connection` are hop-by-hop headers: nginx drops them unless told
  otherwise, and the service then gets a plain `GET` and answers **426**
  `websocket_required`. The vhost's `location = /v1/tunnel` sets
  `proxy_http_version 1.1`, `Upgrade $http_upgrade` and `Connection`
  from a `map` (`$magnet_stream_connection_upgrade`, a name of its own so
  it cannot clash with another vhost's), no buffering, and idle timeouts
  of 600 s (`proxy_read_timeout`, `proxy_send_timeout`: nginx resets
  them on traffic either way, so they only need to be well above the
  page's 30 s ping and the service's 90 s idle timeout; the 2 h session cap
  is the service's, `TUNNEL_SESSION_TIMEOUT_S`).
- **Streams `/peers` unbuffered.** `location /` has `proxy_buffering off`
  (the service also sends `X-Accel-Buffering: no`), `gzip off` and
  `proxy_read_timeout 40s` for the 30 s NDJSON stream.
- **Takes the client IP from `CF-Connecting-IP`.** Behind Cloudflare's
  proxy nginx's `$remote_addr` is a Cloudflare address. The service's
  per-IP limits (`/peers`, tunnel upgrades, sockets and announces per IP)
  key on `X-Real-IP` (`CLIENT_IP_HEADER`); with Cloudflare's address in
  it, all clients share one budget (30 upgrades a minute, 4 announced
  info-hashes, 6 announce rounds a minute) and get 429 or `LIMIT_REACHED`
  as soon as a few are active. The vhost lists Cloudflare's ranges in
  `set_real_ip_from` with `real_ip_header CF-Connecting-IP`, so
  `X-Real-IP $remote_addr` carries the real client; a request from outside
  those ranges keeps its own address, so the header cannot be forged by
  going around Cloudflare. The ranges change rarely: refresh the list from
  <https://www.cloudflare.com/ips/> (`ips-v4`, `ips-v6`) when Cloudflare
  announces a change.
- **Logs no client address and no query string** (*Logging*): its own
  `access_log` with the `magnet_stream` format (`$uri`, never
  `$request_uri`, which carries `?ih=`) and `error_log … crit`.

Do not add CORS headers in nginx (here, in a shared snippet or in the
`http` block): the service sets them from `ALLOWED_ORIGINS`, and a second
copy makes browsers reject the response.

**First install:**

```sh
sudo install -o root -g root -m 0644 services/seeders/deploy/nginx-magnet-stream.conf /etc/nginx/sites-available/magnet-stream
sudoedit /etc/nginx/sites-available/magnet-stream      # server_name <host>; proxy_pass ports = BIND_ADDR's
sudo ln -s /etc/nginx/sites-available/magnet-stream /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d <host>                          # adds the listen 443 ssl lines and the http→https redirect
```

certbot's HTTP-01 check goes through Cloudflare's proxy; if it fails
there, issue the first certificate with the record set to *DNS only* for
a minute, or use a Cloudflare Origin CA certificate (also valid for Full
(strict)).

**Update of a vhost certbot already edited: in place, never by
overwriting it.** certbot added `listen 443 ssl`, the certificate lines
and a redirect server to the installed file; copying the new file over it
loses them (and HTTPS with them). Instead:

```sh
sudo cp -p /etc/nginx/sites-available/magnet-stream /etc/nginx/sites-available/magnet-stream.bak
diff -u /etc/nginx/sites-available/magnet-stream.bak services/seeders/deploy/nginx-magnet-stream.conf
sudoedit /etc/nginx/sites-available/magnet-stream
```

and bring the differences over by hand: the blocks before `server {`
(`map`, `log_format`) go to the top of the file (http context, outside any
`server`); the `set_real_ip_from`/`real_ip_header` lines, the
`access_log`/`error_log` lines and the `location` blocks go **inside the
server that has `listen 443 ssl`** (the port-80 server certbot made only
redirects). Keep certbot's lines (marked `# managed by Certbot`) as they
are. Then `sudo nginx -t && sudo systemctl reload nginx`.
(Alternatively overwrite the file and run `sudo certbot --nginx -d <host>`
again, which re-installs the existing certificate.)

**Real client IP, checked once after a deploy.** In the vhost's 443
server, uncomment the `access_log … magnet_stream_realip` line, reload,
then from your own machine `curl -s https://<host>/health`; on the VPS
`sudo tail -n 3 /var/log/nginx/magnet-stream-realip.log` shows
`client=<your public address> via=<a Cloudflare address>`. `client=` a
Cloudflare address means the realip lines are missing from that server
(or the module is). Comment the line out again, reload, and
`sudo rm /var/log/nginx/magnet-stream-realip.log`: it records addresses.

### 7. Health checks and smoke test

On the VPS:

```sh
systemctl status magnet-stream --no-pager      # active (running); Memory: … (high: 768M max: 1G)
curl -s 127.0.0.1:8096/health                  # ok
curl -s -o /dev/null -w '%{http_code}\n' 127.0.0.1:8096/v1/tunnel   # 426: the tunnel route exists (404: a binary older than M4-01)
curl -s -o /dev/null -w '%{http_code}\n' 127.0.0.1:8096/swarm       # 404: the PoC routes are gone (M5-01)
journalctl -u magnet-stream -n 50 --no-pager
```

The journal shows the startup line `starting magnet-seeders` with the
configuration (`cfg`: `inbound_addr: Some(...)` when
the inbound port is set) and `listening`, and no `invalid config value`,
`config value out of range` or `TUNNEL_INBOUND_ADDR uses DHT_PORT ...
inbound peers are off` warning.

From your own machine:

```sh
curl -s https://<host>/health                                         # ok
curl -sI -H "Origin: <site>" https://<host>/health | grep -i access-control-allow-origin   # <site>
curl -sN --max-time 35 "https://<host>/peers?ih=<a 40-hex info-hash>" | head -n 3          # lines arrive one by one, not all at the end
node scripts/check-vps-tunnel.mjs --gateway https://<host> --origin <site>
node scripts/check-vps-tunnel.mjs --gateway https://<host> --origin <site> --inbound <vps-ip>:6883
```

The smoke test (`scripts/check-vps-tunnel.mjs`, *Troubleshooting ›
Escalation `unavailable` › The smoke test*) must print `ok` for every
step; with `--inbound` it also connects to the inbound port through both
firewalls while its announce is active. Then a real session on a thinly
seeded torrent: the escalation reaches `joined`, and the Diagnostics menu
shows bytes received through the VPS (*Data path*) and no failed attempts
(*VPS relay*).

### Updating (redeploy)

The same steps, in order, each keeping the previous version:

1. Build the new commit (step 1).
2. Install the binary, keeping `magnet-stream.prev` (step 2).
3. Back up and update the environment file; delete the variables the
   service no longer reads (step 3).
4. If the unit changed (`diff /etc/systemd/system/magnet-stream.service
   services/seeders/deploy/magnet-stream.service`): back it up, install it,
   `daemon-reload` (step 4).
5. If the vhost changed (`diff` as in step 6): back it up and edit it in
   place, `sudo nginx -t && sudo systemctl reload nginx`.
6. `sudo systemctl restart magnet-stream` and the checks of step 7.

A restart closes every tunnel (close code 4002) and clears the caches;
browsers reconnect and redial from their session memory, the caches refill
within seconds. Check the site's variables too: `PUBLIC_VPS_GATEWAY_URL`
(or `PUBLIC_SEEDERS_URL`) of the GitHub environment `production` point at
`https://<host>`, and `SITE_URL`'s origin is in `ALLOWED_ORIGINS`.

### Rollback

```sh
# Binary
sudo cp -p /opt/magnet-stream/magnet-stream.prev /opt/magnet-stream/magnet-stream.new
sudo mv /opt/magnet-stream/magnet-stream.new /opt/magnet-stream/magnet-stream
sudo cp -p /opt/magnet-stream/REVISION.prev /opt/magnet-stream/REVISION
# Environment and unit, if they were changed
sudo cp -p /etc/magnet-stream/magnet-stream.env.bak /etc/magnet-stream/magnet-stream.env
sudo cp -p /etc/systemd/system/magnet-stream.service.bak /etc/systemd/system/magnet-stream.service && sudo systemctl daemon-reload
sudo systemctl restart magnet-stream
# nginx, if the vhost was changed
sudo cp -p /etc/nginx/sites-available/magnet-stream.bak /etc/nginx/sites-available/magnet-stream
sudo nginx -t && sudo systemctl reload nginx
```

Then the checks of step 7; `cat /opt/magnet-stream/REVISION` names the
commit now running (the one deployed before). Only one step back is
kept: before the next update, fix forward. An older binary ignores
variables it does not know, so an env file newer than the binary is
harmless. Nothing else to undo: the service has no state.

### Memory budgets

The service keeps everything in memory, in caches weighed in bytes with
fixed budgets (decision OQ-22, docs/architecture.md §Storage and
database), and bounds every pool of transient work. Defaults:

| Variable | Default | What it bounds |
|---|---|---|
| `METADATA_CACHE_MB` | 32 MiB | verified info dicts (shared by the `/peers` `info` line and `GET /metadata`); 500 to 1,500 torrents |
| `METADATA_CACHE_MAX_ENTRY_MB` | 4 MiB | larger info dicts are served but not cached |
| `METADATA_FETCHES` | 4 | info-dict fetches in flight (each asks up to 3 peers, buffers at most 8 MiB): 32 MiB at worst |
| `SCOUT_CACHE_MB` | 16 MiB | peer scores, about 96 bytes per address |
| `SCOUT_MAX_ADDRS` | 1,000 | addresses remembered per info-hash |
| `SCOUT_IDLE_SECS` | 7200 | an info-hash nobody asked about for this long is forgotten |
| `PEERS_CACHE_MB` | 16 MiB | finished discovery results (one cache), replayed for `CACHE_TTL_SECS` (300) or `EMPTY_CACHE_TTL_SECS` (30) |
| `PROBE_CONCURRENCY` | 256 | probe sockets in flight in total (a few KiB each in practice; one peer-wire message is capped at 1 MiB) |
| `SCOUT_PER_STREAM` | 64 | probes in flight per `/peers` stream |
| `MAX_PROBE_PEERS` | 1,000 | probes per info-hash per `SCOUT_REPROBE_SECS` (600) window |
| `PEERS_STREAMS_TOTAL` | 200 | concurrent `/peers` streams (small each) |
| `TUNNEL_MAX_SOCKETS` | 256 | concurrent tunnel WebSockets (see below) |
| `TUNNEL_MAX_CONNECTIONS`, `TUNNEL_MAX_PENDING_WRITE_BYTES` | 6, 4 MiB | connections per WebSocket, bytes held for a peer that does not read |
| `TUNNEL_INBOUND_MAX` | 256 | inbound peer connections in total |

Without tunnels the service holds about 150 MiB with these defaults:
64 MiB of caches (32 + 16 + 16), up to 32 MiB of metadata fetches, a few
MiB of probes, and the runtime, DHT node and code. Each tunnel WebSocket
holds at most 8 MiB of peer data not yet sent to the browser, one incoming
message (16 MiB at most; the engine's batches are far smaller) and, per
connection, up to `TUNNEL_MAX_PENDING_WRITE_BYTES` of upload for a peer
that reads slowly (the engine queues at most 2 MiB per peer): a busy one
holds about 10 MiB, the code's hard bound is 48 MiB. Worst case of the
whole service, roughly:

  fixed ≈ `METADATA_CACHE_MB` + `SCOUT_CACHE_MB` + `PEERS_CACHE_MB` + 8 × `METADATA_FETCHES` + 40 MiB

  tunnels ≈ `TUNNEL_MAX_SOCKETS` × (24 MiB + `TUNNEL_MAX_CONNECTIONS` × `TUNNEL_MAX_PENDING_WRITE_BYTES`)

The tunnels' worst case with the defaults (256 × 48 MiB = 12 GiB) is
far above any small VPS and is not what real sessions do, so the systemd
unit caps the service: `MemoryHigh=768M` (above it the kernel reclaims
and slows the service down) and `MemoryMax=1G` (at it the service is
killed and restarted by `Restart=on-failure`; browsers reconnect).
`MemorySwapMax=0` keeps it out of swap. 1 GiB fits the fixed part and
about 85 busy tunnel WebSockets (some 28 escalated sessions): the VPS
carries only sessions that need it. Size it to the host:

| Host RAM | Drop-in (`sudo systemctl edit magnet-stream`) | Env file |
|---|---|---|
| 1 GiB | `MemoryHigh=384M`, `MemoryMax=512M` | `METADATA_CACHE_MB=16`, `SCOUT_CACHE_MB=8`, `PEERS_CACHE_MB=8`, `PROBE_CONCURRENCY=128`, `TUNNEL_MAX_SOCKETS=32` |
| 2 GiB (the shipped unit) | none | defaults |
| 4 GiB or more | `MemoryHigh=1536M`, `MemoryMax=2G` | defaults, or larger caches for more hits |

To make the cap unreachable rather than unlikely, keep `TUNNEL_MAX_SOCKETS`
× (24 MiB + 6 × `TUNNEL_MAX_PENDING_WRITE_BYTES`) + fixed under `MemoryMax`
(for example `TUNNEL_MAX_PENDING_WRITE_BYTES=1048576` and
`TUNNEL_MAX_SOCKETS=24` under 1 GiB), at the price of refusing sessions
(503) sooner.

**Check the memory** after some real use, and after changing a budget:

```sh
systemctl status magnet-stream --no-pager | grep Memory    # current, high, max, peak
systemctl show -p MemoryCurrent -p MemoryPeak -p NRestarts -p Result magnet-stream
ps -o rss=,vsz= -p "$(systemctl show -p MainPID --value magnet-stream)"   # RSS in KiB
journalctl -k --since -1d | grep -i -E 'oom|memory cgroup'                  # kills at MemoryMax
```

RSS settles a little above the caches' fill plus the active tunnels; a
`Result=oom-kill` or a growing `NRestarts` means `MemoryMax` is too low for
the load: raise it, or lower the budgets and `TUNNEL_MAX_SOCKETS`.

### Logging

- **The service** logs to the journal (`journalctl -u magnet-stream`):
  events and counters (`tunnel.session_start`, `tunnel.session_end` with
  reason codes, `tunnel.rejected`, `request refused`, announce rounds),
  never a client IP, a peer address, an info-hash, a magnet or a file
  name. Keep `RUST_LOG=info,mainline=warn` (the example's): the DHT
  library's own info lines name the host's public address, and `debug`
  adds per-connection events. The unit sets `NO_COLOR=1` (read by the
  log formatter, not a variable of the service), so journal lines carry
  no ANSI colour codes. Bound the journal's retention, e.g.
  `MaxRetentionSec=14day` in `/etc/systemd/journald.conf`.
- **nginx** logs this vhost to `/var/log/nginx/magnet-stream.access.log`
  with the `magnet_stream` format: time, method, path (`$uri`, without
  the query string, where `?ih=` and `?magnet=` are), status, bytes,
  duration; no client address. Its error log is at `crit`, because from
  `error` down nginx writes the client address and the whole request line
  of every upstream failure; to troubleshoot, set `error` for a while,
  then back to `crit` and delete what it wrote. The `magnet_stream_realip`
  log exists only for the one-time check of step 6. Other vhosts on the
  host keep their own formats.
- **The gateway** (Workers Logs, `observability` in `wrangler.jsonc`)
  logs reason codes and counters; the client IP is only a rate-limit key
  and is never logged.
- **The browser** keeps its diagnostics locally; the exported report has
  no address, info-hash or file name (decision OQ-19).

### Exposure of the VPS address

While a session announces, the VPS's IP is a peer of that torrent's swarm
for trackers, the DHT and anyone who watches them, so complaints about a
torrent (copyright notices, abuse reports) reach the VPS provider. The
browser is not authenticated (OQ-09): the `Origin` check stops other
sites' pages, not a script that forges the header, so anyone can make the
gateway announce an info-hash of their choosing. The limits bound it, not
prevent it: per WebSocket (`TUNNEL_ANNOUNCES_PER_SOCKET`, 2), per client
IP or IPv6 /64 (`TUNNEL_ANNOUNCES_PER_IP`, 4) and in total
(`TUNNEL_ANNOUNCES_MAX`, 64) info-hashes at once, and announce rounds per
minute per client IP (`TUNNEL_ANNOUNCE_ROUNDS_PER_IP_PER_MINUTE`, 6) and
in total (`TUNNEL_ANNOUNCE_ROUNDS_PER_MINUTE`, 60). Pick a provider whose
terms accept BitTorrent traffic, and know that a few clients that fill
`TUNNEL_ANNOUNCES_MAX` leave the other sessions without escalation (they
are told `LIMIT_REACHED` and go on with what they have). Unset
`TUNNEL_INBOUND_ADDR` to turn the whole feature off.

## Request limits

Minimal abuse limits, all configurable (decisions OQ-08, OQ-14;
docs/architecture.md §Tunnel protocol and request budget › Rules). Beyond
them, the handshake gate (a tunnel reaches only peers that answer the
BitTorrent handshake for the session's info-hash), the address policy (no
private or reserved address, no port below 1024) and the `Origin`
allow-list apply on both gateways.

### Cloudflare gateway

| Limit | Default | Variable | Beyond it |
|---|---|---|---|
| WebSocket upgrades per minute per client IP | 30 | `TUNNEL_UPGRADES_PER_MINUTE` | 429, before any Durable Object exists |
| WebSockets per session (`?session=`) | 3 | `TUNNEL_SOCKETS_PER_SESSION` | 429 |
| Connections per WebSocket | 6 (Cloudflare's own limit per invocation) | `TUNNEL_MAX_CONNECTIONS` | `failed` |
| Session length | 2 h | `TUNNEL_SESSION_TIMEOUT_S` | close 4001, the browser renews (below) |
| Idle connection or WebSocket | 90 s | `TUNNEL_IDLE_TIMEOUT_MS` | closed |
| Bytes held for a peer that does not read | 4 MiB | `TUNNEL_MAX_PENDING_WRITE_BYTES` | that connection closed |

The per-IP limit is the Workers Rate Limiting binding `UPGRADE_LIMITER`
(`wrangler.jsonc` `ratelimits`: a fixed 6,000 units per 60 s, each upgrade
consuming 6,000 / `TUNNEL_UPGRADES_PER_MINUTE`; approximate and per
Cloudflare location). The plan's own quotas (100,000 Worker and Durable
Object requests a day on the free plan, docs/architecture.md §Cost model)
come on top.

**To change one:** add it to `vars` in `apps/gateway/wrangler.jsonc` (a
string, e.g. `"TUNNEL_UPGRADES_PER_MINUTE": "60"`), try it under
`npm run dev -w apps/gateway`, and merge to `main`: the next deploy
applies it. A malformed or out-of-range value makes the gateway refuse
every tunnel (500 `gateway_misconfigured`, the variable's name in the
logs), so check the range in *Environment variables › Cloudflare
gateway*. In an emergency, deploy by hand with the same
`--var ALLOWED_ORIGINS:<site origin>` as the workflow plus
`--var TUNNEL_UPGRADES_PER_MINUTE:<n>`, then commit the value, or the next
automatic deploy reverts it.

### VPS service

| Limit | Default | Variable | Beyond it |
|---|---|---|---|
| `/peers` (and `/metadata`) requests per minute per client IP | 30 | `PEERS_PER_IP_PER_MINUTE` | 429 |
| Concurrent `/peers` streams per client IP | 4 | `PEERS_STREAMS_PER_IP` | 429 |
| Concurrent `/peers` streams in total | 200 | `PEERS_STREAMS_TOTAL` | 429 |
| Length of one `/peers` stream | 30 s | `PEERS_STREAM_SECS` | the stream ends |
| Tunnel: upgrades per minute per client IP, WebSockets per session, connections, session length, idle, bytes held | as the Cloudflare gateway | the same `TUNNEL_*` names | as above |
| Tunnel: concurrent WebSockets per client IP / in total | 12 / 256 | `TUNNEL_SOCKETS_PER_IP` / `TUNNEL_MAX_SOCKETS` | 429 / 503 |
| Announces: info-hashes per WebSocket / per client IP / in total; rounds per minute per IP / in total | 2 / 4 / 64; 6 / 60 | `TUNNEL_ANNOUNCES_*`, `TUNNEL_ANNOUNCE_ROUNDS_*` | `LIMIT_REACHED` |
| Inbound peers per session / in total / still handshaking | 16 / 256 / 64 | `TUNNEL_INBOUND_PER_SESSION`, `TUNNEL_INBOUND_MAX`, `TUNNEL_INBOUND_PENDING` | refused |

The per-IP limits key on the client address nginx passes in `X-Real-IP`,
right only with the vhost's real-IP lines (*VPS service: manual deploy ›
6. nginx*). **To change one:** edit `/etc/magnet-stream/magnet-stream.env`
and `sudo systemctl restart magnet-stream` (tunnels drop and reconnect).
An invalid value is logged (`invalid config value` / `config value out of
range`) and the default is used: check the journal after the restart. A
Cloudflare WAF rate-limiting rule on `<host>` can be added in front of
nginx; none is configured by this repository.

### Session length

A gateway session lasts at most 2 hours (`TUNNEL_SESSION_TIMEOUT_S`, both
gateways; decision OQ-07, revised on 2026-12-10). The cap ends a gateway
session, not the download: the gateway closes the WebSockets with code
4001 (a later upgrade to that session gets 410) and the engine opens a
new session and goes on, redialling from its session memory; the VPS
escalation renews its own the same way. A download runs until complete as
long as it makes progress (60 s without progress ends it) and the page
keeps it active. Each renewal costs one billed upgrade per WebSocket every
2 hours. Lowering the cap renews more often; raising it (up to 86,400 s)
keeps a Durable Object, and its duration charge, alive longer for the same
download.

### Turnstile (not implemented)

A Cloudflare Turnstile check before session creation is a documented
option (decision OQ-08), **not implemented**: the limits above are the
whole protection today. If the gateways are abused despite them, the
first steps are lower limits, Cloudflare WAF rules and `ALLOWED_ORIGINS`.
Adding Turnstile would take a widget on the page, a token sent with the
first upgrade of a session, a server-side Siteverify call in the Worker
(and on the VPS) before the upgrade, and a secret key stored with
`npx wrangler secret put` (and in the VPS env file, mode 600), never in
`vars` or a `PUBLIC_*` variable.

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
   nginx forwards WebSocket upgrades on `/v1/tunnel` (*VPS service: manual
   deploy › 6. nginx*). `curl -i https://<vps>/health` → `200`, and
   `node scripts/check-vps-tunnel.mjs --gateway https://<vps> --origin https://<site>`
   → every step `ok`. Size the VPS for it: every byte now crosses it
   (memory: *Memory budgets*; bandwidth: docs/architecture.md §Cost model).
2. Set the environment variable `PUBLIC_DEFAULT_GATEWAY=vps` in the
   GitHub environment `production` (and `PUBLIC_VPS_GATEWAY_URL` if the
   tunnel endpoint is not on the `PUBLIC_SEEDERS_URL` host).
3. Re-run the last *Deploy* (or push to `main`): the site is rebuilt with
   the new primary. Check DevTools › Network: the `/v1/tunnel` WebSockets
   go to the VPS host, none to `workers.dev`.

To switch back, delete the variable (or set `cloudflare`) and deploy again.
The gateway Worker keeps being deployed either way, so the switch is
instant in both directions.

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

On the VPS (M4-02, docs/tunnel-protocol.md › Announce and inbound
connections) the announce needs `TUNNEL_INBOUND_ADDR` (e.g.
`0.0.0.0:6883`: a port of at least 1024, free on the host for TCP and UDP,
and not `DHT_PORT`) and that port open in both firewalls for TCP and UDP,
since inbound peers connect over TCP and over uTP (M4-04e); behind a port
forward, `TUNNEL_ANNOUNCE_PORT` is the public port (forward TCP and UDP).
The port listens only while a session announces and closes when the last
one ends; without `TUNNEL_INBOUND_ADDR` the feature is off and sessions
are told so (`announced` UNSUPPORTED; the page shows that the relay could
not join). A `TUNNEL_INBOUND_ADDR` on `DHT_PORT` turns it off too (logged
at startup). The announce goes to the session's trackers,
`DEFAULT_TRACKERS` and the DHT (`TUNNEL_ANNOUNCE_DHT=0` to skip it). Leave
`DHT_BOOTSTRAP` unset in production (the DHT library's public routers);
`none` keeps the node off the public DHT, which is what the tests do
(tools/harness `HERMETIC_VPS_VARS`). The VPS also takes the hole punches of
BEP 55 over uTP on the same port (M4-05); nothing to configure.

| Public build variable | Default | Meaning |
|---|---|---|
| `PUBLIC_VPS_GATEWAY_URL` | `PUBLIC_SEEDERS_URL` if set | the escalation target; `off`, or neither variable set: no VPS gateway, escalation off (a build error with `PUBLIC_DEFAULT_GATEWAY=vps`; the built-in seeders address of builds without variables is never taken for a tunnel gateway) |
| `PUBLIC_ESCALATION_AFTER_SECONDS` | `90` | few peers or a rate under the bitrate this long: escalate (1–3600) |
| `PUBLIC_SLOW_NOTICE_SECONDS` | `30` | a rate under the bitrate this long: the swarm health's `belowBitrate` flag (the page no longer shows a notice: the speed tag's colour says it, UX-03) (1–3600) |
| `PUBLIC_ESCALATION_MIN_PEERS` | `2` | "few peers" is fewer than this many delivering (1–64) |
| `PUBLIC_ESCALATION_WITHDRAW_SECONDS` | `600` | escalated, and the session's own peers enough this long: withdraw the announce (1–3600) |

An invalid value fails `astro build` with `invalid gateway configuration:
…`. The diagnostics report counts escalated sessions, by reason, the
inbound peers and the failed attempts on the VPS gateway by outcome
(`health.tunnel.details.escalation`; see *Troubleshooting › Escalation
`unavailable`*).

Which path carried a session's bytes shows in the page's diagnostics
(M4-08): *Data path (last session)* in the Diagnostics menu, and in the
exported report `tunnel.paths` per session (bytes received and sent, and
connections, through Cloudflare, through the VPS, from web seeds and from
WebRTC peers) with totals and the VPS share in the `tunnel` health section.

Locally, the "only NATed peers" scenario: `npm run stack -w tools/e2e -- --nat` prints a
magnet and the `npm run dev -w apps/web` command with the variables (short
thresholds); the page shows the escalation, the seed connects in through
the VPS, and the notice that the swarm is slower than the video.

## Web seeds and WebRTC peers

Both run in the browser, with no gateway and no billed request.

### Web seeds

Web seeds (M5-02, BEP 19: `ws=` in the magnet, `url-list` in the info
dict) are fetched with direct HTTP range requests. A web seed is used only
if its server answers cross-origin range requests
(`Access-Control-Allow-Origin`, `Range` allowed, ideally `Content-Range`
exposed), over https when the site is served over https. Their bytes are a
path of their own, `webseed`, and `tunnel.webseeds` in the report says why
web seeds failed or were dropped (`network` is also what a server without
CORS headers gives: a web seed whose first request fails that way, before
it ever sent a byte, is dropped at once, since the browser hides the
difference and retrying cannot help; one that delivered before is retried
with back-off, IMP-06; the price: a seed whose very first request meets a
passing network blip, at the start of a session, is dropped too, until the
next session). Nothing to configure.

### WebRTC peers

WebRTC peers (M5-03, docs/architecture.md §Chunk recovery › Peer
sources): a session announces to the `wss:` trackers of the magnet (at
most 4; never a tracker the magnet does not list, never a `ws:` one from
the https site) beside the tunnels, and connects over WebRTC data channels
to the peers they relay. Nothing waits for them, and a tracker that fails
is retried with back-off, then dropped. The browser needs transferable
`RTCDataChannel` (Chromium 130+); without it the session has no WebRTC
peers and contacts no WebSocket tracker.

| Public build variable | Default | Meaning |
|---|---|---|
| `PUBLIC_WEBRTC_ICE_SERVERS` | `stun:stun.l.google.com:19302` | the RTCPeerConnections' ICE servers: comma-separated `stun:`/`stuns:` URLs (at most 4); `none`: no ICE server (host candidates only); `off`: no WebRTC peers at all. STUN only: a TURN server needs credentials, which never go into the public bundle |

The STUN server learns the user's public address when a WebRTC connection
is set up (only for magnets with a `wss:` tracker). An invalid value fails
`astro build` with `invalid gateway configuration: …`. The Diagnostics
menu's *Data path* shows the bytes received from WebRTC peers, and the
report's `health.tunnel.details.paths.webrtc` sums them.

## Chromecast

Casting is path B of UX-Q1 (docs/decisions/cast.md, docs/player.md ›
Casting): the page starts our own Cast receiver with the Cast Web Sender
SDK and serves it the file's bytes over a LAN WebRTC data channel.

| What | Where |
|---|---|
| App ID | the Google Cast SDK Developer Console (cast.google.com/publish), a *Custom Receiver*; the build variable `PUBLIC_CAST_APP_ID` (a GitHub variable; not secret) |
| Receiver URL registered for it | `https://magnet-stream.pages.dev/receiver/`, exactly (trailing slash included). It is `src/pages/receiver.astro`, built to `dist/receiver/index.html` and deployed with every site deploy: a site rollback rolls the receiver back too |
| Staging | **one Cast app serves staging and production for now**. OPEN POINT: once there are users, register a second (unpublished) app whose receiver URL is the staging deployment's `/receiver/`, and build staging with its App ID |
| Devices | while the app is unpublished, only the test devices registered by serial number in the console can run it (about 15 minutes, then reboot the device). Publishing makes it available to every Cast device |

How it fits the site:

- **No third-party script unless casting is possible.** The sender SDK
  (`www.gstatic.com/cv/js/sender/v1/cast_sender.js`) is loaded only when
  all of these hold:
  - the player says the current file may be cast (the adapter's
    `setCastable`, from `canCast`: every file but an empty one);
  - the browser is Chromium with the Presentation API (not iOS, not
    Firefox or Safari);
  - `PUBLIC_CAST_APP_ID` is valid;
  - the browser says a receiver for that App ID is around
    (`PresentationRequest` availability).

  Without all of these nothing loads, not even the availability check. `check-dist` fails a build whose pages carry a static
  third-party script. The receiver page loads Google's CAF receiver script;
  both answer with `Cross-Origin-Resource-Policy: cross-origin`, so they
  load under the site's COOP/COEP (`public/_headers`, unchanged). The site
  sends no CSP; one added later needs `script-src https://www.gstatic.com`.
- **One service worker.** The receiver registers the site's own
  `/stream-sw.js` (scope `/`): it serves the cast file at
  `/stream/<random token>/<n>`, a URL never reused (a reused URL plays the
  previous file's bytes from Chromium's media cache), and passes every
  other request through.
- **Data path.** Host ICE candidates only (no STUN, no TURN): the sender
  and the Chromecast must be on the same LAN, without guest Wi-Fi or AP
  isolation between them. The Chromecast with Google TV took about
  23 Mbit/s over the data channel: files above about 15 Mbit/s may stall
  on the TV.
- **What can be cast.** Every file is tried (decision 2026-12-16,
  docs/decisions/cast.md; `cast/format.ts`). Known to play on the
  Chromecast with Google TV: MP4 H.264/AAC, WebM VP9/Opus, MKV H.264/AAC.
  Anything else (HEVC, AV1, AC-3, AVI…) may fail on the TV: the receiver
  reports it, playback returns to the page and the button hides for that
  file; a file whose audio codec the TV lacks may play without sound.
- **Privacy.** No file name, info-hash, magnet or device name is sent to
  the receiver or logged; the receiver shows status words only.

Checking it after a deploy (once the Cast button is in the player, U4-05):
on Chrome desktop on the TV's LAN, open the site, play an MP4, press Cast,
pick the device. The TV shows "Connecting…",
then the video. If the device never appears in the picker, check that its
serial number is registered (unpublished app) and that it was rebooted
since.

## Troubleshooting

### Escalation `unavailable`

The page shows that the relay could not join, the Diagnostics menu's *VPS
relay* lines are red, or an exported report has sessions with
`health.tunnel.details.escalation.unavailable` > 0 and no bytes through the
VPS (`paths.vps.downloaded` 0). The session tried the VPS gateway and gave
up: after up to 5 WebSockets (`upgrades`, retried 5, 10, 20, 40 s apart) or
at the first refused announce.

#### What happened on 2026-11-24 (M4-09 review, root cause)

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
   had no `Upgrade`/`Connection` forwarding and `proxy_read_timeout 40s`:
   every upgrade would reach the service as a plain `GET` and get **426**
   `websocket_required` (verified with the old vhost in front of a current
   binary). Fixed in the vhost: `location = /v1/tunnel`.
2. **The client IP was Cloudflare's.** `X-Real-IP $remote_addr` carried a
   Cloudflare address: every client shared the per-IP limits. Fixed in the
   vhost with `real_ip_header CF-Connecting-IP` for Cloudflare's ranges.

The redeploy of 2026-12-09 then met the remaining traps, now steps of
the runbook: a certbot-managed vhost must be edited in place (overwriting
it drops HTTPS), the real IP is checked once through a log, and the
inbound port must be open in the provider's firewall too, before an
iptables `REJECT` (*Inbound port unreachable* below).

A page cannot see why a WebSocket upgrade failed (the browser reports
only an error and close code 1006), so the diagnostics say which of
three things happened, and a smoke test reproduces the escalation's first
steps from a shell.

#### The smoke test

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
| TCP `ECONNREFUSED`, timeout | nginx down, firewall on 443 | `systemctl status nginx`, the firewalls (*VPS service: manual deploy › 5. Firewall*) |
| TLS | expired or wrong certificate, `http` port | `certbot renew`, the URL's scheme |
| upgrade **404** | binary older than M4-01 (no `/v1/tunnel`), or another service at that URL | redeploy (*Updating*); the URL |
| upgrade **426** `websocket_required` (or a 200 page) | nginx does not forward `Upgrade`/`Connection` | the vhost's `location = /v1/tunnel`, reload nginx |
| upgrade **403** `origin_not_allowed` | the site's origin is not in `ALLOWED_ORIGINS` | add it, `systemctl restart magnet-stream` |
| upgrade **403** without that code | a Cloudflare WAF / firewall rule or an nginx `deny` | the rule |
| upgrade **429** | per-IP limit; for everyone at once: nginx passes Cloudflare's address | wait a minute; `real_ip_header CF-Connecting-IP` in the 443 server |
| upgrade **502/503/504** | nginx cannot reach the service | `systemctl status magnet-stream`, `proxy_pass` vs `BIND_ADDR` |
| upgrade **52x** (through Cloudflare) | Cloudflare cannot reach or trust the origin | nginx, firewall for Cloudflare's ranges, origin certificate (Full (strict)) |
| subprotocol missing | old binary, or a proxy dropping `Sec-WebSocket-Protocol` | redeploy; the proxy |
| announce `UNSUPPORTED` | `TUNNEL_INBOUND_ADDR` unset, or on `DHT_PORT` (logged at startup) | set it (e.g. `0.0.0.0:6883`), restart |
| announce `LIMIT_REACHED` | `TUNNEL_ANNOUNCES_*` or announce rounds used up | retry in a minute; check the limits |
| announce `INTERNAL_ERROR` | the inbound port could not be opened (taken) | `ss -lntup`, `journalctl -u magnet-stream` |
| no answer / closed 1002 | a binary older than M4-02, or a proxy buffering frames | redeploy; `proxy_buffering off` |
| inbound TCP (with `--inbound`) | the inbound port is closed in a firewall | *Inbound port unreachable* below |

The smoke test cannot check UDP (uTP on the inbound port): open it with
the TCP rule. `npm run e2e:check-vps -w tools/e2e` runs the script against
local gateways (all ok; origin refused; inbound off; a proxy without
upgrade; a 404 binary; a closed port; TLS on a plain port).

#### Reading the diagnostics

The engine counts every failed attempt on the VPS gateway once, by what
went wrong (M4-10), with cause names and close codes only (no address, URL
or info-hash):

| Outcome | Keys | Means |
|---|---|---|
| never opened (`notOpened`) | `error` | the upgrade got an HTTP status other than 101, or DNS/TCP/TLS failed (the page cannot tell which: run the smoke test) |
| | `timeout` | no answer to the upgrade within 10 s |
| | `subprotocol` | it opened without `magnet-tunnel.v1` |
| closed after opening (`closed`) | a WebSocket close code (`1006`, `4000`, `4002`, `1002`, ...) | the WebSocket opened, then closed before the session was done with it: 1006 dropped (a proxy timeout or reset), 4000 idle, 4002 gateway shutdown, 1002 protocol error (docs/tunnel-protocol.md › Session lifetime); 4001 (session length) is renewed, not counted |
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

### `.torrent` file refused or not playing

A `.torrent` picked or dropped on the home page (IMP-01) is read in the
page and parsed again in the session worker; nothing about it (its name,
trackers, web seeds, info-hash) is logged or put in the diagnostics.

- *"This .torrent file is too large."*: over 16 MiB + 256 KiB (the metadata
  cap plus room for the outer dict), refused before it is read.
- *"This is not a valid .torrent file."*: not strict bencode, no `info`
  dict, no piece hashes, or an info dict that `parseInfoDict` refuses (the
  limits of fetched metadata apply). Odd `announce`, `announce-list` or
  `url-list` shapes are not a reason: they are skipped.
- The file list shows but nothing downloads: the file's trackers reach the
  VPS through the `/peers` stream (its `magnet=` parameter) and its
  top-level `url-list` becomes web seeds, which must allow CORS
  (*Web seeds and WebRTC peers* above; `health.tunnel.details.webseeds` in a report).
- A session started from a file has metadata source `file` in the report
  (`visits[].sessions[].metadata.source`); after a reload it is `cache`:
  the URL holds the file's magnet and the info dict comes from session
  memory.

### Inbound port unreachable

Escalated sessions join (`announced` ACTIVE) but get no inbound peers, or
the smoke test's `--inbound` step fails. Find the layer that drops the
packets. From a machine **outside** the VPS's network, to the VPS's own
address (not the Cloudflare-proxied name):

```sh
nc -vz -w 5 <vps-ip> 6883
```

| Answer | Means | Where to look |
|---|---|---|
| connected | open, and a session is announcing | nothing to fix |
| `Connection refused` (ECONNREFUSED) | the path is open and nothing listens: normal outside an announce (the port listens only while a session announces) | run the smoke test with `--inbound` to test it during one |
| `No route to host` (EHOSTUNREACH) | the host's iptables rejected it (the `REJECT --reject-with icmp-host-prohibited` at the end of `INPUT`) | insert the rule before that `REJECT` and save it (*5. Firewall*) |
| timeout | dropped before the host answered: the provider's firewall (Security List, NSG, security group), or a host rule that `DROP`s | the provider's ingress rule (destination port 6883, TCP and UDP) |

To see whether packets reach the VPS at all, on the VPS:

```sh
sudo tcpdump -ni any port 6883
```

while probing from outside: no packet at all → dropped upstream (the
provider); packets in and an RST or ICMP back → the host (no listener, or
iptables); packets in and nothing back → a host rule that drops. The same
capture shows UDP (uTP) arriving. Stop it as soon as you are done: it
shows peer addresses.

### A search plugin can't be reached

The user reads "Can't reach this address. The server may be down, or it may
not allow this site to read it." when adding a plugin, or "<plugin>: can't be
reached, or doesn't allow this site" under the results. The browser asks the
plugin's own server directly: **our gateways and the VPS play no part**, and
nothing about it is in their logs. A report counts it as
`search_failed_unreachable`, without the plugin's name or address.

From any machine, with the address the user added:

```sh
npm run check-plugin -- https://<plugin>/manifest.json --query sintel
curl -i 'https://<plugin>/manifest.json'
```

| What it shows | Cause | Who fixes it |
|---|---|---|
| no answer, or a certificate error | the plugin's server is down | its author |
| an answer without `Access-Control-Allow-Origin: *`, also on an error or a redirect | the browser hides it from the page. The most common case | its author (docs/search-plugins.md § 7) |
| a redirect on the search | the page refuses it | its author |
| all good | the user's network, an extension or a proxy blocks that host | the user: open the manifest's address in a tab |

A plugin on the user's own computer has its own words ("Check that the plugin
is running, and that your browser lets this site reach apps on this device"):
the browser's permission for the site may have been refused (in Chrome, the
icon left of the address), and Safari may not allow it at all
(docs/search-plugins.md § 2).

## Give the kit to plugin authors

Three files, built from this repository; authors need nothing else but
`docs/search-plugins.md`:

```sh
npm ci
npm run build -w tools/search-plugin-kit
ls tools/search-plugin-kit/dist
# check-plugin.mjs  search-plugin-kit.d.mts  search-plugin-kit.mjs
```

To publish them, by hand, on the repository's page on GitHub:

1. *Releases* › *Draft a new release*.
2. *Choose a tag*: type a new one, such as `search-plugin-kit-1.0.0`, and
   *Create new tag on publish*, on `main` (push first the code the files were
   built from).
3. A title, and in the description the line to read first:
   `docs/search-plugins.md` § 14.
4. Drag the three files onto *Attach binaries*, wait for them to be uploaded,
   then *Publish release*.
5. Only then add the release's address to `docs/search-plugins.md` § 14,
   *Get the kit*: today it says to build the files.

A fix is a new release with a new tag: authors keep the copy they took. The
tag starts no deploy.

## Environment variables

Every variable the code reads, by component (`scripts/env-docs.mjs`,
run by `npm test`, fails when one is missing here or in
`services/seeders/deploy/magnet-stream.env.example`, or when a row names a
variable nothing reads any more). Secrets exist only in the deploy
workflow; every other value is public or harmless.

### Cloudflare gateway (Worker variables)

`vars` of `apps/gateway/wrangler.jsonc` (deployed by the workflow; see
*Request limits › Cloudflare gateway* to change one), `.dev.vars` or
`--var` under `wrangler dev`. A malformed or out-of-range value refuses
every tunnel (500 `gateway_misconfigured`). No secret (`wrangler secret
list` is empty). Bindings, not variables: `TUNNEL` (the Durable Object
namespace) and `UPGRADE_LIMITER` (the rate limiter; its `limit` must stay
6000, a test checks it).

| Variable | Purpose | Default | Secret |
|---|---|---|---|
| `ALLOWED_ORIGINS` | origins (comma-separated, `*` any) allowed to open tunnels and read CORS responses; others get 403 before the upgrade | `http://localhost:4321` in `wrangler.jsonc`; the `SITE_URL` origin at deploy | no |
| `ALLOW_PRIVATE_PEERS` | `1`: tunnels may dial loopback/private addresses, honoured only for requests to a loopback host; `wrangler dev` only (`.dev.vars` / `--var`), never in `wrangler.jsonc` (a test enforces it) | unset (off) | no |
| `TUNNEL_CONNECT_TIMEOUT_MS` | TCP connect timeout of an `open` (100–60000) | `5000` | no |
| `TUNNEL_HANDSHAKE_TIMEOUT_MS` | wait for the remote's BitTorrent handshake (100–60000) | `10000` | no |
| `TUNNEL_MAX_CONNECTIONS` | connections per WebSocket (1–16); Cloudflare holds 6 per invocation, raise only on a spike deployment | `6` | no |
| `TUNNEL_IDLE_TIMEOUT_MS` | a connection or WebSocket without traffic is closed (1000–600000) | `90000` | no |
| `TUNNEL_SESSION_TIMEOUT_S` | maximum length of a gateway session; the engine renews it (5–86400) | `7200` | no |
| `TUNNEL_SOCKETS_PER_SESSION` | WebSockets per `?session=` object (1–8) | `3` | no |
| `TUNNEL_FAILED_CONNECT_HOLD_MS` | a timed-out connect keeps its slot this long, as the platform does (0–60000, OQ-03) | `20000` | no |
| `TUNNEL_UPGRADES_PER_MINUTE` | upgrades per minute per client IP, then 429 (1–600) | `30` | no |
| `TUNNEL_MAX_PENDING_WRITE_BYTES` | bytes held for a peer that does not read, then its connection is closed (65536–268435456) | `4194304` | no |

### VPS service (`/etc/magnet-stream/magnet-stream.env`)

Read once at startup (`sudo systemctl restart magnet-stream` after a
change). Every one is optional: unset takes the default, an invalid value
is logged and replaced by the default. None is secret; the file is still
root-only (600). The example file lists them all, those normally left
unset commented out.

| Variable | Purpose | Default | Secret |
|---|---|---|---|
| `BIND_ADDR` | HTTP listen address; in production loopback, behind nginx | `0.0.0.0:8080` (example: `127.0.0.1:8096`) | no |
| `ALLOWED_ORIGINS` | origins (comma-separated, or `*`) allowed to call the API from a browser (CORS) and to open `/v1/tunnel` (403 otherwise); unset: no CORS header, and only requests without `Origin` reach the tunnel | unset | no |
| `CLIENT_IP_HEADER` | header with the client IP set by nginx; trusted only on connections from loopback | `X-Real-IP` | no |
| `RUST_LOG` | log filter (tracing `EnvFilter`) | `info` (example: `info,mainline=warn`) | no |
| `ALLOW_PRIVATE_PEERS` | `1`/`true`: stream and probe loopback/private addresses, and let tunnels dial them for requests made straight to a loopback listener without `CLIENT_IP_HEADER` (never through nginx). Local tests only | off | no |
| `CACHE_TTL_SECS` | a finished `/peers` lookup that found a live peer is replayed from memory this long | `300` | no |
| `EMPTY_CACHE_TTL_SECS` | the same for a lookup that found nobody alive | `30` | no |
| `DEADLINE_MS` | connect timeout of an HTTP tracker request (the whole request: 1 s more), and the time to the `/peers` response head (1 s more) | `3000` | no |
| `DEFAULT_TRACKERS` | comma-separated tracker URLs replacing the built-in list (about 10 public trackers), also used by announces | built-in list | no |
| `MAX_TRACKERS` | trackers queried per request (the magnet's plus the defaults, deduplicated) | `20` | no |
| `PEERS_CACHE_MB` | memory for cached discovery results, weighed in bytes | `16` | no |
| `DHT_PORT` | UDP port of the DHT node; must differ from the inbound port | `6881` (example: `6882`) | no |
| `DHT_BOOTSTRAP` | DHT bootstrap nodes: unset, the library's public routers; `none`, no bootstrap (tests); or `host:port,…` | unset | no |
| `PEERS_STREAM_SECS` | a `/peers` stream closes after this long (1–120) | `30` | no |
| `PEERS_PER_IP_PER_MINUTE` | `/peers` (and `/metadata`) requests per minute per client IP, then 429 | `30` | no |
| `PEERS_STREAMS_PER_IP` | concurrent `/peers` streams per client IP, then 429 | `4` | no |
| `PEERS_STREAMS_TOTAL` | concurrent `/peers` streams in total, then 429 | `200` | no |
| `PROBE_CONCURRENCY` | scout probes (TCP connections) in flight in total | `256` | no |
| `MAX_PROBE_PEERS` | probes per info-hash per `SCOUT_REPROBE_SECS` window; beyond it addresses are sent unprobed | `1000` | no |
| `PROBE_CONNECT_TIMEOUT_MS` | TCP connect timeout of a probe or a metadata fetch | `2500` | no |
| `PROBE_TIMEOUT_MS` | hard cap on one probe | `5000` | no |
| `PROBE_UNCHOKE_WAIT_MS` | how long a probe waits for an unchoke after saying it is interested | `2500` | no |
| `SCOUT_PER_STREAM` | probes in flight per `/peers` stream | `64` | no |
| `SCOUT_REPROBE_SECS` | an address probed more recently is answered from memory (at most 30 s while nobody in the swarm is alive) | `600` | no |
| `SCOUT_HALF_LIFE_SECS` | remembered scores fade toward 0.2 (unknown) with this half-life | `1800` | no |
| `SCOUT_IDLE_SECS` | an info-hash nobody asked about for this long is forgotten | `7200` | no |
| `SCOUT_CACHE_MB` | memory for remembered scores (about 96 bytes per address) | `16` | no |
| `SCOUT_MAX_ADDRS` | addresses remembered per info-hash (oldest dead dropped first) | `1000` | no |
| `METADATA_DEADLINE_MS` | time budget of one info-dict fetch from peers | `15000` | no |
| `METADATA_CACHE_MB` | memory for cached info dicts (shared by `/peers` and `/metadata`) | `32` | no |
| `METADATA_CACHE_MAX_ENTRY_MB` | larger info dicts are served but not cached | `4` | no |
| `METADATA_FETCHES` | info-dict fetches in flight in total (buffers bounded to this × 8 MiB) | `4` | no |
| `TUNNEL_CONNECT_TIMEOUT_MS` | tunnel: TCP connect timeout of an `open` (100–60000) | `5000` | no |
| `TUNNEL_HANDSHAKE_TIMEOUT_MS` | tunnel: wait for the remote's handshake (100–60000) | `10000` | no |
| `TUNNEL_MAX_CONNECTIONS` | tunnel: connections per WebSocket (1–64) | `6` | no |
| `TUNNEL_IDLE_TIMEOUT_MS` | tunnel: a connection or WebSocket without traffic is closed (1000–600000) | `90000` | no |
| `TUNNEL_SESSION_TIMEOUT_S` | tunnel: maximum session length; the engine renews it (5–86400) | `7200` | no |
| `TUNNEL_SOCKETS_PER_SESSION` | tunnel: WebSockets per `?session=` (1–8), then 429 | `3` | no |
| `TUNNEL_UPGRADES_PER_MINUTE` | tunnel: upgrades per minute per client IP (1–600), then 429 | `30` | no |
| `TUNNEL_MAX_PENDING_WRITE_BYTES` | tunnel: bytes held for a peer that does not read, then its connection is closed (65536–268435456) | `4194304` | no |
| `TUNNEL_SOCKETS_PER_IP` | tunnel: concurrent WebSockets per client IP (1–1000), then 429 | `12` | no |
| `TUNNEL_MAX_SOCKETS` | tunnel: concurrent WebSockets in total (1–100000), then 503; bounds file descriptors and memory | `256` | no |
| `TUNNEL_INBOUND_ADDR` | inbound peers: listen address while a session announces (TCP and UDP/uTP on one port, ≥ 1024, not `DHT_PORT`); unset: no announce | unset (example: `0.0.0.0:6883`) | no |
| `TUNNEL_ANNOUNCE_PORT` | port announced to trackers and the DHT; `0` the listener's (else 1024–65535, for a forwarded port) | `0` | no |
| `TUNNEL_ANNOUNCE_INTERVAL_S` | re-announce period while announcing (60–3600) | `900` | no |
| `TUNNEL_ANNOUNCE_DHT` | also announce to the DHT (`0` to disable) | `1` | no |
| `TUNNEL_INBOUND_PER_SESSION` | inbound connections per session (1–256) | `16` | no |
| `TUNNEL_INBOUND_MAX` | inbound connections in total (1–100000) | `256` | no |
| `TUNNEL_INBOUND_PENDING` | inbound connections still handshaking, in total (1–10000) | `64` | no |
| `TUNNEL_ANNOUNCES_PER_SOCKET` | info-hashes one WebSocket may announce (1–16) | `2` | no |
| `TUNNEL_ANNOUNCES_MAX` | info-hashes announced at once on the gateway (1–10000) | `64` | no |
| `TUNNEL_ANNOUNCES_PER_IP` | info-hashes the WebSockets of one client IP (an IPv6 /64) may announce at once (1–1000) | `4` | no |
| `TUNNEL_ANNOUNCE_ROUNDS_PER_IP_PER_MINUTE` | announce rounds (a new swarm, or trackers added to one) a client IP may start per minute (1–600) | `6` | no |
| `TUNNEL_ANNOUNCE_ROUNDS_PER_MINUTE` | announce rounds started per minute on the gateway, all clients together (1–10000) | `60` | no |

### Site build (public build variables)

Read by `astro build` (`npm run build -w apps/web`, the deploy workflow:
each can be a variable of the GitHub environment `production` with the
same name) and baked into the public bundle: **never a credential**. The
build fails on an invalid gateway, escalation or ICE value (`invalid
gateway configuration: …`).

| Variable | Purpose | Default | Secret |
|---|---|---|---|
| `SITE_URL` | the site's public address (Astro `site`); its origin becomes the gateway's `ALLOWED_ORIGINS` at deploy and must be in the VPS's | unset (dev); required by the deploy | no |
| `PUBLIC_WORKER_URL` | the Cloudflare tunnel gateway | the built-in production address (`gateway-config.ts`); required by the deploy | no |
| `PUBLIC_SEEDERS_URL` | the VPS discovery API (`/peers`, `/metadata`); also the VPS gateway when `PUBLIC_VPS_GATEWAY_URL` is unset | the built-in production address (never taken for a tunnel gateway); required by the deploy | no |
| `PUBLIC_VPS_GATEWAY_URL` | the VPS tunnel gateway; `off`: none, escalation off | `PUBLIC_SEEDERS_URL` when set | no |
| `PUBLIC_DEFAULT_GATEWAY` | primary gateway, `cloudflare` or `vps` (*Default data path*) | `cloudflare` | no |
| `PUBLIC_ESCALATION_AFTER_SECONDS` | few peers or a rate under the bitrate this long: escalate (1–3600) | `90` | no |
| `PUBLIC_SLOW_NOTICE_SECONDS` | a rate under the bitrate this long: the page says so (1–3600) | `30` | no |
| `PUBLIC_ESCALATION_MIN_PEERS` | "few peers" is fewer than this many delivering (1–64) | `2` | no |
| `PUBLIC_ESCALATION_WITHDRAW_SECONDS` | escalated and the session's own peers enough this long: withdraw (1–3600) | `600` | no |
| `PUBLIC_LOOKUP_CAP_SECONDS` | hard cap on one file-list lookup (a non-positive or non-numeric value: the default) | `120` | no |
| `PUBLIC_WEBRTC_ICE_SERVERS` | WebRTC ICE servers: `stun:`/`stuns:` URLs (at most 4), `none`, or `off` (no WebRTC) | `stun:stun.l.google.com:19302` | no |
| `PUBLIC_CAST_APP_ID` | the Cast App ID (8 hex digits) of the custom receiver at `<SITE_URL>/receiver/` (*Chromecast*); unset or malformed: no Cast, nothing loaded (the build does not fail; the deploy workflow rejects a malformed one) | unset | no (the App ID is public by design) |
| `PUBLIC_CAST_TEST_HOOK` | **tests only** (`e2e:cast`, `e2e:cast:libmedia`, `e2e:layout`): `1` makes the player take its Cast adapter and timeouts from the page (`window.__mwCastTestAdapter`, `cast/test-hook.ts`) instead of the Cast SDK. Never set for a deploy: `check:dist` fails a build that contains the hook | unset (no hook in the bundle) | no |

### Deploy workflow (GitHub environment `production`)

`.github/workflows/deploy.yml` reads these, and the Site build variables
above under the same names (`SITE_URL`, `PUBLIC_WORKER_URL` and
`PUBLIC_SEEDERS_URL` required, https). Setup: *Automatic deploy › One-time
setup*. CI (`ci.yml`) has no secret.

| Variable | Purpose | Default | Secret |
|---|---|---|---|
| `CLOUDFLARE_API_TOKEN` | wrangler's credentials: Account › Workers Scripts Edit and Cloudflare Pages Edit, one account, with an expiry | none (required) | **yes**: environment secret |
| `CLOUDFLARE_ACCOUNT_ID` | the Cloudflare account | none (required) | yes: environment secret (not sensitive alone) |
| `PAGES_PROJECT` | the Pages project name (`wrangler pages deploy --project-name`) | none (required) | no: environment variable |

### Tests and local tools

Read by the e2e suites, the harness and the spike CLI; never deployed.

| Variable | Purpose | Default | Secret |
|---|---|---|---|
| `E2E_GATEWAY` | which gateway the engine e2e suites run against: `cloudflare` (wrangler dev) or `vps` (the service, `cargo build`) | `cloudflare` | no |
| `E2E_GATEWAY_URL` | use an already running gateway instead of starting `wrangler dev` (`e2e`, `e2e:scout`) | unset | no |
| `E2E_SIZE` | torrent size of the tunnel e2e and of `e2e:interop` (e.g. `64MiB`) | `32MiB` / `16MiB` | no |
| `E2E_DEBUG` | libmedia e2e: page debug logs, printed at the end | unset | no |
| `VPS_GATEWAY_BIN` | a prebuilt `magnet-seeders` binary for the harness, instead of a debug `cargo build` | unset | no |
| `CHROMIUM_PATH` | the Chromium the browser e2e suites drive | system Chromium, then Playwright's | no |
| `REQUIRE_BROWSER_E2E` | fail, instead of skipping, when no Chromium is found (CI sets it) | unset | no |
| `REQUIRE_INTEROP_E2E` | fail, instead of skipping, when Docker is missing for `e2e:interop` (CI sets it) | unset | no |
| `INTEROP_CLIENTS` | `e2e:interop`: only these clients (`libtorrent`, `transmission`) | both | no |
| `INTEROP_PEER_LOG` | `e2e:interop`: the libtorrent peer logs its alerts | unset | no |
| `INTEROP_TRANSMISSION_LOG` | `e2e:interop`: Transmission's `message-level` | `4` | no |
| `OPFS_E2E_QUOTA_MIB` | `e2e:opfs`: storage quota of the test browser profile | `2048` | no |
| `MEASUREMENTS_OUT` | where the browser e2e writes its measurements | `tools/e2e/results/browser-session[-vps].json` | no |
| `CAST_SCREENSHOTS` | `e2e:cast`: a directory where it also saves screenshots of the player in each cast state (available, connecting, loading, playing, reconnecting, the error line) at 375×667 and 1920×1080 | unset (none) | no |
| `LIBRARY_SCREENSHOTS` | `e2e:library`: a directory where it also saves screenshots of the Library (both tabs, with data and empty, 375×667 and 1920×1080, light and dark) | unset (none) | no |
| `FEW_SEEDERS_BUDGET_S` | `e2e:few-seeders`: declared time of the four scenarios | `120` | no |
| `SPIKE_GATEWAY` | spike CLI: default `--gateway` | unset | no |
| `SPIKE_PEER` | spike CLI: default `--peer` | unset | no |

The browser e2e suites also read `PUBLIC_DEFAULT_GATEWAY` (Site build) to
know which gateway the built site uses.

## Local checks (what CI runs)

```sh
npm run build -w apps/web && npm run check:dist -w apps/web
(cd apps/gateway && npx wrangler deploy --dry-run --outdir /tmp/gateway-bundle)
actionlint .github/workflows/*.yml
node scripts/env-docs.mjs          # every environment variable documented (also in `npm test`, so `npm run verify`)
```

The VPS files, from a checkout, before a deploy (on the VPS itself:
`sudo nginx -t` and `sudo systemd-analyze verify
/etc/systemd/system/magnet-stream.service`, step 4 and 6):

```sh
# nginx: the vhost inside a minimal http block, in the official image
printf 'events {}\nhttp {\n    include /etc/nginx/vhost.conf;\n}\n' > /tmp/nginx-check.conf
docker run --rm -v /tmp/nginx-check.conf:/etc/nginx/nginx.conf:ro \
  -v "$PWD/services/seeders/deploy/nginx-magnet-stream.conf:/etc/nginx/vhost.conf:ro" \
  nginx:stable nginx -t
# systemd: where the binary is not installed, the only complaint would be
# "Command /opt/magnet-stream/magnet-stream is not executable", so check a
# copy that runs /usr/bin/true instead (no output, exit 0)
mkdir -p /tmp/unit-check && sed 's#^ExecStart=.*#ExecStart=/usr/bin/true#' \
  services/seeders/deploy/magnet-stream.service > /tmp/unit-check/magnet-stream.service
systemd-analyze verify /tmp/unit-check/magnet-stream.service
systemd-analyze security --offline=yes services/seeders/deploy/magnet-stream.service | tail -n 1   # 1.7 OK
```
