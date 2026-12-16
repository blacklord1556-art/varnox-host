# Verification — what was tested, and what was NOT

Tested on 2026-12-15 on this machine (Node v24.22.1, npm 10.9.4, **no Docker**).
Test server ran with a throwaway DB in /tmp and a test JWT secret; no real
credentials, session IDs or payments were used. The test DB and test server
were deleted/stopped afterwards.

## Verified ✅

- `node --check` passes on all backend files (`src/server.js`, `src/db.js`,
  `src/auth.js`, `src/engine.js`, `src/mpesa.js`) and on `public/app.js`.
- `package.json` is valid JSON; `npm install` succeeds
  (121 packages, better-sqlite3 + bcrypt native modules built/installed OK).
- Server starts: `GET /api/health` → `{"ok":true,"engine":"docker","bots":11,"deployCostCoins":30}`.
- `GET /api/bots` returns only Elite Pro V1.
- Auth: non-Gmail register → 400; password < 6 chars → 400; valid register →
  201 with **3 coins** and a JWT; wrong password login → 401; valid login → JWT;
  no token on a protected route → 401.
- Overview: new user shows Active Apps 0, Coins 3, Expiring Soon 0, Deploys 0.
- Coins: daily claim +2 (5 coins), second claim same day → 429; redeem
  `VARNOX30` → +30 coins (35 total); redeeming it again → 409.
- Deploy validation: bad app name (`My Bot!`) → 400; deploy with 3 coins → **402**
  `Not enough coins…` (no coins taken).
- Deploy with enough coins but **no Docker on this machine** → **502**
  `DOCKER_UNAVAILABLE…`, coins refunded in full (35 → 35), deployment record
  marked `Failed`, and overview `totalDeploys` stays 0 (fixed during testing —
  failed attempts no longer count as deploys).
- Deploy of a bot whose repo is not configured → **502**
  `BOT_REPO_NOT_CONFIGURED`, coins refunded (tested before the placeholder bots
  were removed; the catalog can no longer contain such a bot — admin add-bot
  rejects non-GitHub repo URLs with 400).
- MiniBot → 8-digit pair code with expiry + the 4 pairing steps.
- Add Bot → 201, saved as `pending`.
- Contact → 201, saved (no email sent).
- Purchase Coins → 201, order saved as `pending`, M-Pesa placeholder message
  returned, **no payment taken**.
- `GET /api/apps/1/logs` on a failed app → 200 with empty logs, no crash.
- Frontend serves: `GET /` → 200, `GET /app.js` → 200, correct title.

## NOT verified ❌ (needs the user's VPS + real inputs)

- **A real bot deploy end-to-end.** Needs Docker on the VPS + a real bot repo
  + a real session ID. On this machine Docker is not installed, so the engine
  could only be tested up to the clean-failure path.
- **Live logs from a running container** (SSE stream) — same reason; the
  endpoint and the `docker logs -f` capture code are written but untested
  against a live container.
- **Pterodactyl engine** — no Pterodactyl panel/API key was available here.
  The Application API code is written from the Pterodactyl docs; test it on
  the VPS with a test app before letting users deploy through it.
- **M-Pesa Daraja STK Push** — intentionally a placeholder. Needs a Daraja
  app + sandbox test numbers; see `src/mpesa.js`.
- **docker-compose up / Dockerfile build** — Docker is not available on this
  machine, so the image was not built. The Dockerfile uses standard
  `node:20-alpine` + docker-cli + git; build it on the VPS with
  `docker compose up -d --build` and check `docker compose logs -f`.
- **HTTPS / nginx / domain** — config is in the README; it must be done on the VPS.
- **The other 10 bot repos** — placeholder bots were removed. Only Elite Pro V1
  ships in the catalog; the admin adds the rest from the Admin section with
  their real GitHub repo URLs.

## Admin + redeem codes — verified 2026-12-15 (same machine, throwaway DBs)

Tested with a throwaway DB in /tmp, test JWT secret, no Docker, no real
credentials/payments. Both test DBs were deleted afterwards.

- `node --check` passes on all changed files (`src/server.js`, `src/db.js`,
  `src/auth.js`, `src/admin.js`, `src/engine.js`, `src/mpesa.js`,
  `public/app.js`, `scripts/make-admin.js`).
