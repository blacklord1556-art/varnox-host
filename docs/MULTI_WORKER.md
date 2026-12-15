# One website, many machines — multi-worker setup

```
User (browser)
  → ONE Varnox website + central backend (src/server.js, port 3000)
      → SQLite (data/varnox.db): users, coins, bots, deployments, workers
      → Worker picker: enabled worker with the most free RAM
          → Worker 1 — InstaBox box (worker/agent.js, port 4000, Docker)
          → Worker 2 — InstaBox box (worker/agent.js, port 4000, Docker)
          → Worker 3..10 — InstaBox boxes ...
          → "local" — this central VPS itself (Docker engine, no worker needed)
      → keep-it-alive (separate tool, github.com/blacklord1556-art/keep-it-alive)
          watches the InstaBox machines and wakes / resumes / starts them
```

Users only ever see the one website, one login and one coin balance. A
deployment is assigned to one worker; the central backend proxies start /
stop / restart / logs to that worker, and shows the worker name on each app
("worker: instabox-1" in My Apps, and in Admin → Deployments).

## Who does what (the split — read this first)

| Job | Who does it |
|---|---|
| Users, coins, bots, deploys, logs view | Central Varnox backend |
| Picking a worker (most free RAM) | Central backend (`src/workers.js` `pickWorker`) |
| Running a bot in Docker on a worker | Worker agent (`worker/agent.js`) on that machine |
| Waking / resuming / starting a paused InstaBox machine | **keep-it-alive, NOT Varnox** — Varnox never wakes, resumes or starts a machine |
| Reading a machine's real InstaBox state (running / paused / stopped, run window, cooldown) | Varnox, read-only, via Admin → Workers → **Check InstaBox**, using the InstaBox API key stored for that worker |
| Re-checking a worker's health, marking its apps Paused when it is down | Central backend (60-second poller, `src/workers.js` `pingAllWorkers`) |

Varnox deliberately does **not** implement InstaBox wake calls: keep-it-alive
already does that correctly (wake vs resume vs start, cooldowns, health
pings that count as real use). Varnox only asks a worker "are you up?"
(`GET /worker/health`) before picking it, and — only when an admin clicks
**Check InstaBox** — asks the InstaBox API `GET /v1/machines/{id}` for that
machine's state, using the `ibk_…` key stored for that worker.

## 1. Install the central Varnox site (always-on VPS)

Follow the normal VPS install in `README.md` (Docker + Node 20, copy the
project, `cp .env.example .env`, set a long random `JWT_SECRET`, `docker
compose up -d --build` or `npm start`). This machine must stay on — it is
the one website, the database, and the deploy picker. A 1–2 GB VPS is
enough for the central site alone (bots run on the workers, not here).

**Custom domain:** if the central site runs on InstaBox instead of a
direct VPS, the domain does not point at InstaBox at all — see
`proxy/README.md`, Variant B. Publish port 3000 on the central InstaBox
machine, point the domain's A record at the proxy host (for example the
boxd VPS), and run `proxy/instabox/Caddyfile` or
`proxy/instabox/nginx.conf` there. The proxy must send the published
port's own hostname as Host (`3000-...instabox.tech`, with
`proxy_ssl_server_name on`), and carry the custom domain in
`X-Original-Host`. Workers are unaffected: they stay on their
`instabox.tech` URLs in Admin → Workers.

## 2. On each InstaBox machine, run the worker agent

On the InstaBox box (it already has Docker + Node preinstalled):

```bash
# Get the code (copy the project folder, or just the worker/ folder)
git clone https://github.com/blacklord1556-art/varnox-host-real  # or copy the zip
cd varnox-host-real
# Give THIS worker its own secret — a different long random string per worker.
# Generate one with: openssl rand -hex 32
WORKER_SECRET=<a long random secret, unique to this worker> \
  WORKER_PORT=4000 node worker/agent.js
# Or, to keep it running across reboots, use systemd / pm2 / a Pterodactyl
# server the same way keep-it-alive is run (see its README).
```

The agent listens on `0.0.0.0:4000`, needs Docker on that machine, and keeps
its data in `./apps` (cloned bot repos) and `./logs` (per-app log files) on
that worker. It refuses to start without `WORKER_SECRET`.

Then publish its port so the central site can reach it. On InstaBox:

```bash
instabox-port publish 4000
# note the public URL it prints, e.g. https://4000-xxxx.instabox.tech
```

That public URL is the worker's **Base URL** in the next step. (The central
site also calls the worker's `/health` on that URL every 60 seconds.)

## 3. In Admin → Workers, add each machine

