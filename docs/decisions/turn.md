# TURN relay for WebRTC peers

Status: **explained, not scheduled.** Found by the post-M5 review (2026-12-10).

### The problem in simple terms

Two browsers that want to talk directly first have to find a way to reach
each other. Most home and mobile connections sit behind a **NAT**: the
router shares one public address among every device in the house and only
lets in traffic that answers something sent from inside. It is like an
apartment building with one street address and a doorman who only lets in
replies to letters the residents sent.

WebRTC tries, in order:

1. **Direct (host candidates):** works only on the same network, or
   machines with a public address.
2. **STUN (what the site uses today):** each browser asks a public STUN
   server "what address do you see me from?". Both then send packets to
   each other's public address at the same time, so each doorman sees an
   answer to a letter his resident just sent and opens the door. This is
   *hole punching*. It works for most home routers.
3. **TURN:** when hole punching fails, both browsers connect to a **relay
   server** on the internet and the relay forwards every byte between
   them. Like two people who cannot visit each other meeting at a post
   office that passes letters back and forth.

Hole punching fails with "strict" NATs: many mobile carriers (carrier-grade
NAT), corporate and university networks, some routers. Public measurements
put the share of WebRTC connections that need a relay at roughly 10–20%.
With STUN only, those peers are simply never connected: the session does
not fail, it just has fewer WebRTC peers (the tunnels and web seeds still
work).

### What adding TURN would mean

- **A TURN server.** Open source `coturn` (or a hosted service). It could
  run on the VPS next to the seeders service, or elsewhere.
- **Credentials, which must not be public.** A TURN server relays traffic
  for anyone who has its password, so the password cannot go into the
  site's JavaScript (anyone could read it and use the relay for free; the
  project also forbids secrets in a public bundle). The usual solution is
  **short-lived credentials**: the server and our backend share a secret;
  when a session starts, the backend gives the page a username like
  `<expiry time>:<random id>` and a password computed from the secret
  (HMAC, the "TURN REST API" scheme coturn supports). The credentials
  stop working after, say, one hour. Our backend here would be the
  Cloudflare gateway Worker or the VPS service (a small endpoint, rate
  limited, Origin checked).
- **Bandwidth costs.** Unlike STUN (a few tiny packets), TURN carries
  every byte of the video for the relayed peers. A 2 GB film fetched over a
  relayed WebRTC peer means 2 GB in and 2 GB out on the relay. This is the
  real cost and the reason TURN needs limits: per-session byte caps,
  per-IP quotas, a total bandwidth cap, and probably relaying only when
  the swarm has no other source.
- **Privacy.** The relay sees which peers talk to which (not what they
  say, which is encrypted by WebRTC's DTLS), and the operator becomes
  responsible for traffic it relays. For a BitTorrent client this matters
  legally in some countries; it needs a decision before any code.
- **Engine and page changes are small:** `webrtc-config.ts` would accept
  `turn:`/`turns:` URLs fetched at run time (not built in), `rtc-host.ts`
  passes them with their credentials to `RTCPeerConnection`, and a
  diagnostics counter tells how many WebRTC peers came through the relay.

### Recommendation

Not now. WebRTC peers are an extra source next to the tunnels and web
seeds; the peers TURN would add are the minority, and each of their bytes
would cost relay bandwidth comparable to what the Cloudflare/VPS tunnels
already carry. Revisit if measurements show WebRTC peers are a large share
of useful data **and** many set-ups fail at ICE (add a diagnostics counter
of ICE failures first: that number decides whether TURN is worth it).
Needs a human decision (cost, legal exposure), recorded here, before
implementation.