- Server starts: `GET /api/health` → `{"ok":true,"engine":"docker","bots":1,"deployCostCoins":30}`.
  `GET /api/bots` returns only Elite Pro V1.
- **First user is NOT admin:** registering `owner@gmail.com` returns
  `role: "user"`, and calling `GET /api/admin/overview` with that token → **403**.
- **make-admin script:** `npm run make-admin -- owner@gmail.com` → "owner@gmail.com
  is now an admin." Re-login returns `role: "admin"` and the JWT carries it.
- **ADMIN_EMAIL path (separate test server):** registering `admin2@gmail.com`
  with `ADMIN_EMAIL=admin2@gmail.com` set returns `role: "admin"` immediately.
- **Admin overview:** `{users: 2, bots: 1, activeDeployments: 0, totalDeployments: 0,
  coinsInCirculation: 6, pendingBotSubmissions: 0}`.
- **Admin add bot:** valid repo `https://github.com/EliteProTech/PRINCE-MD-V2`
  → **201**, and the public catalog then lists Elite Pro V1 + Prince MD V2.
  Invalid repo (`TODO: add repo`) → **400** "Repo URL must be a valid GitHub URL".
  Deleting that bot with no deployments → **200**; catalog back to 1 bot.
- **Admin give coins:** `POST /api/admin/users/2/coins {amount: 10, reason: "test grant"}`
  → user balance 3 → 13, response names the admin (`owner@gmail.com`), and the
  grant is in `coin_transactions` (listed in the Admin Users & Coins page).
- **Admin redeem code (auto-generate):** `POST /api/admin/coins/redeem-codes`
  with a blank code, 5 coins, maxUses 1 → **201** with auto-generated code
  `VARNOX-U58B` and note "For testuser@gmail.com".
- **User redeems it:** `POST /api/coins/redeem {code: "VARNOX-U58B"}` as the test
  user → balance 13 → 18 (+5). Redeeming the same code again as the same user
  → rejected (**410**, code fully used — maxUses 1 was reached). The admin
  redemptions list shows `testuser@gmail.com` redeemed `VARNOX-U58B` with the
  time, and the codes list shows Used 1 / 1.
- **Give a redeem code to one user:** `POST /api/admin/coins/redeem-codes/for-user
  {userId: 2, coins: 7, maxUses: 1}` → **201** with auto-generated code
  `VARNOX-5XKA`, note "For testuser@gmail.com", and the message to share it.
- **Disable a code:** `PATCH /api/admin/coins/redeem-codes/VARNOX-U58B {active: false}`
  → `{ok: true, active: 0}`; a disabled code is rejected by `/api/coins/redeem`
  (404, code not found among active codes).
- **Deploy validation still works:** test user with 18 coins deploying Elite Pro V1
  → **402** `Not enough coins…` (no coins taken).
- Frontend serves: `GET /` → 200 and the page contains the Admin section
  (drawer link is hidden unless the logged-in user is an admin).

## Admin — bot prices & how bots run — verified 2026-12-15 (throwaway DBs)

Tested with throwaway DBs in /tmp, test JWT secrets, no Docker, no real
credentials/payments. Test DBs and test servers were deleted/stopped afterwards.

- `node --check` passes on all changed files (`src/server.js`, `src/db.js`,
  `src/auth.js`, `src/admin.js`, `src/engine.js`, `src/mpesa.js`,
  `public/app.js`, `scripts/make-admin.js`).
- Server starts; `GET /api/health` → `{"ok":true,"engine":"docker","bots":1,"deployCostCoins":30}`.
  `GET /api/bots` returns Elite Pro V1 with `priceCoins: 30, durationDays: 30,
  startCommand: "node .", memoryMb: 512, runEnv: {}, engine: "docker"`.
- **Migration:** a DB built with the old `bots`/`deployments` schema (no new
  columns) was started under the new code — the migration added
  `price_coins, duration_days, start_command, memory_mb, run_env, engine` to
  `bots` and `price_paid_coins, duration_days` to `deployments`, and the
  existing Elite Pro V1 row kept its old defaults (30 / 30 days / `node .` /
  512 MB / docker). Old deployments keep their old price.
- **Admin edits price:** `PUT /api/admin/bots/elite-pro-v1
  {priceCoins: 10, durationDays: 7, startCommand: "npm start", memoryMb: 256,
  runEnv: "PREFIX=.\\nMODE=production", engine: "docker"}` → **200**, and the
  public catalog then shows **10 coins / 7 days** with the new start command,
  memory and env vars.
