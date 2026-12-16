# Varnox Host — real WhatsApp bot hosting

Varnox Host is a clone of EliteProTech-Host, rebranded to Varnox — but **real**, not a preview.
Users register with Gmail, get 3 coins, claim +2 every day, pick a bot, enter an
app name + session ID, and if they have 30 coins the bot actually deploys on your VPS and
they can watch its live logs.

Only one bot ships in the catalog: **Elite Pro V1** — the only one with a real
GitHub repo. Placeholder bots were removed. The owner adds more bots himself
from the **Admin section** (see below), each with its real repo URL. A bot
without a real repo cannot be listed or deployed.

## How it works

```
User (browser)
  → Varnox frontend (public/, plain HTML/CSS/JS, no build step)
  → Express backend (src/server.js, port 3000)
      → SQLite (data/varnox.db): users, coins, deployments, redeem codes, orders
      → Deploy engine: Docker (default) or Pterodactyl (optional)
          Docker: git clone bot repo → write .env (SESSION_ID…) → docker run
                  node:20, 512 MB RAM, --restart unless-stopped, logs to logs/<app>.log
          Pterodactyl: Application API creates a server on your node/egg
```

**Deploy flow:** `POST /api/deploy` validates the bot, app name (lowercase, no spaces)
and session ID, checks coins ≥ that bot's price, deducts that bot's price, creates the
deployment (expires after that bot's duration), then starts the bot. The price and
duration paid are stored on the deployment (`price_paid_coins`, `duration_days`), so
a later price change never affects an app that is already deployed. If Docker is
missing or the repo is not configured, the deploy **fails cleanly (502) and the coins
are refunded** — it never pretends it deployed.

**One website, many machines:** the site above is the *central* backend. Bots
can run on it directly (the built-in worker named `local`) **or** on worker
machines the admin adds in **Admin → Workers** — e.g. 10 InstaBox boxes.
For each deploy the backend picks the enabled worker with the most free RAM
— the machine's REAL free RAM, not a guess: each worker's agent reports its
total and used RAM in `GET /health`, the central site's 60-second poller
stores it, and `pickWorker` (src/workers.js) uses total − reported-used.
Adding a worker (Admin → Workers) auto-pings it, so the Total RAM you type
is only a fallback until the first Ping fills in the real number. If no
worker is online with enough free RAM, the deploy fails with 503 and all
coins are refunded. (Bug fixed 2026-12-16: `last_seen_at` from SQLite is UTC
with no timezone marker, and Node parsed it as local time — on a server in
Africa/Nairobi that made every worker look 3 hours stale, so the real-RAM
check was skipped. It is now parsed as UTC.)
(see `src/workers.js`); start/stop/restart/logs are then proxied to that
worker, and each app shows which worker runs it. If workers are configured
and none is online with enough free RAM, the deploy is refused with
**503 WORKER_UNAVAILABLE and no coins taken**. A background job every 60
seconds pings every enabled worker's `/health` and marks that worker's apps
**Paused** (never deleted) while it is down. Waking a paused InstaBox
machine is **keep-it-alive's job, not Varnox's** — see
`docs/MULTI_WORKER.md` for the full setup (central site → worker agent →
keep-it-alive), including the honest limits of free InstaBox (30-minute
idle pause, 8-hour max run).

**Logs:** `GET /api/apps/:id/logs` returns recent lines; `GET /api/apps/:id/logs/stream`
is an SSE stream that refreshes every 3 seconds. A background job every 60 seconds stops
apps whose 30 days are up and marks them Expired.

## Project layout

```
varnox-host-real/
  src/server.js      Express app: auth, coins, deploy, apps, logs, add-bot, minibot, contact
  src/admin.js       Admin API: overview, users & coins, redeem codes, bots CRUD, deployments, workers
  src/db.js          SQLite schema + redeem-code seeding + bots table (catalog, single source of truth) + workers table
  src/auth.js        JWT auth, Gmail-only check, requireAdmin
  src/engine.js      Docker + Pterodactyl deploy engine (local / central VPS)
  src/workers.js     Worker picker + proxy: pick worker, deploy/control/logs via worker, 60s health poller
  worker/agent.js    Worker agent (zero deps): runs on EACH worker machine, Docker deploys + logs
  docs/MULTI_WORKER.md  One website, many machines — full setup + keep-it-alive split + limits
  src/mpesa.js       M-Pesa Daraja STK Push — documented placeholder, not live
  scripts/make-admin.js  Make a user an admin: npm run make-admin -- <gmail>
  public/            Real frontend: index.html, styles.css, app.js (incl. Admin page)
  Dockerfile         Backend image (includes docker CLI + git)
  docker-compose.yml Backend + volumes (data, apps, logs, docker.sock)
  docker-compose.proxy.yml        Optional nginx in front of the local backend (Variant A)
  docker-compose.instabox-proxy.yml  Optional nginx on the proxy host only (Variant B)
  proxy/           Reverse-proxy templates + full guide (proxy/README.md)
    proxy/nginx.conf            Variant A: direct VPS, nginx → 127.0.0.1:3000
    proxy/nginx.docker.conf     Variant A in Compose: nginx → varnox-host:3000
    proxy/instabox/nginx.conf   Variant B: proxy host → https://3000-<id>.instabox.tech
    proxy/instabox/Caddyfile    Variant B: Caddy, certificate automatic
    proxy/cloudflare-worker/    Variant D (recommended, no card/VPS):
      worker.js, wrangler.toml, README.md — Cloudflare Worker proxy
      varnox.blacklord.tech → https://3000-<id>.instabox.tech
  .env.example       Every setting, documented
```

**There is no `bots.json` any more.** The bot catalog lives in the `bots`
SQLite table (seeded with Elite Pro V1 only). Do not re-add a JSON catalog —
there must be one source of truth.

## API (all under /api)

| Method | Endpoint | What it does |
|---|---|---|
| POST | /auth/register | Gmail-only, password ≥ 6, optional username (3–30 chars, unique) + provider `email`/`google`/`github`, new user gets 3 coins |
| POST | /auth/login | Gmail + password → JWT (7 days) |
| GET | /auth/oauth/config | Which OAuth providers are configured (google/github booleans) |
| GET | /auth/google, /auth/github | Start real OAuth (302 to Google/GitHub); optional ?username= |
| GET | /auth/google/callback, /auth/github/callback | OAuth return — logs in (?oauth_token=) or asks for a username (?oauth_pending=) |
| POST | /auth/oauth/complete | Finish OAuth sign-in with {pendingToken, username} → JWT |
| GET | /me, /bots, /overview | Profile, bot catalog (Elite Pro V1 only until the admin adds more), stats |
| POST | /coins/claim | Daily +2, once per 24 h |
| POST | /coins/redeem | Redeem code (seeded: `VARNOX30` = 30 coins) |
| GET | /coins/packs | 30/KSh 100, 100/KSh 300 ★, 200/KSh 550, 500/KSh 1200 |
| POST | /coins/purchase | M-Pesa order (placeholder until Daraja is wired — see below) |
| POST | /coins/mpesa/callback | Daraja STK callback — credits coins only on ResultCode 0 |
| GET | /admin/overview | Admin: user/bot/deployment counts, coins in circulation |
| GET | /admin/users, /admin/users/:id | Admin: list/search users, one user + coin history |
| POST | /admin/users/:id/coins | Admin: give (+) or take (-) coins `{amount, reason}` — logged |
| GET | /admin/coins/redeem-codes | Admin: list codes (uses/max, note, who redeemed) |
| POST | /admin/coins/redeem-codes | Admin: create a code (blank code = auto-generated `VARNOX-XXXX`) |
| POST | /admin/coins/redeem-codes/for-user | Admin: create a code for one user, to copy/share with them |
| PATCH | /admin/coins/redeem-codes/:code | Admin: disable / re-enable a code |
| DELETE | /admin/coins/redeem-codes/:code | Admin: delete a code |
| GET | /admin/coins/redemptions | Admin: who redeemed which code and when |
| GET | /admin/bots | Admin: list bots |
| POST | /admin/bots | Admin: add a bot (repo URL must be a real `https://github.com/owner/repo`) |
| PUT | /admin/bots/:id | Admin: edit a bot |
| DELETE | /admin/bots/:id | Admin: delete a bot — blocked (409) while it has active deployments |
| GET | /admin/deployments | Admin: all deployments, with user email |
| GET | /admin/workers | Admin: list workers (status, RAM, active apps, masked secret) |
| POST | /admin/workers | Admin: add a worker (name, type, base URL, secret, machine ID, RAM) |
| PUT | /admin/workers/:id | Admin: edit a worker (blank secret = keep the current one) |
| DELETE | /admin/workers/:id | Admin: delete a worker — blocked (409) while it has active deployments |
| POST | /admin/workers/:id/ping | Admin: ping a worker's /health now and update its status |
| POST | /admin/deployments/:id/stop | Admin: stop any deployment |
| DELETE | /admin/deployments/:id | Admin: delete any deployment |
| POST | /deploy | botId, appName, sessionId, prefix, ownerNumber, toggles |
| GET | /apps, /apps/:id | List / one deployment |
| POST | /apps/:id/start, /stop, /restart, /renew | Renew costs 30 coins, +30 days |
| DELETE | /apps/:id | Stop, remove container/server, delete record |
| GET | /apps/:id/logs, /apps/:id/logs/stream | Recent lines / live SSE stream |
| POST | /add-bot | Bot submission, saved as `pending` approval |
| POST | /minibot | Bot name → 8-digit pair code (valid 10 min) |
| POST | /contact | Name/email/message, saved in DB (no email is sent) |

Auth: `Authorization: Bearer <JWT>` on every endpoint except register, login,
bots, packs, contact and the M-Pesa callback.

## Login — Blacklord signing theme

The login page (`public/index.html` `#view-login`, styled in
`public/styles.css`, wired in `public/app.js`) uses the Blacklord signing
theme from `blacklorddev15/theme`: dark navy background, emerald green
buttons, pill username/email and password fields with icons, a "Welcome
Back!" heading, **Sign in with Google** (white button) and **Sign in with
GitHub** (dark button), an "or use email" divider, a show/hide password
toggle, a Forgot password view, a Log In button, and a "Don't have an
account? Create account" link.

## Landing page

The landing page (`public/index.html` `#view-landing`) follows the
EliteProTech-Host layout, rebranded to Varnox: hero ("Host your Premium
WhatsApp bot Here", Trusted by 10,000+ developers, stats strip),
"Why choose Varnox Host?" (6 cards), Pricing (Most Popular Starter —
30 coins / 30 days, Coin Packs, Free Daily Coins), FAQ (5 questions),
"How to use these bots?" (3 numbered steps), and "Contribute to the
community". Pricing is in coins, not ₦/month, because the real backend
charges coins.

- **Log in:** Gmail + password calls `POST /api/auth/login`. If no account
  exists for that Gmail, the same form registers one (`POST
  /api/auth/register`) — the old behaviour, unchanged.
- **Create account:** username (3–30 chars, letters/numbers/`_`/`-`),
  Gmail address, password (min 6). The username is stored on the user
  (`users.username`, unique, nullable) and the dashboard greets the user
  by username when one is set.
- **Google / GitHub sign-in — real OAuth** (`src/oauth.js`, no extra
  dependencies): the buttons go to `GET /api/auth/google` or
  `/api/auth/github`, which redirect to Google/GitHub with a signed
  state token (10 min). The provider redirects back to
  `/api/auth/<provider>/callback`, the backend exchanges the code,
  reads the verified email, and logs the user in with a normal JWT.
  Returning users log straight in. New users pick a username first —
  either before OAuth (Create-account view → Choose a Username →
  provider) or after it (callback → `?oauth_pending=` → Choose a
  Username → `POST /api/auth/oauth/complete`). OAuth accounts have
  no usable password (a random bcrypt hash is stored), so they can
  only sign in via OAuth. The Gmail-only rule still applies: the
  OAuth email must end `@gmail.com`. If a provider is not configured,
  its button says so instead of failing silently — see
  `GET /api/auth/oauth/config`.
- **Forgot password:** the view says plainly that password reset is not
  available yet — no reset email is sent and no reset endpoint exists.

### Setting up Google / GitHub OAuth

1. **Google:** [Google Cloud Credentials](https://console.cloud.google.com/apis/credentials)
   — create an OAuth client (Web application). Authorized redirect URI
   must be exactly `<BACKEND_URL>/api/auth/google/callback`.
2. **GitHub:** GitHub Settings → Developer settings → OAuth Apps → New.
   Authorization callback URL must be exactly
   `<BACKEND_URL>/api/auth/github/callback`.
3. In `.env` on the backend host only (never in the repo):
   `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`,
   `GITHUB_CLIENT_SECRET`, plus `BACKEND_URL` (e.g.
   `https://api.varnox.blacklord.tech`) and, if the frontend is hosted
   separately (e.g. Vercel), `FRONTEND_URL` (e.g.
   `https://varnox.blacklord.tech`) and `window.VARNOX_API_BASE` in
   `public/index.html` set to the backend URL. The redirect URI you
   register must match `BACKEND_URL` exactly, or Google/GitHub will
   refuse the sign-in with a redirect_uri_mismatch error.

Gmail-only and min-6-password rules are unchanged.

Admin endpoints return **403** for any logged-in user who is not an admin.

## Admin — how the owner becomes admin, adds bots, and gives coins

There is **no separate admin login and no demo/fast login** — the admin logs in
with the same Gmail + password form. The first registered user is **not**
automatically an admin. The admin email is set to **blacklorddev@gmail.com** in
`.env.example` (copy it to `.env` on the VPS). The admin password is the password
you choose when you register that Gmail on the site — there is no default
password in the code. Make yourself admin in one of two ways:

```bash
# Option 1 — on the VPS, after you have registered your account on the site:
npm run make-admin -- blacklorddev@gmail.com

# Option 2 — set ADMIN_EMAIL in .env (that Gmail becomes admin on login/register):
ADMIN_EMAIL=blacklorddev@gmail.com
```
No password is set or changed by either method — they only flip the account's
role. The JWT carries the role, and every admin route re-checks it in the
database. Log out and log back in after becoming admin, so you get a fresh
token with the admin role. The **Admin** link in the dashboard drawer appears
only when the logged-in user is an admin.

### Add a bot (Admin → Bots tab)
Fill in name, version, description, **GitHub repo URL**, session prefix
(e.g. `ELITEPRO~`), and tick "Needs Owner Number" / "Has Auto Read / Auto View
Status toggles" if that bot needs them. The repo URL is validated: it must be
`https://github.com/owner/repo` — anything else (including a `TODO:` placeholder)
is rejected with 400. The bot is stored in the `bots` table and immediately
appears in the public Deploy catalog. Editing and deleting work from the same
tab; deleting is blocked with 409 while the bot has active deployments.

### Give coins (Admin → Users & Coins tab)
Search a user by email, then enter an amount and a reason and click
**Give / Take Coins** — positive amounts give coins, negative amounts take
them (a user's balance can never go below 0). Every grant is written to the
`coin_transactions` table with the admin who did it, the amount and the reason,
and the recent transactions are listed on the same page, so a grant can never
be hidden.

### Give a redeem code (Admin → Users & Coins, or Redeem Codes tab)
As well as giving coins directly, the admin can give a user a redeem code to
redeem themselves. Two ways:
- **Users & Coins tab → "Give a redeem code"** next to a user: enter the coin
  amount and a code is auto-generated for that user (note = their email).
  Copy it and share it with them.
- **Redeem Codes tab → "Create a redeem code"**: enter a code (or leave it
  blank to auto-generate one like `VARNOX-XXXX`), the coin amount, max uses
  (default 1, or tick **Unlimited uses**), and an optional note saying who it
  is for. Copy the code to share it.
The user redeems it in the normal dashboard **Redeem** field on the coin card
(`POST /api/coins/redeem`): the code must exist and be active, must not be
fully used, and that user must not have redeemed it before — otherwise it is
rejected and no coins are credited. The admin list shows each code's coins,
uses used / max uses, and **who redeemed it and when**, and each code can be
copied, disabled (re-enabled later) or deleted.

## Admin — bot prices and how bots run

### How a bot runs
By default a bot runs in **Docker**: the backend clones the bot's GitHub repo
into `apps/<app-name>/`, writes a `.env` with `SESSION_ID`, `APP_NAME`,
`PREFIX`, `OWNER_NUMBER`, `AUTO_READ_STATUS` / `AUTO_VIEW_STATUS` and any
extra env vars the admin set for that bot, runs `npm install`, then runs the
bot's **start command** (default `node .`) in a `node:20` container with that
bot's memory limit (default **512 MB**), `--restart unless-stopped`, and the
container's stdout/stderr captured to `logs/<app-name>.log` for the live-logs
view. A background job every 60 seconds stops apps whose duration has run out
and marks them Expired.

**Pterodactyl (optional, per bot):** if a bot's engine is set to `pterodactyl`
and `PTERODACTYL_URL` + `PTERODACTYL_API_KEY` (+ node/egg/allocation) are set
in `.env`, deploying that bot creates one Pterodactyl server on the configured
node/egg instead of a Docker container. Its startup is the bot's start command,
its memory limit is the bot's memory, and the session ID / env vars are passed
as server environment variables (repo URL as `GIT_REPO` — the egg's install
script must clone it). If Pterodactyl is not configured for a bot set to that
engine, the deploy fails cleanly with a refund, exactly like a missing Docker.

### How the admin changes price and run settings
In **Admin → Bots**, add or edit a bot and set, under "Price & how it runs":
- **Price (coins)** — what a deploy costs, 0 or more (`0` = free). Default 30.
- **Duration (days)** — how long one deploy lasts, 1 or more. Default 30.
- **Start command** — the command run after `npm install`, e.g. `node .` or
  `npm start`. Default `node .`.
- **Memory (MB)** — the container / server memory limit, 128–2048. Default 512.
- **Engine** — `Docker` or `Pterodactyl`, per bot.
- **Extra env vars** — one `KEY=value` per line, or JSON like
  `{"PREFIX":"."}`. These are written into the bot's `.env` (Docker) or passed
  as environment variables (Pterodactyl); the core values (`SESSION_ID`,
  `APP_NAME`, etc.) always win if a key collides.

Changing a price, duration, start command, memory or engine applies to **new
deploys only** — apps already deployed keep the price paid and duration they
were created with, and renewing one costs the price it was created at. The
Deploy catalog shows each bot's price ("30 coins / 30 days"), the Configure
screen shows that bot's cost, and My Apps / Admin → Deployments show the price
paid and expiry per app.

## Admin — workers (one website, many machines)

In **Admin → Workers**, add each worker machine that will run bots:

- **Name** — e.g. `instabox-1`; shown on every app it runs.
- **Type** — `InstaBox`, `Docker VPS` or `Pterodactyl`.
- **Base URL** — the worker's public URL, e.g. `https://4000-xxxx.instabox.tech`.
  Publish the worker agent's port on that machine first (InstaBox: publish
  port 4000).
- **Worker secret (x-worker-secret)** — the exact `WORKER_SECRET` set on that worker machine.
  It is stored in the database and **never shown in full** — the dashboard
  only ever shows a mask like `abcd…wxyz`. Each worker needs its own secret.
- **InstaBox API key (optional)** — your InstaBox account API key, starting
  `ibk_…`. Find it in the InstaBox dashboard → API keys (one key per
  InstaBox account). Add it in Admin → Workers for that machine, next to
  its InstaBox machine ID (`m_…`). It is stored in the central database and
  **never shown in full** — only a mask like `ibk_…kxuq` and "key set" /
  "no key" in the list. It is **only used to read that machine's real
  InstaBox status** (running / paused / stopped, run window, cooldown) via
  the **Check InstaBox** button. It is a different credential from the
  worker secret above — do not paste one in the other's field.
  Waking / resuming / starting a paused machine is **keep-it-alive's job**,
  not Varnox's — Varnox only reads the status.
- **InstaBox machine ID** (optional) — e.g. `m_…`.
- **Total RAM (MB)** — e.g. `8192` for a free InstaBox box.

**Ping** checks that worker's `/health` now; **Check InstaBox** asks the
InstaBox API for that machine's real state (needs both the machine ID and
the API key — if either is missing it says so clearly, instead of guessing).
The list shows status
(online / offline / unknown), RAM used / total, active apps and last seen.
Disabling a worker stops new deploys going there; deleting one is blocked
(409) while it has active deployments.

How a deploy is placed: the backend picks the enabled worker with the most
free RAM that can fit that bot's memory. With **no workers added**, deploys
run on the central VPS itself (worker name `local`). Once workers are
configured and none can take a deploy, it is refused with **503
WORKER_UNAVAILABLE and no coins taken**. Start / stop / restart / logs for
an app always go to the worker that owns it, and My Apps shows that worker's
name. Every 60 seconds the backend pings all enabled workers; if one is
down, its Running apps become **Paused** (not deleted) until it comes back,
when they become Stopped and can be started again.

keep-it-alive is a separate tool (github.com/blacklord1556-art/keep-it-alive):
it runs on the central machine, watches the InstaBox machines via the
InstaBox API, and wakes / resumes / starts them and pings their `/health`.
Varnox only calls the InstaBox API in one read-only place — Admin →
Workers → **Check InstaBox**, which reads a machine's real state using
the API key you entered for that worker. It never wakes, resumes or starts
a machine; that is keep-it-alive's job. Full steps, including the
free-InstaBox limits, are in `docs/MULTI_WORKER.md`.

## VPS install — Ubuntu 24.04

### 1. Install Docker + Node 20
```bash
sudo apt update && sudo apt install -y ca-certificates curl git
# Docker (official)
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" | sudo tee /etc/apt/sources.list.d/docker.list
sudo apt update && sudo apt install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo usermod -aG docker $USER   # log out and back in afterwards
# Node 20
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
node -v   # v20.x   docker --version
```

### 2. Copy the project and configure it
```bash
# Unzip varnox-host-real.zip on the VPS, or copy the folder, then:
cd varnox-host-real
cp .env.example .env
nano .env
# MUST change: JWT_SECRET (openssl rand -hex 32)
# Optional: PORT, DEPLOY_ENGINE, BOT_MEMORY_MB
# Pterodactyl (only if you want that engine instead of Docker): PTERODACTYL_URL,
# PTERODACTYL_API_KEY, PTERODACTYL_NODE_ID, PTERODACTYL_EGG_ID, PTERODACTYL_ALLOCATION_ID
# M-Pesa: leave MPESA_* blank until Daraja is set up (purchases stay pending).
```

### 3. Run it
```bash
# Option A — Docker Compose (recommended)
docker compose up -d --build
docker compose logs -f varnox-host
# Option B — directly on the VPS
npm install
npm start
# Check it: curl http://localhost:3000/api/health
```

### 4. Custom domain with a proxy
Full steps are in `proxy/README.md`. Summary:

- **Variant D — Cloudflare Worker proxy (recommended: no card,
  no VPS, no Tunnel).** The Worker in
  `proxy/cloudflare-worker/` runs on Cloudflare and forwards
  `varnox.blacklord.tech` to the central InstaBox URL
  `https://3000-agrhxbjsoerweubom5ul5tk73m.instabox.tech`,
  sending that InstaBox hostname as the Host header (see
  `proxy/cloudflare-worker/README.md`). Deploy it from the
  Cloudflare dashboard (Workers & Pages → Create → Worker, paste
  `worker.js`, add route `varnox.blacklord.tech/*`) or with
  `wrangler deploy`. No A record, no proxy host, no payment
  method — Cloudflare Tunnel / Zero Trust is **not** used, because
  Tunnel activation asks for a payment method on file even for
  the Free plan. Free-tier limit: 100,000 requests/day.
- **Variant A — central site on a direct VPS:** DNS A record for your
  domain → that VPS's IP, then nginx on the same VPS with
  `proxy/nginx.conf` (proxy to `127.0.0.1:3000`), HTTPS with
  `certbot --nginx -d YOUR_DOMAIN` or Cloudflare Full (Strict).
- **Variant B — central site on InstaBox:** publish port 3000 on the
  central InstaBox machine, then run the proxy on a separate host (for
  example the boxd VPS): DNS A record → **that proxy host's IP**, and
  use `proxy/instabox/Caddyfile` (Caddy gets the certificate
  automatically — simplest) or `proxy/instabox/nginx.conf` + certbot.
  The proxy forwards over HTTPS to
  `https://3000-INSTABOX_ID.instabox.tech` and **must send that
  InstaBox hostname as the Host header** (`proxy_set_header Host
  3000-...instabox.tech`, `proxy_ssl_server_name on`), with your custom
  domain carried in `X-Original-Host` — sending `Host: YOUR_DOMAIN`
  to InstaBox breaks routing. InstaBox does not host the domain or the
  certificate; the proxy host does both. The public `instabox.tech`
  URL stays reachable too unless you publish port 3000 as private and
  add its token to the proxy (see `proxy/README.md`).
- **Variant C — same as Variant B, but the proxy host is a free
  Vertex Nodes VPS instead of boxd (no card, free for life as far as
  Vertex promises):** the free Vertex VPS is IPv6-only, so either use
  Path A — Cloudflare Tunnel, no IPv4, no A record, with
  `proxy/vertex/nginx-tunnel.conf` — or Path B — buy a dedicated IPv4
  for 2,500 BOLTs (one-time $5 top-up buys 5,000) and use
  `proxy/vertex/Caddyfile` with a normal A record. Full steps,
  including how to get the VPS at dash.vertexnodes.top, are in
  `proxy/vertex/README.md`. Note: Tunnel Path A needs the same
  Zero Trust payment-method activation as above.

In all variants the backend is proxy-aware (`app.set('trust proxy', 1)`
in `src/server.js`) and must not be exposed directly on port 3000 in
production. Test with `curl https://YOUR_DOMAIN/api/health` — it should
return the same JSON as `curl http://localhost:3000/api/health` on the
backend machine (Variant B / D: `curl
https://3000-INSTABOX_ID.instabox.tech/api/health` first, before the
proxy). Replace `YOUR_DOMAIN` (and, in Variant B,
`3000-INSTABOX_ID.instabox.tech`) with your real values everywhere —
no real domain or machine ID is hardcoded in this project, except the
real central InstaBox host and domain in
`proxy/cloudflare-worker/` (Variant D), which are the user's own
public addresses for that deployment.

### 5. Add more bots (Admin section — no file editing)
Only Elite Pro V1 ships in the catalog. To add another bot, log in as admin
and use **Admin → Bots → Add a bot** with its real GitHub repo URL (see the
Admin section above). Bots are stored in the `bots` SQLite table — there is
no `bots.json` any more, so do not edit or re-add one.

### 6. Redeem codes
Seeded on first start from `REDEEM_SEED_CODES` in `.env` (default `VARNOX30=30`).
The admin creates more codes from **Admin → Redeem Codes** (blank code =
auto-generated `VARNOX-XXXX`, max uses default 1 or Unlimited, optional note),
or gives a code to one user from **Admin → Users & Coins → Give a redeem code**.
Each user can redeem a given code once; a code stops working once its max uses
are reached or the admin disables/deletes it. To add a code in SQLite instead:
```bash
sqlite3 data/varnox.db "INSERT INTO redeem_codes (code, coins, max_uses) VALUES ('WELCOME10', 10, 100);"
# max_uses = 0 means unlimited
```

## Resource limits
- **512 MB RAM per bot by default** — the admin can change it per bot in Admin → Bots
  (128–2048 MB); `BOT_MEMORY_MB` in `.env` is only the fallback for bots with no value set.
  Disk is 1 GB per bot (`BOT_DISK_MB`), containers use `--restart unless-stopped`.
- On an 8 GB VPS, plan for roughly 10 bots running at once (backend + system need ~2 GB).
  The same math applies per worker: an 8 GB InstaBox worker also fits ~10 bots,
  so 10 workers fit ~100 bots — as long as they stay awake (see
  `docs/MULTI_WORKER.md` for the free-InstaBox pause / 8-hour limits).
- If a bot needs more RAM, change its Memory in Admin → Bots — and lower how many bots you accept.

## M-Pesa (Daraja STK Push)
Purchases are a **documented placeholder, not live**: `POST /api/coins/purchase`
creates a pending order and tells the user M-Pesa is not configured yet. No one is
charged. To go live, follow `src/mpesa.js`:
1. Create a Daraja app (Lipa Na M-Pesa Online) at https://developer.safaricom.co.ke — sandbox first.
2. Fill `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_SHORTCODE`, `MPESA_PASSKEY`, `MPESA_CALLBACK_URL` in `.env`.
3. Implement the token + STK Push calls in `src/mpesa.js` steps 3a–3c, and test in sandbox.
The callback handler (`POST /api/coins/mpesa/callback`) already credits coins only
when Daraja reports `ResultCode 0`.

## Pterodactyl engine (optional)
Set `DEPLOY_ENGINE=pterodactyl` plus `PTERODACTYL_URL`, `PTERODACTYL_API_KEY`
(Application API key), `PTERODACTYL_NODE_ID`, `PTERODACTYL_EGG_ID` and
`PTERODACTYL_ALLOCATION_ID` in `.env`. Deploys then create a Pterodactyl server
(Node.js egg, `node .` startup, session ID as env vars) instead of a Docker
container. The egg's install script must clone the bot repo (its URL is passed as
`GIT_REPO`). Live console for Pterodactyl servers is in the panel; set
`PTERODACTYL_CLIENT_KEY` to enable log fetching from the API. If any Pterodactyl
setting is missing, deploys fail cleanly instead of pretending to work.

## Security notes
- Session IDs are stored in the database and in each app's `.env` so the bot can
  run — treat the VPS and `data/` as sensitive. A future step is encrypting
  session IDs at rest; do not share the database or the `apps/` folder.
- `JWT_SECRET` must be long and random in production. Never commit `.env`.
- The backend must be behind nginx + HTTPS in production; never expose port 3000 directly.

## Troubleshooting
- `DOCKER_UNAVAILABLE` on deploy → Docker is not installed/running, or the backend
  cannot reach it. Check `docker ps` on the VPS; with Compose, `/var/run/docker.sock`
  must be mounted (it is in `docker-compose.yml`).
- `BOT_REPO_NOT_CONFIGURED` → that bot has no repo URL in the `bots` table (add it from the Admin section).
- `402 Not enough coins` → the user needs that bot's price in coins: daily claim, redeem code, or purchase.
- Login fails with `No account found` → the user must register first (use the Create account view, or the Log In form's register fallback).
- Register fails with `That username is already taken` → pick a different username; usernames are unique across accounts.
- Logs empty right after deploy → the container is still running `npm install`; refresh after a few seconds.
- `npm install` inside a bot container fails → that bot's repo is broken or private; check its logs.
