# Custom domain with a reverse proxy

The real Varnox Host site is the central backend (Node on port 3000).
To reach it on your own domain — for example `varnox.blacklord.tech`
or `host.varnox.site` — point that domain at a proxy host and put a
reverse proxy in front of the backend. There are four variants, and they
differ only in where the central backend runs and what does the proxying:

- **Variant D — Cloudflare Worker proxy (recommended: no card, no
  VPS, no Tunnel).** The Worker in `proxy/cloudflare-worker/`
  forwards `varnox.blacklord.tech` straight to the central
  InstaBox URL. No proxy host, no A record, no payment method.
  Full steps in `proxy/cloudflare-worker/README.md`.
- **Variant A — central site on a direct VPS.** The backend runs on the
  same VPS as the proxy (nginx → `127.0.0.1:3000`). Use
  `proxy/nginx.conf`.
- **Variant B — central site on InstaBox.** The backend runs on an
  InstaBox machine (port 3000 published), and the proxy runs on a
  separate always-on host — for example the boxd VPS — and forwards to
  the published InstaBox URL over HTTPS. Use
  `proxy/instabox/nginx.conf` or `proxy/instabox/Caddyfile`. InstaBox
  does **not** host your domain and does **not** issue the certificate;
  the proxy host does both.
- **Variant C — same as Variant B, but the proxy host is a free
  Vertex Nodes VPS (no boxd).** The free Vertex VPS is IPv6-only, so
  there are two paths: **Path A (free)** — Cloudflare Tunnel, no
  IPv4, no A record, use `proxy/vertex/nginx-tunnel.conf`; **Path B**
  — buy a dedicated IPv4 for 2,500 BOLTs and use
  `proxy/vertex/Caddyfile` with a normal A record. Full steps are in
  `proxy/vertex/README.md`. Note: Tunnel Path A needs Zero Trust
  activation, which asks for a payment method on file even for the
  Free plan — that is why Variant D exists.

In Variants A–C the domain must point at the **proxy host**, not at a
worker: workers stay behind the central site on their `instabox.tech`
URLs, and users only ever see the one central domain. Variant D is
the exception — there is no proxy host at all; the Cloudflare Worker
route itself sends the domain to the Worker, which forwards it to
the central InstaBox URL.

No real domain, IP or secret is hardcoded anywhere in this project.
Every config here uses the placeholder `YOUR_DOMAIN` — replace it with
the exact domain you own before you run anything.

## (a) DNS — point the domain at the proxy host

In your domain registrar's DNS, or in Cloudflare DNS if the domain's
nameservers are Cloudflare's, add one record:

- Type: **A**
- Name / Host: the subdomain you want, for example `varnox` (which makes
  `varnox.blacklord.tech`) or `host` (which makes `host.varnox.site`).
  Use `@` if you want the bare domain itself.
- Value: the **public IP of the proxy host** — the machine running
  nginx / Caddy. In Variant A that is the same VPS as the backend. In
  Variant B that is the separate proxy host (for example the boxd VPS,
  `109.94.96.223`) — **not** an InstaBox machine, and **not** an
  `instabox.tech` URL (an A record cannot point at a URL).
- TTL: leave the default.

Then choose ONE of these:

- **Cloudflare proxy (orange cloud):** turn the proxy on for that record.
  Visitors connect to Cloudflare, Cloudflare connects to your VPS.
  In Cloudflare, set SSL/TLS to **Full (Strict)** — see step (c).
- **DNS-only (grey cloud) + certbot:** leave the proxy off. Visitors
  connect straight to your VPS, and certbot gets the certificate — see
  step (c).

Wait for DNS to propagate, then check it from the proxy host:

```bash
dig +short YOUR_DOMAIN
# should print the proxy host's public IP
```

## (b) Variant A — nginx on the direct VPS (backend on the same machine)

Install nginx, copy the template, replace the placeholder, enable it:

```bash
sudo apt update && sudo apt install -y nginx
sudo cp proxy/nginx.conf /etc/nginx/sites-available/varnox
sudo nano /etc/nginx/sites-available/varnox
# Replace EVERY occurrence of YOUR_DOMAIN with your real domain.
sudo ln -s /etc/nginx/sites-available/varnox /etc/nginx/sites-enabled/varnox
sudo nginx -t
sudo systemctl reload nginx
```

`proxy/nginx.conf` proxies to `http://127.0.0.1:3000`, forwards
`Host`, `X-Real-IP`, `X-Forwarded-For` and `X-Forwarded-Proto`, and
keeps live-log SSE streams alive (`proxy_http_version 1.1`,
`Upgrade` / `Connection` headers, `proxy_buffering off`,
`proxy_read_timeout 3600s`). It also sets `client_max_body_size 10m`.