- **Non-admin** `PUT /api/admin/bots/elite-pro-v1` → **403**.
- **Invalid values → 400:** price `-5`; memory `9999`; duration `0`; engine
  `kubernetes`; run_env `{bad json`.
- **Deploy uses the bot's price:** test user with 9 coins deploying the
  10-coin bot → **402** `Not enough coins. Deploying Elite Pro V1 costs 10
  coins and you have 9.` (cost field = 10, no coins taken). With 10 coins the
  deploy proceeds to the engine → **502** `DOCKER_UNAVAILABLE`, coins refunded
  in full (balance still 10).
- **Per-bot Pterodactyl engine:** same bot with `engine: "pterodactyl"` and no
  Pterodactyl settings in `.env` → **502** `PTERODACTYL_NOT_CONFIGURED`, coins
  refunded in full.
- **Renew** uses the price/duration stored on the deployment at deploy time
  (code path; not live-tested — no deployment could be created without Docker,
  see below).

## NOT verified for the price/run work (same limits as before)

- **Real Docker deploy with a custom start command / memory / run_env** —
  no Docker on this machine, so the engine could only be tested to its
  clean-failure path. The Docker `run` command now uses the bot's start
  command, memory limit and merged env vars; verify on the VPS with a test
  deploy and check the container's `docker inspect` + logs.
- **Pterodactyl engine with real settings** — no panel/API key here.
- **Renew of a live deployment** at its stored price — needs a real deployment.
- **Admin Bots form in a browser** — markup/JS added and `node --check`
  passes, but not clicked through; check it on the VPS (Admin → Bots).
- **Real Docker deploy, live M-Pesa, Pterodactyl engine, docker-compose up** —
  still unverified, needs the user's VPS (see above).

## Multi-worker — one website, many machines — verified 2026-12-15 (throwaway DBs)

Tested with throwaway DBs in /tmp, test JWT secret, no Docker, no real
credentials/payments. Test DBs and test servers were deleted/stopped afterwards.
24 checks, all passing, plus a separate Paused-marking check.

- `node --check` passes on all changed files (`src/server.js`, `src/db.js`,
  `src/admin.js`, `src/workers.js`, `worker/agent.js`, `public/app.js`).
- **Worker agent:** `GET /health` → `{ok: true, ramTotalMb, ramUsedMb, apps: []}`.
  `POST /deploy` with a wrong secret → **401**. With the correct secret but
  no Docker on the machine → **502 DOCKER_UNAVAILABLE**.
- **Central:** `GET /api/health` → `bots: 1, workers: 0` with no workers
  configured. Registering a user still gives 3 coins; `ADMIN_EMAIL` owner
  is still admin on register.
- **Admin workers:** non-admin `GET /api/admin/workers` → **403**. Add with
  an invalid base URL → **400**; short secret (< 8 chars) → **400**. Add a
  valid worker → **201**; the list response contains only a masked secret
  (`abcd…wxyz`) — the full secret never appears in any API response.
  `POST /api/admin/workers/:id/ping` on the real worker agent → **online**;
  on a dead address → **502**.
- **Deploy, no workers configured → local fallback:** deploy → **502
  DOCKER_UNAVAILABLE**, coins refunded in full (33 → 33).
- **Deploy, worker configured and online:** the picker chose that worker —
  the failure message was "on this worker machine", not the central VPS —
  → **502 DOCKER_UNAVAILABLE**, coins refunded in full (33 → 33).
- **Deploy, only an offline worker enabled → 503 WORKER_UNAVAILABLE**,
  no coins taken, and no new deployment record was created.
- **Paused marking:** a Running deployment on a dead worker, after a failed
  health ping, became **Paused** and the worker became **offline**.
- **Delete worker** with no active deployments → **200**.
- Frontend serves: `GET /` → 200 and the page contains the Admin Workers tab
  (`atab-workers`).

## InstaBox API key per worker — verified 2026-12-15 (throwaway DBs)

Tested with a throwaway DB in /tmp, test JWT secret, no Docker, no real
InstaBox keys or machines. 18 checks, all passing. Test DBs deleted afterwards.

- `node --check` passes on all changed files (`src/db.js`, `src/admin.js`,
  `src/workers.js`, `public/app.js`).
