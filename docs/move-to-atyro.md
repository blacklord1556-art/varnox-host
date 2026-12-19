# Move Varnox Host backend: InstaBox → Atyro Cloud VPS

**Status: PLAN ONLY. Nothing in this document has been executed. No DNS changed, no server touched, no service stopped.**

- **Date:** 2026-12-19
- **Current backend:** InstaBox machine `lucky-rocket-6779`, systemd service `varnox-backend`, public URL `https://api.varnoxhost.cv` (via Vercel rewrite), Node v22.23.5, SQLite at `/data/home/varnox-host/data/varnox.db`
- **Target:** Atyro Cloud VPS `blacklordvps` — Ubuntu LXC, 2 vCPU / 8 GB RAM / 40 GB NVMe, ₹1/month, expires 2027-01-18, VMID 198
- **Code:** repo `blacklord1556-art/varnox-host`, local copy `~/workspace/varnox-host-real/`
- **Goal:** the backend never sleeps again. No more 30-minute idle pause, no 8-hour run cap, no ~2h15m cooldowns.

## How the pieces fit after the move

```
Browser / user
  → https://api.varnoxhost.cv            (DNS already points here at Vercel — NO DNS change)
  → Vercel project varnox-host          (rewrite /api/* — only the DESTINATION changes)
  → https://<TUNNEL_ID>.cfargotunnel.com (Cloudflare Tunnel public URL)
  → cloudflared on the VPS             (outbound-only connection, no public IP needed)
  → http://localhost:3000              (Varnox backend, systemd service varnox-backend)
  → workers 3, 4, 5 on InstaBox        (unchanged — backend reaches them over the internet)
```

What changes: **one line in `vercel.json`** (the rewrite destination) and **where the backend process runs**. The public URLs (`https://api.varnoxhost.cv`, `https://www.varnoxhost.cv`), the database, the logins, the coins, the workers and the M-Pesa/Daraja setup do **not** change. Google/GitHub OAuth redirect URIs stay `https://api.varnoxhost.cv/api/auth/.../callback`, and the Daraja callback stays `https://api.varnoxhost.cv/api/coins/mpesa/callback` — so no OAuth or Daraja console changes are needed.

## 1. Prerequisites — all must be true before Phase A

- [ ] **₹50 Atyro wallet invoice INV-2026-208600 paid by 2026-12-26.** Unpaid invoices past the grace period suspend the server automatically. (A billing email asking for a card payment link was sent 2026-12-19; reply awaited.)
- [ ] **Root password set on the VPS** via the panel: server page → Reinstall Operating System → New Root Password (min 8 characters) → Reinstall. The server is brand new with nothing on it, so the wipe is harmless. The user types the password himself in the panel; it never goes in chat or in this document.
- [ ] **Cloudflare account.** A named Cloudflare Tunnel is the way the backend is exposed without a public IP. **Known blocker to test first:** Cloudflare's Zero Trust signup asks for payment details (card or PayPal) even on the Free plan — nothing is charged, but the step cannot be skipped (Cloudflare's own setup docs and multiple Dec 2026 guides confirm this). The user has a Cloudflare account already (a proxy was deployed but is unused, zone pending), so first check whether that account can already create a tunnel. If Cloudflare demands a card he does not have, **stop here** — the tunnel path is blocked and the fallback is to ask Atyro support for a public IPv4 (see Open questions).
- [ ] **Vercel access** to project `varnox-host` (auto-deploy on push to `main` — verify a push triggers a deployment; if Vercel skips it, trigger a manual redeploy in the dashboard).
- [ ] **GitHub repo access** (`blacklord1556-art/varnox-host`) — the parent agent pushes via `~/workspace/push-varnox.sh`.
- [ ] **Old backend up and healthy** before starting: `curl https://api.varnoxhost.cv/api/health` returns `ok:true`. Never copy a database from a crashed or mid-write backend.
- [ ] **A backup of the live database exists** before anything is copied (the parent agent copies `varnox.db` to a safe place first).

## 2. Phase A — Prepare on the old backend (Muse does this, user does nothing)