## (b) Variant B — central site on InstaBox, proxy on a separate host

Use this when the central Varnox site runs on InstaBox. The chain is:

```
visitor → https://YOUR_DOMAIN
  → proxy host (boxd VPS, DNS A record + TLS certificate live here)
  → https://3000-INSTABOX_ID.instabox.tech   (published port 3000)
  → central Varnox backend on the InstaBox machine (Node :3000)
```

1. **On the central InstaBox machine, publish port 3000** (InstaBox
   dashboard or CLI) and start the backend there (`npm start` in the
   project, or `docker compose up -d --build`). Copy the exact public
   URL it gives you — it looks like
   `https://3000-INSTABOX_ID.instabox.tech`, where `INSTABOX_ID` is
   the machine ID **without** the `m_` prefix. Check it first, before
   any proxy: `curl https://3000-INSTABOX_ID.instabox.tech/api/health`
   should return the health JSON.
2. **On the proxy host** (for example the boxd VPS), install the proxy
   of your choice and copy the matching template, replacing
   `YOUR_DOMAIN` and `3000-INSTABOX_ID.instabox.tech` in it:
   - **Caddy (simplest — certificate is automatic):**
     ```bash
     # install Caddy (Debian/Ubuntu, see the install commands at the
     # top of proxy/instabox/Caddyfile), then:
     sudo cp proxy/instabox/Caddyfile /etc/caddy/Caddyfile
     sudo nano /etc/caddy/Caddyfile
     # Replace YOUR_DOMAIN and 3000-INSTABOX_ID.instabox.tech.
     sudo systemctl reload caddy
     ```
     Caddy fetches a Let's Encrypt certificate for `YOUR_DOMAIN`
     automatically — no certbot step. Port 80 must be reachable for
     the challenge.
   - **nginx:**
     ```bash
     sudo apt update && sudo apt install -y nginx
     sudo cp proxy/instabox/nginx.conf /etc/nginx/sites-available/varnox
     sudo nano /etc/nginx/sites-available/varnox
     # Replace YOUR_DOMAIN and 3000-INSTABOX_ID.instabox.tech.
     sudo ln -s /etc/nginx/sites-available/varnox /etc/nginx/sites-enabled/varnox
     sudo nginx -t
     sudo systemctl reload nginx
     # Then get the certificate: sudo certbot --nginx -d YOUR_DOMAIN
     # (see step (c)), or use the Caddy variant above instead.
     ```
   - **nginx in Docker on the proxy host:**
     ```bash
     docker compose -f docker-compose.instabox-proxy.yml up -d
     # mounts proxy/instabox/nginx.conf; no backend service in it.
     ```
3. **The critical rule — do not change this.** InstaBox routes a
   request to the right published port **by the Host header**, so the
   proxy must send the port's own hostname as Host:
   - nginx: `proxy_set_header Host 3000-INSTABOX_ID.instabox.tech;`
     plus `proxy_ssl_server_name on;` and `proxy_pass
     https://3000-INSTABOX_ID.instabox.tech;` (HTTPS, port 443).
   - Caddy: `header_up Host 3000-INSTABOX_ID.instabox.tech` inside
     `reverse_proxy https://3000-INSTABOX_ID.instabox.tech { ... }`.
   If the proxy sends `Host: YOUR_DOMAIN` to InstaBox instead,
   InstaBox cannot route the request and the site will not load.
   Your custom domain is carried separately, in `X-Original-Host`,
   so the backend can still see which domain the visitor used.
   Both templates already do this — the warning is here so nobody
   "fixes" the Host header back to `$host` / `{host}`.
4. **The public InstaBox URL stays reachable too.** Publishing a port
   gives it a public `instabox.tech` URL, and pointing your domain at
   the proxy does **not** hide it — anyone with that URL can still
   reach the central site directly. That is fine for testing. If you
   want the custom domain to be the **only** way in, publish port 3000
   as a **private** port in InstaBox instead, and add its token to the
   proxy config (both InstaBox templates have the commented-out line
   for it: nginx `proxy_set_header Authorization "Bearer
   INSTABOX_PORT_TOKEN";`, Caddy `header_up Authorization "Bearer
   INSTABOX_PORT_TOKEN"` — replace the placeholder with the token
   InstaBox shows for that port, and leave the line commented out for
   a public port). Keep in mind the InstaBox machine itself still
   pauses after 30 minutes idle and its run caps at 8 hours on the
   free plan — the proxy cannot keep it awake; that is keep-it-alive's
   job (see `docs/MULTI_WORKER.md`).

## (b, alternative) nginx in Docker Compose

If you run the backend with Compose, use the separate proxy file instead
of installing nginx on the host:

```bash
# 1. Replace YOUR_DOMAIN in BOTH files (or just the docker one):
#    proxy/nginx.docker.conf  (the Compose variant — upstream is the
#    service name varnox-host, because 127.0.0.1 inside a container
#    means the nginx container itself)
# 2. Start both files together:
docker compose -f docker-compose.yml -f docker-compose.proxy.yml up -d --build
docker compose -f docker-compose.yml -f docker-compose.proxy.yml logs -f nginx
```

`docker-compose.proxy.yml` adds an `nginx` service (image `nginx:alpine`)
that mounts `proxy/nginx.docker.conf`, maps ports 80 and 443, depends on
the `varnox-host` service, and restarts unless stopped. It does not
change `docker-compose.yml` — run that file alone and the site still
works on port 3000 with no proxy, exactly as before. For HTTPS with
Compose, either put Cloudflare in front (Full (Strict)) or run certbot
on the host and mount the certificates into the nginx service — see
step (c).

## (c) HTTPS — Cloudflare, certbot, or Caddy automatic (pick one)

For **Variant B with Caddy**, there is no step (c) at all: Caddy gets
the Let's Encrypt certificate for `YOUR_DOMAIN` automatically when it
starts. The two options below are for nginx.

**Cloudflare Full (Strict):**

1. In Cloudflare, set SSL/TLS → **Full (Strict)**.
2. Create an Origin Certificate (SSL/TLS → Origin Server → Create
   Certificate) for `YOUR_DOMAIN`, save the certificate and key on the
   VPS, for example `/etc/ssl/certs/varnox-origin.pem` and
   `/etc/ssl/private/varnox-origin.key`.
3. Uncomment the 443 server block at the bottom of `proxy/nginx.conf`,
   replace `YOUR_DOMAIN` and the two certificate paths in it, and change
   the port-80 block to redirect instead of proxying:
   `return 301 https://$host$request_uri;`
4. `sudo nginx -t && sudo systemctl reload nginx`

**Certbot / Let's Encrypt (DNS-only, no Cloudflare proxy):**

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d YOUR_DOMAIN
# certbot rewrites proxy/nginx.conf for you: it adds the 443 server block
# with the Let's Encrypt certificate and a redirect from port 80 to 443.
# It auto-renews; check with: sudo certbot renew --dry-run
```

Do not use both at once: if Cloudflare's proxy is on (orange cloud),
certbot's HTTP challenge cannot reach your VPS directly, so use the
Cloudflare origin certificate instead.

## (d) Start the backend and test

```bash
# Host install:
npm start
# or Compose:
docker compose up -d --build
# or Compose + proxy:
docker compose -f docker-compose.yml -f docker-compose.proxy.yml up -d --build

curl http://localhost:3000/api/health
# {"ok":true,"engine":"docker","bots":1,...}

curl https://YOUR_DOMAIN/api/health
# same JSON, through the proxy — if this works, the domain is live.
# Then open https://YOUR_DOMAIN in a browser and log in.
```

If `https://YOUR_DOMAIN/api/health` fails but the backend answers
directly (Variant A: `localhost:3000`; Variant B:
`https://3000-INSTABOX_ID.instabox.tech/api/health`), the backend is
fine and the problem is DNS, the proxy or the certificate — check
`sudo nginx -t`, `sudo systemctl status nginx` (or `sudo systemctl
status caddy` / `sudo journalctl -u caddy -f`), and
`sudo tail -f /var/log/nginx/error.log`. For Variant B, also check the
Host rule in step (b): if InstaBox returns a routing error, the proxy
is almost certainly sending `Host: YOUR_DOMAIN` instead of the
`3000-...instabox.tech` hostname.

## (e) What a custom domain cannot do

- **The Muse-hosted preview link cannot take a custom domain.** The
  preview at `muse.ai/s/...` is a hosted preview only; it stays on that
  link. A custom domain only works for the real project behind your own
  proxy host.
- **InstaBox does not host the domain or the certificate.** An InstaBox
  machine cannot take a custom domain directly — there is no place in
  InstaBox to add one. The domain lives on the proxy host (DNS A record
  + TLS certificate), and the proxy forwards to InstaBox. That is
  Variant B above, not a limitation you can work around inside
  InstaBox. A worker's public address is likewise its `instabox.tech`
  URL — point your domain at the proxy host, never at a worker, and add
  the workers in Admin → Workers with their `instabox.tech` URLs (see
  `docs/MULTI_WORKER.md`). Users never see the worker URLs.
- **The public InstaBox URL stays live unless the port is private.**
  See step (b), Variant B, point 4: pointing a domain at the proxy
  does not hide `https://3000-....instabox.tech`. Make the port private
  (+ token in the proxy) if the custom domain should be the only way in.
- **Workers are not public websites.** Only the central site needs a
  domain and HTTPS. A worker only needs its port published so the
  central backend can reach it.