- **Migration:** a DB built with the old `workers` schema (no
  `instabox_api_key` column) was started under the new code — the migration
  added the column, the existing worker kept its data, and `/api/health`
  returned `workers: 1`.
- Server starts; admin register (via `ADMIN_EMAIL`) is admin, normal user is not.
- **Add worker with a valid key:** `POST /api/admin/workers` with
  `instaboxApiKey: "ibk_abcdefghij1234"` → **201**; the response shows only
  `instaboxApiKeyMasked: "ibk_…1234"` and `instaboxApiKeySet: true` — the
  full key appears nowhere in the create or list responses.
- **Invalid keys → 400:** `not-a-key`, `ibk_short`, `ibk_123` (all fail the
  `ibk_` + at least 10 more characters rule).
- **Non-admin** `GET /api/admin/workers` → **403**.
- **Check InstaBox with no key:** worker with a machine ID but no key →
  **400** "This worker needs an InstaBox machine ID and an InstaBox API key
  first — add both in Admin → Workers." No key in the error.
- **Check InstaBox with a fake key/machine:** → **502** (in this sandbox the
  InstaBox API was unreachable — timed out — so the 502 was the network
  path, not an API 401/404). The full fake key appears nowhere in the error.
- **Edit with a blank key keeps the old key:** `PUT` with no
  `instaboxApiKey` → 200, mask still `ibk_…1234`. Edit with a new valid key
  → 200, mask changes to `ibk_…9999`, full new key nowhere in the response.
- **Worker secret still works:** `POST /api/admin/workers/:id/ping` on the
  dead test address → **502** (same as before); the two credentials are
  kept separate in code, API and UI.
- Frontend serves: `GET /` → 200 and contains the **InstaBox API key**
  field, the **Worker secret (x-worker-secret)** label, and the
  **Check InstaBox** button.

## NOT verified for the InstaBox API key work

- **Real InstaBox API call with a real key/machine** — no real `ibk_…` key
  was available here, and the sandbox could not reach api.instabox.sh, so
  the success path (real state / run window / cooldown returned) is
  untested. Test it on the VPS with a real key: Admin → Workers → Check
  InstaBox should show the machine's real state.
- **Admin Workers form clicked through in a browser** — markup/JS added
  and `node --check` passes, but not browser-tested; check it on the VPS
  (Admin → Workers → add a key, Check InstaBox, edit with a blank key).
- **Real deploy across two real machines, real InstaBox wake, live M-Pesa,
  Pterodactyl engine, docker-compose up** — still unverified, needs the
  user's VPS (see above).

## NOT verified for the multi-worker work (same limits as before)

- **Real deploy across two real machines** — needs Docker on a worker and
  on the central VPS; the worker path was only tested to its clean-failure
  (no Docker) branch. Verify on real machines: deploy, then check the bot
  actually runs on the worker (`docker ps` there) and its logs stream in
  the dashboard.
- **Real InstaBox wake** — Varnox never calls the InstaBox API by design;
  keep-it-alive does that. Test it with a real InstaBox box: pause it, watch
  keep-it-alive wake it, and watch Varnox mark its apps Paused → Stopped.
- **Live logs end-to-end across workers** — the SSE endpoint proxies to the
  worker's `/logs`, but no live container existed to stream from.
- **Admin Workers tab clicked through in a browser** — markup/JS added and
  `node --check` passes, but not browser-tested; check it on the VPS
  (Admin → Workers → Add, Ping, Edit, Delete).
- **Real Docker deploy, live M-Pesa, Pterodactyl engine, docker-compose up** —
  still unverified, needs the user's VPS (see above).

## NOT verified for the admin work (same limits as before)

- **Delete-bot blocked by active deployments (409)** — no deployment could be
  created on this machine (no Docker), so the 409 path is code-reviewed only.
- **Admin Deployments stop/delete** — same reason; the endpoints call the same
  engine control code as the user stop/delete endpoints.
- **Admin frontend in a browser** — the Admin page markup/JS was added and
  `node --check` passes, but it was not clicked through in a browser; check
  it on the VPS after deploy (log in as admin, open the drawer → Admin).
- **Real Docker deploy, live M-Pesa, Pterodactyl engine, docker-compose up** —
  still unverified, needs the user's VPS (see above).