Log in as admin on the central site → Admin → **Workers** tab → Add a worker:

- **Name** — e.g. `instabox-1` (shown on each app it runs)
- **Type** — `InstaBox` (or `Docker VPS` for a plain VPS worker)
- **Base URL** — the public URL from step 2, e.g. `https://4000-xxxx.instabox.tech`
- **Worker secret (x-worker-secret)** — the exact `WORKER_SECRET` you set on that machine
- **InstaBox machine ID** (optional) — e.g. `m_…`, so keep-it-alive and the
  admin can match the worker to its InstaBox machine
- **InstaBox API key** (optional) — your InstaBox account API key, starting
  `ibk_…`. Find it in the InstaBox dashboard → API keys (one key per
  InstaBox account; 10 workers on 10 accounts means 10 different keys).
  Enter it in the **InstaBox API key** field — not in the worker-secret
  field, they are different credentials. It is stored in the central
  database and only ever shown masked (`ibk_…kxuq`). It is only used when
  you click **Check InstaBox** on that worker, to read the machine's real
  InstaBox state (running / paused / stopped, run window, cooldown). If
  the machine ID or the key is missing, Check InstaBox says so instead of
  guessing. Varnox never wakes, resumes or starts a machine with it —
  that is keep-it-alive's job; keep-it-alive gets the same keys from its
  own `settings.js`, which is git-ignored.
- **Total RAM (MB)** — e.g. `8192` for a free InstaBox box

The secret is **never shown in full** in the dashboard — only a mask like
`abcd…wxyz`. Click **Ping** to check the worker answers; the list shows its
status (online / offline / unknown), RAM used / total, active apps and last
seen time. Deleting a worker is blocked (409) while it has active
deployments; disable it instead to stop new deploys going there.

With **no workers added**, deploys run on the central VPS itself (the
built-in worker named `local`). Once at least one worker is enabled, deploys
go to workers — and if no worker is online with enough free RAM, the deploy
is refused with **503 WORKER_UNAVAILABLE and no coins taken** (it never
silently falls back to local, and never pretends it deployed).

## 4. Install keep-it-alive on the central machine

Clone https://github.com/blacklord1556-art/keep-it-alive on the central
(1 GB is enough) machine and list the same 10 InstaBox machines in its
`settings.js` — one line per box: label, machine ID (`m_…`), InstaBox API
key (`ibk_…`), public URL. It checks them every 5 minutes: while a machine
is running it pings `/health` (that traffic counts as real use, so the run
keeps extending), and if a machine paused it wakes / resumes / starts it.

Varnox and keep-it-alive share the machine list but do different jobs:
keep-it-alive keeps the *machines* awake; Varnox picks a *worker* for each
deploy and marks that worker's apps **Paused** (not deleted) while it is
down. When the worker comes back, its Paused apps become Stopped, and the
user can start them again from My Apps.

## 5. Test a deploy and check the logs

1. Log in as a normal user on the central site (give yourself coins from
   Admin → Users & Coins, or redeem `VARNOX30`).
2. Deploy → pick Elite Pro V1 → app name + session ID → Deploy Now.
3. My Apps should show the app as **Running** with `worker: instabox-1`
   (or whichever worker was picked).
4. Logs should stream the bot's startup (`npm install`, then the bot's
   start command). If the worker was offline you get **503** and a refund
   instead — check Admin → Workers → Ping for that worker.
5. Stop / Restart from My Apps, and check the same buttons work from
   Admin → Deployments.

## 6. Honest limits

- **Free InstaBox pauses after 30 minutes idle and its run caps at 8 hours**
  (480 minutes). keep-it-alive keeps extending the run while the machine is
  genuinely in use, and wakes it when it pauses — but it **cannot extend
  the 8-hour maximum run**. When a run ends, the machine stops, its bots
  stop with it, and keep-it-alive starts it again; Varnox marks those apps
  Paused in the meantime. Expect short restarts, not 30 days of unbroken
  uptime, on free InstaBox workers.
- **Paid InstaBox or a real VPS removes that limit** — a paid worker (or a
  Docker VPS worker) stays up, so its bots stay up for their full duration.
- **One machine per free InstaBox account** — 10 workers means 10 accounts,
  10 API keys and 10 public URLs. Keep those keys in `settings.js` (git-
  ignored) and in Admin → Workers only; never commit them.
- **RAM is the real limit:** ~10 bots per 8 GB worker at 512 MB each.
  The picker refuses a deploy when no worker has that bot's memory free.
- **Session IDs live on the worker that runs the bot** (in its `apps/<app>/.env`
  and in the central database). Treat both machines as sensitive.