1. On the old InstaBox machine, stop nothing yet. Copy these files into one bundle:
   - `data/varnox.db` (the whole database: users, coins, bots, workers, deployments, redeem codes, payment reports)
   - `.env` (all secrets, by value — never shown in chat or in this document)
   - `minibot-code/` (the whole directory — the MiniBot engine the backend spawns; it is **not** in the git repo, so cloning alone will not bring it. Its WhatsApp sessions live inside it.)
   - Do **not** copy `apps/` or `logs/` — the bots run on the workers, not on the backend machine.
2. Check the live database for local deployments (run on the old machine):
   - Any deployment with no worker (`worker_id` empty) and status `Running` runs on the old machine's local Docker. Docker does not work inside this LXC container, so those apps **cannot** move as-is — they must be redeployed to workers 3/4/5 before cutover, or accepted as lost. Record the count; if it is not zero, stop and decide (see Open questions).
3. Upload the bundle to the user's **Google Drive (private)** as a single file (preferred — his own account, no third-party host). Fallback: a one-time file link (file.io — auto-deletes after one download). The bundle contains live secrets (JWT secret, OAuth secrets, Daraja keys, worker secrets, InstaBox API keys, password hashes) — the link is used once, immediately, and the Drive file is deleted right after the VPS download succeeds. Never post the link anywhere.
4. Note the current live facts for verification later: number of bots (4), number of workers (3), workers online (3), and the admin account (`blacklorddev@gmail.com`).

## 3. Phase B — VPS base install (user pastes these in the panel SSH/TTY terminal)

You are `root` in this terminal, so no `sudo` is needed. Run one block at a time and check each one finishes before the next.

```bash
apt update
apt install -y git curl python3 make g++
```

Install Node 22 (the live backend runs Node v22.23.5; `package.json` needs Node >= 20):

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x -o nodesetup.sh
bash nodesetup.sh
apt install -y nodejs
node --version
```

`node --version` must print a `v22.x` version. If it prints anything else, stop and report it.

## 4. Phase C — Backend code, database and secrets on the VPS

```bash
git clone https://github.com/blacklord1556-art/varnox-host.git /opt/varnox-host
cd /opt/varnox-host
npm ci --omit=dev
mkdir -p data apps logs
```

`npm ci` builds the native modules (`bcrypt`, `better-sqlite3`) — that is why `python3`, `make` and `g++` were installed. It needs normal internet; the VPS is a normal Ubuntu box, so there is no TLS interception here.

Download the bundle from Google Drive (link from Phase A) and unpack it:

```bash
cd /opt/varnox-host
curl -L -o bundle.tar.gz "PASTE_THE_DRIVE_DOWNLOAD_LINK_HERE"
tar -xzf bundle.tar.gz
ls -l data/varnox.db .env minibot-code/index.js
rm bundle.tar.gz
```

All three paths must exist after unpacking. Then delete the bundle from Google Drive (do not leave live secrets sitting in Drive).

Check the `.env` names (values are never printed — this only lists the keys):

```bash
cut -d= -f1 .env | grep -v '^#' | grep -v '^$'
```

It must include: `PORT`, `JWT_SECRET`, `DATABASE_PATH`, `BACKEND_URL`, `FRONTEND_URL`, `ADMIN_EMAIL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_SHORTCODE`, `MPESA_PASSKEY`, `MPESA_CALLBACK_URL`. `BACKEND_URL` must be `https://api.varnoxhost.cv` and `FRONTEND_URL` `https://www.varnoxhost.cv` — they do **not** change in this move. `DATABASE_PATH` stays `./data/varnox.db`, `PORT` stays `3000`.

## 5. Phase D — Backend as a systemd service

Write the service file (one paste — no heredoc, plain `printf`):

```bash
printf '%s\n' '[Unit]' 'Description=Varnox Host backend' 'After=network-online.target' 'Wants=network-online.target' '[Service]' 'Type=simple' 'WorkingDirectory=/opt/varnox-host' 'ExecStart=/usr/bin/node src/server.js' 'Restart=always' 'RestartSec=5' 'MemoryMax=2G' 'Environment=PORT=3000' '[Install]' 'WantedBy=multi-user.target' > /etc/systemd/system/varnox-backend.service
```

Then start it and check it:

```bash
systemctl daemon-reload
systemctl enable varnox-backend
systemctl start varnox-backend
curl http://localhost:3000/api/health
```