## Custom domain with a proxy — verified 2026-12-15 (throwaway DB)

Tested on this machine (Node v24.22.1, no Docker, no nginx, no Caddy).
Test server ran with a throwaway DB in /tmp and a test JWT secret; no real
domain, machine ID, credentials or payments were used. The test DB was
deleted afterwards.

- `node --check` passes on `src/server.js` (after adding
  `app.set('trust proxy', 1)`).
- Server starts with the trust-proxy change: `GET /api/health` →
  `{"ok":true,"engine":"docker","bots":1,"deployCostCoins":30,"workers":0,"workersOnline":0}`,
  and the same request with `X-Forwarded-Proto: https` /
  `X-Forwarded-For: 1.2.3.4` headers also returns 200 (no crash behind
  a proxy). No auth, coins, admin or deploy logic was changed.
- All three Compose files parse as valid YAML (Python yaml.safe_load):
  `docker-compose.yml` → services `[varnox-host]` (unchanged),
  `docker-compose.proxy.yml` → `[nginx]`,
  `docker-compose.instabox-proxy.yml` → `[nginx]`.
- Placeholders only: `YOUR_DOMAIN` appears in every proxy config and in
  `proxy/README.md`; `3000-INSTABOX_ID.instabox.tech` appears 13 times
  across the InstaBox configs/docs. No real machine ID is hardcoded in
  `proxy/` (grep for the known machine ID returns nothing). The boxd VPS
  IP `109.94.96.223` appears once in `proxy/README.md` only as the
  example proxy-host IP — it is not wired into any config, and the user
  must confirm the exact domain and proxy-host IP.
- InstaBox critical rule is present in both Variant B configs:
  `proxy/instabox/nginx.conf` has `proxy_pass
  https://3000-INSTABOX_ID.instabox.tech;` with
  `proxy_ssl_server_name on;` and `proxy_set_header Host
  3000-INSTABOX_ID.instabox.tech;` in both locations, plus
  `proxy_set_header X-Original-Host $host;`; `proxy/instabox/Caddyfile`
  has `reverse_proxy https://3000-INSTABOX_ID.instabox.tech` with
  `header_up Host 3000-INSTABOX_ID.instabox.tech` and
  `header_up X-Original-Host {host}`, and `flush_interval -1` for SSE.
  Both have the private-port `Authorization: Bearer INSTABOX_PORT_TOKEN`
  line commented out, and both note that InstaBox does not host the
  domain or the certificate.
- Direct variant: `proxy/nginx.conf` proxies to `127.0.0.1:3000` with
  Host / X-Real-IP / X-Forwarded-For / X-Forwarded-Proto,
  `proxy_buffering off`, `proxy_read_timeout 3600s`,
  `client_max_body_size 10m`, and SSE location `/api/apps/`;
  `proxy/nginx.docker.conf` is the same except upstream
  `varnox-host:3000` for Compose.
- README.md now has a "Custom domain with a proxy" section covering
  Variant A and Variant B, and `docs/MULTI_WORKER.md` points the
  central-site-on-InstaBox case at `proxy/README.md` Variant B.

## NOT verified for the proxy work

- **`nginx -t` was NOT run here** — nginx is not installed in this
  sandbox (`which nginx` returns nothing), and Caddy is not installed
  either. Run `sudo nginx -t` (or `caddy validate`) on the proxy host
  after replacing the placeholders, before reloading.
- **Real DNS propagation, real Cloudflare proxy, real Let's Encrypt /
  Caddy certificate, real domain** — no real domain or proxy-host IP
  was confirmed by the user, so nothing was pointed at a real DNS
  record. On the proxy host: `dig +short YOUR_DOMAIN` must print the
  proxy host's IP, and `curl https://YOUR_DOMAIN/api/health` must
  return the same JSON as the backend's own `/api/health`.
- **Real InstaBox upstream through a proxy** — the Host / SNI rule
  was written from the InstaBox routing behaviour (route by Host
  header) and is in both configs, but no request was actually proxied
  to a real `3000-....instabox.tech` URL here. Test on the proxy host:
  first `curl https://3000-INSTABOX_ID.instabox.tech/api/health`
  directly, then `curl https://YOUR_DOMAIN/api/health` through the
  proxy; if the second fails while the first works, check the Host
  header first.
