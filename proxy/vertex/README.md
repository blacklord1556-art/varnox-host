# Proxy-only VPS on Vertex Nodes (free, no card, no boxd)

You want a proxy-only host for your custom domain — something that
just forwards your domain to the central Varnox site on InstaBox —
and you do **not** want to use the boxd VPS for it. This is that
setup: a free Vertex Nodes VPS as the proxy host, nothing else running
on it.

## What Vertex gives you (checked 2026-12-16)

- **Free VPS:** 4 GB RAM, 2 vCores, 50 GB disk, full root SSH,
  Ubuntu 24.04 / Debian 13 / CentOS Stream, nodes in Los Angeles,
  Chicago and Amsterdam.
- **Sign-in:** Discord only, at **dash.vertexnodes.top** — no credit
  card, no invite wall, no trial expiration timer on the free
  baseline. Pick **Linux VPS**, pick Ubuntu 24.04, pick a region,
  deploy.
- **Size:** a proxy only needs about 50 MB of RAM (Caddy / nginx).
  4 GB is far more than the 1 GB a proxy-only VPS needs — you will
  not run out.
- **The catch — IPv4 is NOT free:** the free VPS comes with **IPv6
  only**. A dedicated public IPv4 costs **2,500 BOLTs** (one-time
  prepaid credits; a $5 top-up buys 5,000 BOLTs, so an IPv4 costs
  about half of one $5 top-up). Check IPv4 availability for your
  chosen node inside dash.vertexnodes.top before deploying.

That one catch decides which path below you take. Both end at the
same place — `https://YOUR_DOMAIN` opening the Varnox site on
InstaBox — and both keep the same critical rule: the proxy must send
InstaBox's own hostname as the `Host` header, never your domain (see
`proxy/README.md`, Variant B). InstaBox does not host your domain or
its certificate; the proxy host / Cloudflare does.

## Step 0 — get the VPS (both paths)

1. Open **https://dash.vertexnodes.top** and sign in with Discord.
2. Choose **Linux VPS** → **Ubuntu 24.04** → a region with capacity
   (Los Angeles, Chicago or Amsterdam).
3. Deploy. Note the SSH details the dashboard shows you, then SSH in:
   ```bash
   ssh root@<the IP or hostname Vertex shows you>
   sudo apt update && sudo apt install -y nginx curl
   ```
   The free VPS's address is IPv6 — SSH with the address Vertex
   shows, from a network that can reach IPv6, or use the dashboard's
   console if your network cannot.

## Step 1 — check the InstaBox side first (both paths)

On the central InstaBox machine (`lucky-rocket-6779`, the one already
running), publish port 3000 and start the backend there, then check
it directly — before any proxy:

```bash
curl https://3000-INSTABOX_ID.instabox.tech/api/health
# should return the health JSON, e.g. {"ok":true,"engine":"docker","bots":1,...}
```

`INSTABOX_ID` is the machine ID **without** the `m_` prefix. If this
direct check fails, fix the InstaBox side first — no proxy can fix it.

## Path A — FREE: Cloudflare Tunnel, no IPv4 needed (recommended)

Use this if you want to spend nothing. No A record, no IPv4 purchase,
no certificate to manage — Cloudflare terminates TLS for your domain.

1. **Your domain must use Cloudflare nameservers.** In your
   registrar, set the domain's nameservers to the ones Cloudflare
   gives you for that domain (Cloudflare dashboard → Add site).
   This is the only DNS change in this path — **do not** add an A
   record pointing at the Vertex VPS.
2. **On the Vertex VPS, install nginx and the tunnel config:**
   ```bash
   sudo apt update && sudo apt install -y nginx
   sudo cp proxy/vertex/nginx-tunnel.conf /etc/nginx/sites-available/varnox
   sudo nano /etc/nginx/sites-available/varnox
   # Replace EVERY occurrence of 3000-INSTABOX_ID.instabox.tech
   # with your real published InstaBox URL host. There is no
   # YOUR_DOMAIN in this file — the domain lives in the tunnel.
   sudo ln -s /etc/nginx/sites-available/varnox /etc/nginx/sites-enabled/varnox
   sudo rm -f /etc/nginx/sites-enabled/default
   sudo nginx -t
   sudo systemctl reload nginx
   ```
   This nginx listens on plain HTTP port 80 only. That is correct
   here: Cloudflare ends the visitor's HTTPS, and the tunnel talks
   to nginx over plain HTTP on localhost.
3. **Install cloudflared on the Vertex VPS and create the tunnel:**
   ```bash
   # Debian/Ubuntu package (amd64 — check `uname -m` first; use the
   # arm64 package if the VPS is arm64):
   curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb -o /tmp/cloudflared.deb
   sudo dpkg -i /tmp/cloudflared.deb
   cloudflared tunnel login
   # ^ opens a Cloudflare login in your browser — pick the account
   # that owns your domain.
   cloudflared tunnel create varnox-proxy
   cloudflared tunnel route dns varnox-proxy YOUR_DOMAIN
   # ^ this creates the DNS record for YOUR_DOMAIN in Cloudflare,
   # pointing at the tunnel. Replace YOUR_DOMAIN with your real domain.
   ```
