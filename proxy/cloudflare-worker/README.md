# Cloudflare Worker proxy — varnox.blacklord.tech → InstaBox

**Recommended path: no card, no VPS, no Tunnel.** Cloudflare Tunnel /
Zero Trust asks for a payment method on file before Tunnels can be
used, even for the Free plan ($0/month) — that is why this Worker
exists. Workers on the free tier do not ask for that.

Chain:

```
visitor → https://varnox.blacklord.tech
  → Cloudflare Worker (worker.js in this folder)
  → https://3000-agrhxbjsoerweubom5ul5tk73m.instabox.tech
  → central Varnox backend on InstaBox machine lucky-rocket-6779 (:3000)
```

Only the **central** site needs the domain. Workers (the other
InstaBox machines that run bots) stay behind it on their
`instabox.tech` URLs — never point the domain at a worker.

## Before you start

1. **Domain active on Cloudflare.** `blacklord.tech` must use
   Cloudflare nameservers and show as Active in the Cloudflare
   dashboard. The Worker route in `wrangler.toml` will not work
   until it is.
2. **Central site running on InstaBox.** On machine
   `lucky-rocket-6779` (`m_agrhxbjsoerweubom5ul5tk73m`), start the
   Varnox backend on port 3000 and **publish port 3000**. Copy the
   exact URL it gives you — it should be
   `https://3000-agrhxbjsoerweubom5ul5tk73m.instabox.tech`.
   Check it first, before any Worker:
   ```bash
   curl https://3000-agrhxbjsoerweubom5ul5tk73m.instabox.tech/api/health
   ```
   It should return the health JSON. If that fails, the Worker
   will fail too — fix the backend / published port first.
3. **Check the upstream host in `worker.js`.** The constant
   `UPSTREAM_HOST` at the top is already set to that host. If you
   ever re-publish the port or move the central site to another
   machine, update that one constant and re-deploy the Worker.
   Do not put `varnox.blacklord.tech` there.

## Deploy — dashboard (no CLI, no login in a terminal)

1. Cloudflare dashboard → **Workers & Pages** → **Create** →
   **Worker** (or "Create Worker").
2. Name it `varnox-proxy`.
3. Delete the starter code, paste the whole of `worker.js` in its
   place, and click **Deploy**.
4. Add the route: on the Worker page → **Settings** → **Triggers**
   → **Add route**, pattern `varnox.blacklord.tech/*`, zone
   `blacklord.tech`. (If you deploy with wrangler below, the route
   in `wrangler.toml` does this for you.)
5. No A record is needed for this route — the route itself is what
   Cloudflare uses to send `varnox.blacklord.tech` to the Worker.

## Deploy — CLI (wrangler)

```bash
cd proxy/cloudflare-worker
npm i -g wrangler
wrangler login
# This opens a browser page to authorise wrangler with your
# Cloudflare account (blacklorddev@gmail.com). No token is pasted.
wrangler deploy
```

`wrangler.toml` sets the name (`varnox-proxy`), the entrypoint
(`worker.js`) and the route (`varnox.blacklord.tech/*`).

## Test

```bash
curl https://varnox.blacklord.tech/api/health
# Same JSON as the direct InstaBox health check above.
```

Then open `https://varnox.blacklord.tech` in a browser, log in,
and deploy a bot — the live-log SSE stream should work through
the Worker (the Worker streams the response body, it does not
buffer it).

If the direct InstaBox check works but the domain check fails:

- **Cloudflare route missing / domain not Active** — check the
  Worker has the `varnox.blacklord.tech/*` trigger and the zone
  is Active.
- **InstaBox routing error / 404 "This URL is not published"** —
  the Worker is almost certainly sending the wrong Host header.
  Check `UPSTREAM_HOST` in `worker.js` and that the port is
  still published. The Worker must send
  `Host: 3000-agrhxbjsoerweubom5ul5tk73m.instabox.tech`, never
  `Host: varnox.blacklord.tech`.
- **502 / 503 from the Worker** — the InstaBox machine is paused
  or offline. The Worker cannot wake it; keep-it-alive does that.
  Wait for it to wake, then retry.

## How it works (what the Worker does)

- Forwards the request method, headers and body to the upstream,
  as a stream (no buffering, so SSE live logs pass through).
- Sets `Host` to the InstaBox hostname, because InstaBox routes
  by Host. Sends `X-Original-Host: varnox.blacklord.tech`,
  `X-Forwarded-Host` (the InstaBox hostname) and
  `X-Forwarded-Proto: https` so the backend can still see the
  real domain. The backend is proxy-aware (`app.set('trust proxy', 1)`).
- Passes the upstream status, headers and body through unchanged.
- Rewrites any `Location` header that points at the
  `instabox.tech` host back to `varnox.blacklord.tech`, so
  redirects stay on your domain.
- Cookies pass through exactly as set. InstaBox strips the
  `Domain` attribute and adds `Secure`, so the browser keeps the
  cookie for exactly `varnox.blacklord.tech`, over HTTPS only.

## Private published port (optional)

The public `instabox.tech` URL stays reachable unless port 3000
is published as **private**. To make the custom domain the only
way in:

1. Publish port 3000 as private in InstaBox and copy the token
   it shows (the part after `?_token=`).
2. Set it as a Worker secret — never in the code:
   ```bash
   wrangler secret put INSTABOX_PORT_TOKEN
   # or: Workers & Pages → varnox-proxy → Settings → Variables
   # → Add variable, type Secret, name INSTABOX_PORT_TOKEN
   ```
3. Uncomment the `INSTABOX_PORT_TOKEN` block in `worker.js` and
   re-deploy. The Worker then sends
   `Authorization: Bearer <token>` to InstaBox, and InstaBox
   strips it before the request reaches the backend.

Do not paste the token in chat, in `worker.js`, or in
`wrangler.toml`.

## Limits — read before relying on it

- **Workers free tier: 100,000 requests/day**, 10 ms CPU per
  request on free (streaming helps — the Worker does almost no
  work per request, it just forwards). If the site grows past
  100k requests/day, Cloudflare will ask you to upgrade; the
  Worker itself will not silently pay for it.
- **WebSockets / SSE pass through**, but long-lived connections
  count against the request — a live-log stream held open is one
  request, not one per event. Do not leave dozens of log streams
  open at once on the free tier.
- **The Worker cannot wake a paused InstaBox machine.** If the
  central machine pauses, the Worker returns a plain 503
  ("temporarily unavailable — the InstaBox machine is paused or
  offline") until keep-it-alive wakes it. The central site on
  InstaBox still pauses after 30 minutes idle and its run caps
  at 8 hours on the free plan — the Worker changes the domain,
  not the InstaBox limits. See `docs/MULTI_WORKER.md`.
- **The public `instabox.tech` URL stays live** unless you make
  the port private (above).
- **No secrets in this folder.** `worker.js` and `wrangler.toml`
  contain only the public domain and the public InstaBox
  hostname — both are visible to anyone who visits the site
  anyway. The only secret is the optional private-port token,
  which lives as a Worker secret, never in a file.