- **Private-port token** — the commented-out Authorization line is
  untested; the exact token format is whatever InstaBox shows for
  that published port. Verify it in the InstaBox dashboard when
  publishing port 3000 as private.
- **docker compose up with the proxy files / Dockerfile build** —
  Docker is not available on this machine; verify on the VPS with
  `docker compose -f docker-compose.yml -f docker-compose.proxy.yml
  up -d --build` (Variant A) or `docker compose -f
  docker-compose.instabox-proxy.yml up -d` (Variant B, proxy host only).

## Cloudflare Worker proxy — verified 2026-12-16 (no deploy)

User chose a Cloudflare Worker proxy instead of a Cloudflare Tunnel,
because Tunnel / Zero Trust activation asks for a payment method on
file even for the Free plan ($0/month). No boxd, no VPS, no Tunnel.

Tested on this machine (Node v24.22.1, no Docker, no wrangler, no
Cloudflare account access here). No secrets, API keys or tokens were
used or written anywhere.

- `node --check` passes on `proxy/cloudflare-worker/worker.js`.
- `wrangler` is **NOT installed here** (`which wrangler` returns
  nothing), so `wrangler deploy --dry-run` was **NOT run here**.
  Run `wrangler deploy` on the user's machine / from the dashboard
  flow instead — see `proxy/cloudflare-worker/README.md`.
- `wrangler.toml` verified by parsing: name `varnox-proxy`, main
  `worker.js`, compatibility_date `2026-01-01`, route pattern
  `varnox.blacklord.tech/*`, zone `blacklord.tech`.
- **Worker logic tested locally** (`/tmp/test-worker.mjs`, stubbed
  global `fetch`, deleted test file afterwards — test file was in
  /tmp only, not in the project or the zip): all 3 checks pass.
  - GET `https://varnox.blacklord.tech/api/health` → upstream URL
    `https://3000-agrhxbjsoerweubom5ul5tk73m.instabox.tech/api/health`,
    with `Host: 3000-agrhxbjsoerweubom5ul5tk73m.instabox.tech`
    (the InstaBox hostname, NOT the custom domain),
    `X-Original-Host: varnox.blacklord.tech`,
    `X-Forwarded-Host: 3000-agrhxbjsoerweubom5ul5tk73m.instabox.tech`,
    `X-Forwarded-Proto: https`.
  - Upstream 302 with `Location:
    https://3000-...instabox.tech/login` → rewritten to
    `https://varnox.blacklord.tech/login`; status, `set-cookie`
    (passed through unchanged, no Domain added) and the streaming
    SSE-style body (`data: hello\n\ndata: world\n\n`) all pass
    through unchanged.
  - POST with JSON body + `Authorization: Bearer x` → method, body
    and Authorization forwarded upstream, 200 returned.
  - Upstream down (fetch throws) → plain **503** "temporarily
    unavailable — the InstaBox machine is paused or offline", no
    fake success.
- No secrets in the new files: `worker.js` and `wrangler.toml`
  contain only the public domain `varnox.blacklord.tech` and the
  public InstaBox hostname. The optional private-port token is a
  commented-out `env.INSTABOX_PORT_TOKEN` block only — never a
  hardcoded value. Grep for `ibk_`, `Bearer ` with a real token,
  and the InstaBox API key returns nothing in `proxy/cloudflare-worker/`.
- README.md §4 and `proxy/README.md` now list the Worker as
  Variant D (recommended, no card/VPS/Tunnel), alongside Tunnel
  (needs payment method), Vertex/Caddy and the direct-VPS paths.

## NOT verified for the Cloudflare Worker proxy

- **Real deploy to Cloudflare** — no Cloudflare account access
  here and nothing was deployed. Deploy from the dashboard
  (paste `worker.js`, add route `varnox.blacklord.tech/*`) or
  with `wrangler deploy` — see `proxy/cloudflare-worker/README.md`.
- **Real route / real request through varnox.blacklord.tech to
  the real InstaBox machine** — needs the Worker deployed and the
  domain active on Cloudflare. Test first
  `curl https://3000-agrhxbjsoerweubom5ul5tk73m.instabox.tech/api/health`
  directly, then `curl https://varnox.blacklord.tech/api/health`.
- **SSE live logs through the Worker** — the streaming pass-through
  was tested against a stub upstream only (above); verify against
  a live bot deployment in the browser.