4. **Point the tunnel at nginx and run it as a service:**
   ```bash
   sudo mkdir -p /etc/cloudflared
   sudo tee /etc/cloudflared/config.yml > /dev/null <<'EOF'
   tunnel: varnox-proxy
   credentials-file: /root/.cloudflared/<TUNNEL-ID>.json
   ingress:
     - hostname: YOUR_DOMAIN
       service: http://localhost:80
     - service: http_status:404
   EOF
   # Replace <TUNNEL-ID> with the ID `cloudflared tunnel create`
   # printed, and YOUR_DOMAIN with your real domain. The credentials
   # file lives at /root/.cloudflared/<TUNNEL-ID>.json after login;
   # if cloudflared put it under your user's home instead, use that
   # path.
   sudo cloudflared service install
   sudo systemctl start cloudflared
   sudo systemctl enable cloudflared
   sudo systemctl status cloudflared
   ```
5. **Test:** `curl https://YOUR_DOMAIN/api/health` — it should
   return the same JSON as the direct InstaBox check in Step 1.
   Then open `https://YOUR_DOMAIN` in a browser and log in.

## Path B — PAID IPv4: A record + Caddy, automatic certificate

Use this only if you want the plain, classic setup — domain → A
record → VPS IP — and you are willing to pay the one-time IPv4 cost.

1. **Buy the IPv4 in the Vertex dashboard:** open **Buy BOLTs** in
   dash.vertexnodes.top, do a one-time top-up of **$5 (5,000
   BOLTs)**, then in the Resource Store buy a **dedicated public
   IPv4 for 2,500 BOLTs** and assign it to your VPS. Your VPS now
   has a public IPv4 — note it down.
2. **DNS:** in Cloudflare DNS (or your registrar's DNS), add one
   record:
   - Type: **A** — Name: your subdomain (e.g. `varnox` for
     `varnox.blacklord.tech`) — Value: **the Vertex IPv4** —
     Proxy status: DNS-only (grey cloud) for Caddy's certificate
     challenge to reach the VPS directly. Wait for propagation:
     `dig +short YOUR_DOMAIN` should print the Vertex IPv4.
3. **On the Vertex VPS, install Caddy and copy the template:**
   ```bash
   sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https
   curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
   curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
   sudo apt update && sudo apt install -y caddy
   sudo cp proxy/vertex/Caddyfile /etc/caddy/Caddyfile
   sudo nano /etc/caddy/Caddyfile
   # Replace YOUR_DOMAIN and 3000-INSTABOX_ID.instabox.tech.
   sudo systemctl reload caddy
   ```
   Caddy fetches a Let's Encrypt certificate for `YOUR_DOMAIN`
   automatically. Port 80 must be reachable on the Vertex IPv4 for
   the challenge.
4. **Test:** `curl https://YOUR_DOMAIN/api/health` — same JSON as
   the direct InstaBox check. Then open the domain in a browser.

## Which path to pick

| | Path A — Tunnel (free) | Path B — IPv4 + Caddy |
|---|---|---|
| Cost | $0 — no BOLTs, no IPv4 | One-time $5 top-up, 2,500 BOLTs for the IPv4 |
| DNS | None by hand — `route dns` creates it | A record → Vertex IPv4, by hand |
| Certificate | Cloudflare's, automatic | Let's Encrypt via Caddy, automatic |
| Moving parts | cloudflared service must stay running | Caddy only |
| If Vertex reclaims the VPS | Re-run the tunnel on the new VPS, same domain | New IPv4 → update the A record |

If you are unsure, take **Path A**. It costs nothing, and the only
thing that can break is the cloudflared service stopping — check it
with `sudo systemctl status cloudflared`.

## What this does NOT do

- **It does not keep the InstaBox machine awake.** The proxy only
  forwards requests; when the central InstaBox machine pauses after
  30 minutes idle, or its run window ends, the domain will fail
  until keep-it-alive wakes it. That is still keep-it-alive's job
  (see `docs/MULTI_WORKER.md`).
- **It does not hide the public InstaBox URL.** Pointing a domain at
  the proxy does not hide `https://3000-....instabox.tech`. Publish
  port 3000 as private and add its token to the proxy (both templates
  have the commented-out `Authorization` line) if the custom domain
  should be the only way in.
- **It does not run bots.** This VPS is proxy-only. Bots run on the
  InstaBox machines behind the central site, about 10 per 8 GB
  machine at 512 MB each.
- **Free-for-life is a promise, not a guarantee.** Vertex says the
  free baseline has no expiration timer, but free tiers can change
  and idle machines can be reclaimed. If Vertex ever goes away, the
  same two files work on any other always-on VPS — only the IP in
  the A record (Path B) or the tunnel host (Path A) changes.