Expected health output (numbers may vary slightly): `{"ok":true,"engine":"docker","bots":4,"deployCostCoins":30,"workers":3,"workersOnline":3}`. `workersOnline` may be less than 3 if a worker machine is asleep — that is normal; the keepalive wakes them.

**About `NODE_EXTRA_CA_CERTS`:** the old InstaBox service needs `Environment=NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/instabox-proxy.crt` because InstaBox intercepts TLS. **That does NOT apply on this VPS** — it is a normal Ubuntu box, not InstaBox. Do not copy that line into the new unit. (The bots' own `npm install` still uses `--strict-ssl=false` and `NODE_TLS_REJECT_UNAUTHORIZED=0` — but those installs run on the InstaBox **workers**, not on this backend, so nothing changes there.)

**About Docker:** do **not** install Docker on this VPS. Deploys go to the InstaBox workers; once workers are configured, the backend never falls back to local Docker (it returns 503 instead). Docker also does not normally work inside an LXC container. The backend itself needs no Docker to run.

If the health check fails, look at the logs (do not guess):

```bash
systemctl status varnox-backend --no-pager
journalctl -u varnox-backend -n 50 --no-pager
```

Common causes: a missing `.env` key (the service exits immediately), or `minibot-code/` missing (the backend still starts, but MiniBot pairing is disabled — check the log line `[minibot] minibot-code/ is missing`).

## 6. Phase E — Cloudflare Tunnel (expose the backend with no public IP)

Do this on the VPS terminal. `cloudflared` makes an **outbound-only** connection to Cloudflare — no inbound ports, no public IP needed.

Install `cloudflared`:

```bash
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared jammy main" > /etc/apt/sources.list.d/cloudflared.list
apt update
apt install -y cloudflared
cloudflared --version
```

Log in (this prints a URL — open it **on the phone's browser**, log into Cloudflare, and authorize; the certificate is saved on the VPS):

```bash
cloudflared tunnel login
```

Create the tunnel (name it `varnox-backend`):

```bash
cloudflared tunnel create varnox-backend
cloudflared tunnel list
```

Build the tunnel config from the tunnel that was just created (one paste — it finds the tunnel ID by itself, so nothing long has to be typed):

```bash
cd /root/.cloudflared
TID=$(ls *.json | head -1 | cut -d. -f1)
printf '%s\n' "tunnel: $TID" "credentials-file: /root/.cloudflared/$TID.json" "ingress:" "  - hostname: $TID.cfargotunnel.com" "    service: http://localhost:3000" "  - service: http_status:404" > config.yml
cat config.yml
```

The `config.yml` must show the tunnel ID, the credentials file path, and the `*.cfargotunnel.com` hostname pointing at `http://localhost:3000`. That `cfargotunnel.com` hostname is the tunnel's stable public address — the domain `api.varnoxhost.cv` is **not** moved to Cloudflare DNS, so no Cloudflare DNS change is needed.

Run the tunnel as a service:

```bash
printf '%s\n' '[Unit]' 'Description=Cloudflare Tunnel - Varnox backend' 'After=network-online.target' 'Wants=network-online.target' '[Service]' 'Type=simple' 'ExecStart=/usr/local/bin/cloudflared tunnel --config /root/.cloudflared/config.yml run' 'Restart=always' 'RestartSec=5' 'User=root' '[Install]' 'WantedBy=multi-user.target' > /etc/systemd/system/cloudflared.service
systemctl daemon-reload
systemctl enable cloudflared
systemctl start cloudflared
```

Verify the tunnel reaches the backend (replace `<TUNNEL_ID>` with the ID from `config.yml`):

```bash
curl https://<TUNNEL_ID>.cfargotunnel.com/api/health
```

This must return the same health JSON as `localhost:3000`. If it does not, check `systemctl status cloudflared --no-pager` and `journalctl -u cloudflared -n 50 --no-pager` before changing anything else.

**Secrets note:** the tunnel credentials file (`/root/.cloudflared/<TUNNEL_ID>.json`) is the tunnel's private key. Never copy it into chat, the repo, or this document. It lives only on the VPS.

## 7. Phase F — Point the domain via Vercel (the only domain change)

Nothing changes in DNS. `api.varnoxhost.cv` already points at Vercel (`CNAME cname.vercel-dns.com`). The frontend at `www.varnoxhost.cv` needs no change — it calls `https://api.varnoxhost.cv`, which stays the same.

The **only** change is one line in `vercel.json` in the repo (Muse does this and pushes it; Vercel auto-deploys on push):

Current (live now):

```json
{"$schema":"https://openapi.vercel.sh/vercel.json","rewrites":[{"destination":"https://3000-agrhxbjsoerweubom5ul5tk73m.instabox.tech/api/:path*","source":"/api/:path*"}]}
```

New (after the tunnel works):

```json
{"$schema":"https://openapi.vercel.sh/vercel.json","rewrites":[{"destination":"https://<TUNNEL_ID>.cfargotunnel.com/api/:path*","source":"/api/:path*"}]}
```

Replace `<TUNNEL_ID>` with the real tunnel ID from Phase E. Push it, wait for the Vercel deployment to finish (check the Vercel dashboard — if it skips the auto-deploy, trigger a manual redeploy), then verify from outside the VPS:

```bash
curl https://api.varnoxhost.cv/api/health
```

This must return the health JSON **from the new backend**. Confirm it is the new one by checking the backend logs on the VPS (`journalctl -u varnox-backend -n 20 --no-pager`) — a request must appear there when the curl runs.

## 8. Phase G — Cutover (one maintenance window, ~30 minutes, early morning EAT)

Do this in order. Do **not** run both backends live at once — two databases will diverge.

1. Announce maintenance (the site will be down for a few minutes).
2. On the **old** InstaBox machine, stop the backend service so no more writes happen:
   - (Muse does this via the InstaBox shell.)
3. Take a **fresh** copy of `data/varnox.db` from the old machine and put it on the VPS (same bundle method as Phase A — the Phase A copy is now stale). Restart nothing on the old machine.
4. On the VPS, stop the backend, replace `data/varnox.db` with the fresh copy, start it again, and check health:
   ```bash
   systemctl stop varnox-backend
   cp data/varnox.db data/varnox.db.before-cutover
   curl -L -o bundle2.tar.gz "PASTE_THE_FRESH_DOWNLOAD_LINK_HERE"
   tar -xzf bundle2.tar.gz
   rm bundle2.tar.gz
   systemctl start varnox-backend
   curl http://localhost:3000/api/health
   ```
5. Switch the Vercel rewrite (Phase F) and verify `https://api.varnoxhost.cv/api/health` from outside.
6. Full verification checklist (all must pass):
   - [ ] `https://api.varnoxhost.cv/api/health` returns `ok:true` with the right bot/worker counts.
   - [ ] Log in as admin (`blacklorddev@gmail.com`) on `https://www.varnoxhost.cv`.
   - [ ] Admin → Workers shows workers 3, 4, 5 with status online (wake any asleep one with the keepalive first).
   - [ ] An existing app's Logs page loads and shows its history.
   - [ ] Start, then Stop, an existing app from its Logs page (proves the new backend reaches the workers).
   - [ ] MiniBot page loads and lists the paired numbers (only if `minibot-code/` was copied).
   - [ ] Optional live money test: a KSh 5 top-up via M-Pesa and confirm 3 coins credit automatically. (Smallest amount; proves the Daraja callback reaches the new backend.)
   - [ ] Google and GitHub login buttons still show as set up on the login page (config returns `google:true, github:true`).
7. Leave the old backend **stopped but intact** for at least 7 days (soak period). Do not delete the old machine or its data during the soak.

## 9. Rollback (if anything in Phase G fails)

1. In the repo, change `vercel.json` back so the rewrite destination is `https://3000-agrhxbjsoerweubom5ul5tk73m.instabox.tech/api/:path*`, push, and wait for the Vercel deployment.
2. On the old InstaBox machine, restart the backend service (Muse does this). The old machine may need waking first if it is paused or in cooldown — the keepalive handles that.
3. Verify `https://api.varnoxhost.cv/api/health` and log in as admin.

**What rollback loses:** anything created on the new backend after the fresh DB copy (new users, top-ups, deploys, coin changes). The old backend's database is the pre-cutover snapshot. That is why the soak is short and the cutover is done in one window — and why the old backend is not deleted for 7 days.

## 10. What stays on InstaBox

- **Workers 3, 4 and 5 keep running the bots.** They are separate InstaBox machines/accounts and are untouched by this move. The new backend reaches them at their existing `instabox.tech` URLs (stored in the database, which moves with it). Deploys, start/stop/restart and logs keep working exactly as now.
- **Workers still sleep.** InstaBox still pauses them after 30 idle minutes with run caps and cooldowns. The keep-it-alive watchers must keep waking them. After cutover, update the keepalive configuration so it watches **only the worker machines** — the old backend machine no longer needs waking. (GitHub Actions workflow `keepalive.yml` and the boxd copy.)
- **MiniBot moves with the backend** (it is spawned by `server.js` from `minibot-code/`). Its two paired numbers' sessions move inside `minibot-code/`. After cutover, send `.ping` to the MiniBot to confirm it still answers. If `minibot-code/` was not copied, the backend still runs — MiniBot pairing is simply disabled until it is installed.
- **The old backend machine** stays stopped but intact for the 7-day soak, then the user decides: keep it as a spare, or delete it. Do not delete it before the soak ends.
- **Turso migration (in progress, token still pending) is separate.** This plan moves the SQLite database as-is. Do not combine the two moves — Turso comes later, on its own, after this cutover is stable.

## 11. What changes for users

Nothing visible: same domains, same logins, same accounts, same coins, same bots, same prices. The only difference is the backend never sleeps — logins, deploys and top-ups work at any hour instead of failing during InstaBox cooldowns. The first time a user deploys after the move, the deploy may take a few seconds longer if a worker machine is asleep and has to be woken.

## 12. Open questions (user must answer before cutover)

1. **Cloudflare card check:** can the existing Cloudflare account create a tunnel, or does it ask for a card/PayPal on file? If it demands a card he does not have, the tunnel path is blocked — fallback is asking Atyro support for a public IPv4 (price and availability unknown).
2. **Is the ₹50 Atyro invoice (INV-2026-208600) paid?** Due 2026-12-26. Unpaid means the server can be suspended mid-move.
3. **Are there any local deployments** (apps with no worker, running on the old machine's Docker)? The parent agent checks the database before cutover. If any exist, they must be redeployed to workers first.
4. **Should MiniBot move with the backend?** It moves automatically if `minibot-code/` is copied. Confirm.
5. **Database transfer method:** Google Drive private upload (recommended) or a one-time file.io link? Both are one-time and deleted after download.
6. **Maintenance window:** which morning (EAT) for the ~30-minute cutover?
7. **Old machine after the soak:** keep as a spare, or delete?
8. **Public IPv4 from Atyro:** if Cloudflare Tunnel is blocked, should we ask Atyro support for a public IPv4, and what is the price?

## Appendix A — Files created on the VPS

- `/opt/varnox-host/` — backend code (git clone), `.env`, `data/varnox.db`, `minibot-code/`
- `/etc/systemd/system/varnox-backend.service` — backend service (see Phase D)
- `/root/.cloudflared/config.yml` — tunnel config (see Phase E)
- `/root/.cloudflared/<TUNNEL_ID>.json` — tunnel credentials (created by `cloudflared`, never copied anywhere)
- `/etc/systemd/system/cloudflared.service` — tunnel service (see Phase E)

## Appendix B — `.env` keys (names only, no values)

`PORT`, `JWT_SECRET`, `DATABASE_PATH`, `DEPLOY_ENGINE`, `BOT_MEMORY_MB`, `BOT_DISK_MB`, `BOT_DOCKER_IMAGE`, `APPS_DIR`, `LOGS_DIR`, `ADMIN_EMAIL`, `REDEEM_SEED_CODES`, `BACKEND_URL`, `FRONTEND_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_SHORTCODE`, `MPESA_PASSKEY`, `MPESA_CALLBACK_URL`. (`PTERODACTYL_*` are not set. `WORKER_SECRET` is only for worker agents, not the backend. InstaBox API keys live in the database, not in `.env`.)

## Appendix C — Useful checks

```bash
systemctl status varnox-backend --no-pager
journalctl -u varnox-backend -n 50 --no-pager
systemctl status cloudflared --no-pager
journalctl -u cloudflared -n 50 --no-pager
curl http://localhost:3000/api/health
curl http://localhost:3000/api/auth/oauth/config
curl https://api.varnoxhost.cv/api/health
```