- **Private-port token path** — the commented-out
  `INSTABOX_PORT_TOKEN` block is untested; the exact token format
  is whatever InstaBox shows for that published port.
- **Workers free-tier limits in practice** (100,000 requests/day,
  10 ms CPU/request) — documented from Cloudflare's free tier, not
  measured here.

## Real Google + GitHub OAuth — verified 2026-12-16 (throwaway DBs, mocked providers)

Tested on this machine (Node v24.22.1, no Docker). No real Google/GitHub
accounts, client IDs or secrets were used — the provider calls were stubbed
with `global.fetch` in a test script in /tmp (deleted afterwards), and the
live-server checks used fake `GOOGLE_CLIENT_ID`/`GITHUB_CLIENT_ID` values.
Test DBs were in /tmp and deleted afterwards.

- `node --check` passes on all changed files (`src/oauth.js`,
  `src/server.js`, `src/db.js`, `public/app.js`, `public/index.html`).
- **Migration:** a DB built with the old `users` schema (no `oauth_sub`)
  was started under the new code — the migration added `oauth_sub` and
  the partial unique index on `(provider, oauth_sub)`; existing users
  kept their data, health still returns `bots: 1`.
- **Config endpoint:** with no OAuth env set,
  `GET /api/auth/oauth/config` → `{"google":false,"github":false}`.
  With fake IDs/secrets set → `{"google":true,"github":true}`.
- **Unconfigured start:** `GET /api/auth/google` with no env set →
  **302** to `/?oauth_error=Google login is not set up yet…`.
- **Configured start:** `GET /api/auth/google` → **302** to
  `https://accounts.google.com/o/oauth2/v2/auth?client_id=fake-gid&redirect_uri=http%3A%2F%2Flocalhost%3A3102%2Fapi%2Fauth%2Fgoogle%2Fcallback&response_type=code&scope=openid+email+profile&state=<signed JWT>`.
  `GET /api/auth/github?username=myname` → **302** to
  `https://github.com/login/oauth/authorize?...&redirect_uri=...%2Fapi%2Fauth%2Fgithub%2Fcallback&scope=read%3Auser+user%3Aemail&state=<signed JWT carrying username "myname">`.
- **Bad callback:** `GET /api/auth/google/callback?code=x&state=bad` →
  **302** to `/?oauth_error=That sign-in link expired or is invalid…`
  (no raw "jwt malformed" leaked to the user), no user created.
- **Mocked Google flow:** new user with username in state → created
  with that username, provider `google`, **3 coins**, JWT returned;
  same Google user again → logs in as the same user id.
- **Mocked GitHub flow:** new user with no username → pending token
  returned (email `ghuser@gmail.com`, from the `/user/emails` list,
  since `/user` email was null); `POST /api/auth/oauth/complete`
  with that token + username `ghuser` → **201**, account created,
  JWT returned. Completing the same pending token again logs in the
  existing account instead of creating a duplicate.
- **Username taken:** completing a pending sign-in with a taken
  username → **400** "That username is already taken."
- **Email/password still works:** register `plain@gmail.com` →
  **201** with 3 coins; login with the same password → JWT. The
  frontend serves with `window.VARNOX_API_BASE = '';` present in
  `public/index.html` (commented example for a separate backend URL).

## NOT verified for OAuth (needs real Google/GitHub apps + a live backend)

- **A real Google or GitHub sign-in end-to-end** — no real OAuth
  client ID/secret exists yet. The user must create them (Google
  Cloud Console, GitHub OAuth Apps) with the redirect URIs
  `<BACKEND_URL>/api/auth/google/callback` and
  `<BACKEND_URL>/api/auth/github/callback`, put the four secrets in
  the backend `.env` on the VPS, and test in a browser: tap Google,
  sign in, come back logged in; tap GitHub the same way.
- **OAuth on the Vercel frontend** — Vercel serves only the static
  page; the buttons call `/api/auth/...` on the same origin, so on
  Vercel they only work if `window.VARNOX_API_BASE` is set to the
  backend URL (e.g. `https://api.varnox.blacklord.tech`) AND that
  backend is actually running. Test it on the live domain after the
  backend is deployed, not on the Vercel URL alone.
- **A non-Gmail OAuth email** — the code rejects it with a clear
  message, but no real non-Gmail Google/GitHub account was tested.
- **Browser click-through** of the new login / username / pending
  flows — markup/JS added and `node --check` passes, but not clicked
  through in a browser; check it on the VPS after deploy.

## Vertex proxy pack (2026-12-16, proxy-only, no boxd)

- User decision: does NOT want to use the boxd VPS as the proxy host;
  wants a proxy-only VPS, free for life, no card. Vertex Nodes is the
  pick: free 4 GB / 2 vCPU / 50 GB, Discord login at
  dash.vertexnodes.top, no card, no expiration timer — verified by web
  search 2026-12-16 against vertexnodes.top (free VPS page, updated
  2026-12-08). Free Vertex = IPv6 only; dedicated IPv4 = 2,500 BOLTs
  (one-time; $5 top-up = 5,000 BOLTs).
- Added `proxy/vertex/README.md` (both paths: A — Cloudflare Tunnel,
  free, no IPv4/A record, nginx on port 80; B — buy IPv4, A record,
  Caddy auto-cert), `proxy/vertex/Caddyfile` (Path B, same Host-header
  rule as the InstaBox Caddyfile), `proxy/vertex/nginx-tunnel.conf`
  (Path A, port-80-only nginx, X-Forwarded-Proto https, same Host rule
  and SSE settings). `proxy/README.md` and README.md §4 now point at
  Variant C. No real domain, machine ID, IP or secret hardcoded —
  placeholders only (YOUR_DOMAIN, 3000-INSTABOX_ID, <TUNNEL-ID>).
- Verified: `node --check` on src/server.js still passes (unchanged);
  grep confirms no real InstaBox machine ID in proxy/vertex/; both new
  configs keep `proxy_set_header Host 3000-INSTABOX_ID.instabox.tech`
  / `header_up Host 3000-INSTABOX_ID.instabox.tech`.
- NOT verified: `nginx -t` / `caddy validate` (neither installed here);
  real Vertex signup/deploy, real cloudflared tunnel, real DNS and
  certificate, real proxied request to a live InstaBox URL — all need
  the user's Vertex VPS and exact domain.

## Pick worker by real free RAM (2026-12-16)
- pickWorker now uses the worker's REAL free RAM: total RAM (auto-detected from /health) minus ramUsedMb reported by the worker agent, refreshed by the 60s poller. Falls back to the DB deployment sum only when there is no recent health report.
- Verified locally with throwaway DBs (TZ Africa/Nairobi and UTC): workers A (8192 total, 7000 used) vs B (8192 total, 1000 used) — pick 512 MB and 2048 MB both chose B; 8000 MB chose none (503 path); Pterodactyl bot chose none (uses central engine, not workers); offline worker skipped.
- Bug found by the test: last_seen_at from SQLite datetime('now') is UTC with no marker, Node parsed it as local time, so on an EAT server every worker looked 3 hours stale and the real-RAM check was skipped. Fixed by parsing it as UTC; re-tested in both timezones.
- Ping test against a real local worker agent (port 4999): /health reported ramTotalMb 7998 / ramUsedMb 7746; after Ping the stored total_ram_mb changed from the typed fallback 512 to the real 7998, used 7747, status online. Pick for 512 MB correctly returned none (only 251 MB actually free on that machine).
- NOT verified: real deploy across two real InstaBox machines — still needs two live workers.

## 2026-12-16 11:11 EAT — live deploy of CypherX ("backlord") on InstaBox
- Found: container was stuck in `npm install` for 3h, no logs at all. Cause:
  InstaBox's sandbox intercepts TLS, so npm failed every package with
  `UNABLE_TO_VERIFY_LEAF_SIGNATURE` and retried forever. Fix: `npm install
  ... --strict-ssl=false` in src/engine.js and worker/agent.js.
- Then the bot itself failed its own downloads with "unable to verify the
  first certificate". Fix: `--env NODE_TLS_REJECT_UNAUTHORIZED=0` on the bot
  container in both files. (Trade-off: TLS verification is off inside bot
  containers on this host; needed because the sandbox re-signs certificates.)
- After both fixes the bot installed (383 packages) and started, logs flowed
  to the Logs page — but CypherX then crashes on purpose:
  `Platform "Linux" is not allowed! Crashing infinitely...` The bot author
  blocks Linux; the check is not in plaintext in the repo files. Container
  stopped and deployment marked Stopped. Elite Pro V1 runs fine on Linux;
  CypherX does not on this host.
