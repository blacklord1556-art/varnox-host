// Workers — the many machines behind the one Varnox website.
//
// One website (the central backend) → N workers (InstaBox boxes, Docker VPSs)
// → Docker containers running WhatsApp bots. The user only ever sees the one
// website; a deployment is assigned to one worker, and the central backend
// proxies start/stop/restart/logs to that worker.
//
// Worker secrets: each worker has its own shared secret (WORKER_SECRET on the
// worker, stored as workers.api_key here). The secret is NEVER returned to
// the frontend — admin API responses only carry a mask. All worker calls go
// through callWorker() with the secret in the `x-worker-secret` header.
//
// Local fallback: with no workers configured, deploys run on the central VPS
// itself via the local Docker engine in src/engine.js. That built-in worker
// is called "local" in the UI; it is not a row in the workers table.
//
// Keep-it-alive is NOT done here: waking/pausing InstaBox machines via the
// InstaBox API is the keep-it-alive tool's job (see docs/MULTI_WORKER.md).
// This module only pings a worker's /health and reports its state.
const db = require('./db');
const engine = require('./engine');

function maskSecret(secret) {
  if (!secret) return '••••';
  const s = String(secret);
  if (s.length <= 8) return '••••';
  return s.slice(0, 4) + '…' + s.slice(-4);
}

function publicWorker(row) {
  if (!row) return null;
  const total = Number.isInteger(row.total_ram_mb) ? row.total_ram_mb : 8192;
  const used = Number.isInteger(row.used_ram_mb) ? row.used_ram_mb : 0;
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    baseUrl: row.base_url,
    base_url: row.base_url,
    machineId: row.machine_id || null,
    machine_id: row.machine_id || null,
    status: row.status || 'unknown',
    totalRamMb: total,
    total_ram_mb: total,
    usedRamMb: used,
    used_ram_mb: used,
    freeRamMb: Math.max(0, total - used),
    activeApps: row.active_apps != null ? row.active_apps : 0,
    active_apps: row.active_apps != null ? row.active_apps : 0,
    apiKeyMasked: maskSecret(row.api_key),
    api_key_masked: maskSecret(row.api_key),
    // InstaBox API key — NEVER the full key, only a mask + whether one is set.
    // This is a different credential from the worker secret (api_key):
    // api_key = the worker agent's shared secret (x-worker-secret);
    // instabox_api_key = the InstaBox account API key (ibk_…) for that machine.
    instaboxApiKeyMasked: row.instabox_api_key ? maskSecret(row.instabox_api_key) : null,
    instabox_api_key_masked: row.instabox_api_key ? maskSecret(row.instabox_api_key) : null,
    instaboxApiKeySet: !!row.instabox_api_key,
    instabox_api_key_set: !!row.instabox_api_key,
    lastSeenAt: row.last_seen_at || null,
    last_seen_at: row.last_seen_at || null,
    enabled: !!row.enabled,
    createdAt: row.created_at,
  };
}

function listWorkers() {
  return db.prepare('SELECT * FROM workers ORDER BY name').all().map(publicWorker);
}
function getWorker(id) {
  const row = db.prepare('SELECT * FROM workers WHERE id = ?').get(id);
  return row || null;
}
function getWorkerPublic(id) {
  return publicWorker(getWorker(id));
}

// RAM actually in use on a worker, from deployments that are Running there
// (each bot's memory_mb, from the bots table). Used when a worker's /health
// does not report RAM, and as a sanity check for picking a worker.
function usedRamFromDeployments(workerId) {
  const row = db.prepare(`
    SELECT COALESCE(SUM(b.memory_mb), 0) AS used
    FROM deployments d JOIN bots b ON b.id = d.bot_id
    WHERE d.worker_id = ? AND d.status IN ('Running', 'Deploying')
  `).get(workerId);
  return row ? Number(row.used) || 0 : 0;
}
function runningCount(workerId) {
  return db.prepare(
    "SELECT COUNT(*) c FROM deployments WHERE worker_id = ? AND status IN ('Running', 'Deploying')"
  ).get(workerId).c;
}

// --- Talking to a worker ------------------------------------------------------
async function callWorker(worker, path, opts = {}) {
  const url = String(worker.base_url).replace(/\/$/, '') + path;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || 8000);
  try {
    const res = await fetch(url, {
      method: opts.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        'x-worker-secret': worker.api_key,
        ...(opts.headers || {}),
      },
      body: opts.body != null ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Worker ${worker.name} answered ${res.status} on ${path}`);
      err.status = res.status;
      err.code = data.code || 'WORKER_ERROR';
      throw err;
    }
    return data;
  } catch (e) {
    if (e.name === 'AbortError') {
      const err = new Error(`Worker ${worker.name} did not answer in time (${opts.timeoutMs || 8000}ms) — it may be paused or offline.`);
      err.code = 'WORKER_TIMEOUT';
      throw err;
    }
    if (e.code) throw e;
    const err = new Error(`Cannot reach worker ${worker.name} at ${worker.base_url}: ${e.message}`);
    err.code = 'WORKER_UNREACHABLE';
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function workerHealth(worker) {
  // /health is public on the worker (no secret) so keep-it-alive and the
  // central poller can check it without a secret.
  const url = String(worker.base_url).replace(/\/$/, '') + '/health';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// Pick the best worker for a bot. Returns a worker row, or null when no
// configured worker can take it (caller then returns 503 — never silently
// falls back to local once workers are configured).
// - Pterodactyl bots do not use workers at all (central Pterodactyl engine).
// - Docker bots prefer type docker/instabox workers with the most free RAM.
// - "Free RAM" is the machine's REAL free RAM: total RAM (auto-detected from
//   the worker's /health on Ping, or typed in Admin as a fallback) minus the
//   RAM the worker itself reports as used (ramUsedMb from /health, refreshed
//   by the 60-second poller). Only when the worker has not been seen recently
//   do we fall back to counting RAM used by Varnox deployments in the DB.
// - A worker counts if it is enabled and online, or unknown but seen in the
//   last 5 minutes (its last health check may just be stale).
function pickWorker(bot) {
  if (bot && bot.engine === 'pterodactyl') return null;
  const rows = db.prepare("SELECT * FROM workers WHERE enabled = 1 AND type IN ('docker', 'instabox')").all();
  if (!rows.length) return null;
  const needMb = bot && Number.isInteger(bot.memoryMb) ? bot.memoryMb : 512;
  const now = Date.now();
  const candidates = rows
    .map((w) => {
      // last_seen_at is stored by SQLite datetime('now') — UTC, no timezone
      // marker. Parse it as UTC, or "seen 3 hours ago" would be wrong on a
      // server whose local timezone is not UTC (e.g. Africa/Nairobi).
      const seenRaw = w.last_seen_at ? String(w.last_seen_at) : '';
      const seenMs = seenRaw ? now - Date.parse(seenRaw.includes('T') ? seenRaw : seenRaw.replace(' ', 'T') + 'Z') : Infinity;
      const reachable = w.status === 'online' || (w.status === 'unknown' && seenMs <= 5 * 60 * 1000);
      // Real free RAM first: the worker's own /health report (stored by the
      // poller in used_ram_mb). Fall back to the DB deployment sum only when
      // there is no recent health report.
      const used = (w.status === 'online' && Number.isInteger(w.used_ram_mb) && seenMs <= 5 * 60 * 1000)
        ? w.used_ram_mb
        : usedRamFromDeployments(w.id);
      return { worker: w, reachable, free: Math.max(0, (w.total_ram_mb || 8192) - used) };
    })
    .filter((c) => c.reachable && c.free >= needMb)
    .sort((a, b) => b.free - a.free);
  return candidates.length ? candidates[0].worker : null;
}

// Deploy one app on a worker. Throws on failure (caller refunds coins).
async function deployToWorker(worker, dep, bot) {
  const runEnv = bot.runEnv && typeof bot.runEnv === 'object' ? bot.runEnv : {};
  return callWorker(worker, '/deploy', {
    method: 'POST',
    timeoutMs: 120000,
    body: {
      appName: dep.app_name,
      repoUrl: bot.repoUrl || bot.repo,
      sessionId: dep.session_id,
      prefix: dep.prefix || '.',
      ownerNumber: dep.owner_number || '',
      autoReadStatus: !!dep.auto_read_status,
      autoViewStatus: !!dep.auto_view_status,
      welcomeMessage: !!dep.welcome_message,
      autoLikeStatus: !!dep.auto_like_status,
      autoRecording: !!dep.auto_recording,
      autoTyping: !!dep.auto_typing,
      autoReact: !!dep.auto_react,
      startCommand: bot.startCommand || bot.start_command || 'node .',
      platformShim: !!(bot.platformShim ?? bot.platform_shim),
      platformLabel: String(bot.platformLabel ?? bot.platform_label ?? '').trim(),
      memoryMb: bot.memoryMb != null ? bot.memoryMb : 512,
      runEnv,
      engine: 'docker',
    },
  });
}

// Route a start/stop/restart/delete to the worker that owns the deployment,
// or to the local engine when the deployment has no worker (local fallback).
async function controlDeployment(dep, action) {
  if (dep.worker_id) {
    const worker = getWorker(dep.worker_id);
    if (!worker) throw new Error('WORKER_GONE: the worker this app ran on no longer exists.');
    const endpoint = action === 'remove' ? 'delete' : action;
    await callWorker(worker, `/apps/${encodeURIComponent(dep.app_name)}/${endpoint}`, { method: 'POST', timeoutMs: 30000 });
    return;
  }
  return engine.control(dep, action);
}

async function sendCommand(dep, command) {
  if (dep.worker_id) {
    const worker = getWorker(dep.worker_id);
    if (!worker) throw new Error('WORKER_GONE: the worker this app ran on no longer exists.');
    return callWorker(worker, `/apps/${encodeURIComponent(dep.app_name)}/command`, { method: 'POST', timeoutMs: 15000, body: { command } });
  }
  return engine.sendCommand(dep.app_name, command);
}

async function getDeploymentLogs(dep, lines = 200) {
  if (dep.worker_id) {
    const worker = getWorker(dep.worker_id);
    if (!worker) throw new Error('WORKER_GONE: the worker this app ran on no longer exists.');
    const data = await callWorker(worker, `/apps/${encodeURIComponent(dep.app_name)}/logs?lines=${lines}`, { timeoutMs: 10000 });
    return data.logs || '';
  }
  return engine.getLogs(dep, lines);
}

async function getDeploymentStatus(dep) {
  if (dep.worker_id) {
    const worker = getWorker(dep.worker_id);
    if (!worker) return { status: 'unknown', workerGone: true };
    try {
      return await callWorker(worker, `/apps/${encodeURIComponent(dep.app_name)}/status`, { timeoutMs: 8000 });
    } catch (_e) {
      return { status: 'unknown' };
    }
  }
  return { status: dep.status };
}

// --- InstaBox status (read-only) -------------------------------------------
// Varnox does NOT wake/resume/start InstaBox machines — that is
// keep-it-alive's job. This only READS the machine's real state from the
// InstaBox API so Admin can see it. The key is never logged and never
// included in any error message or response.
const INSTABOX_API_BASE = (process.env.INSTABOX_BASE || 'https://api.instabox.sh').replace(/\/$/, '');
async function getInstaBoxStatus(worker) {
  if (!worker.machine_id || !worker.instabox_api_key) {
    const err = new Error('This worker needs an InstaBox machine ID and an InstaBox API key first — add both in Admin → Workers.');
    err.status = 400;
    err.code = 'INSTABOX_CREDENTIALS_MISSING';
    throw err;
  }
  const url = `${INSTABOX_API_BASE}/v1/machines/${encodeURIComponent(worker.machine_id)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  let res;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${worker.instabox_api_key}` },
      signal: controller.signal,
    });
  } catch (e) {
    const err = new Error(`Could not reach the InstaBox API: ${e.name === 'AbortError' ? 'timed out' : 'network error'}.`);
    err.status = 502;
    err.code = 'INSTABOX_UNREACHABLE';
    throw err;
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // Never leak the key: only the HTTP status and the API's (sanitised) message.
    const msg = typeof data.error === 'string' ? data.error
      : typeof data.message === 'string' ? data.message : '';
    const err = new Error(`InstaBox API answered ${res.status}${msg ? `: ${msg}` : ''}. Check the machine ID and API key in Admin → Workers.`);
    err.status = 502;
    err.code = 'INSTABOX_API_ERROR';
    err.apiStatus = res.status;
    throw err;
  }
  const m = data.machine || data || {};
  const state = m.status || m.state || data.status || data.state || 'unknown';
  return {
    machineId: worker.machine_id,
    state,
    status: state,
    name: m.name || m.label || undefined,
    // Run window / cooldown, when the API reports them (names vary by version).
    runWindow: m.runWindow || m.run_window || undefined,
    autoSuspendedAt: m.autoSuspendedAt || m.auto_suspended_at || undefined,
    cooldownUntil: m.cooldownUntil || m.cooldown_until || undefined,
    createdAt: m.createdAt || m.created_at || undefined,
  };
}

// --- Health poller ------------------------------------------------------------
// Every 60s: ping each enabled worker's /health, update its status, RAM and
// last_seen, and mark deployments on a paused/offline worker as Paused
// (never deleted — they come back when the worker wakes).
async function pingWorker(worker) {
  try {
    const health = await workerHealth(worker);
    const apps = Array.isArray(health.apps) ? health.apps.length : Number(health.apps) || runningCount(worker.id);
    const used = Number.isInteger(health.ramUsedMb) ? health.ramUsedMb : usedRamFromDeployments(worker.id);
    // Store the machine's REAL total RAM too (from its /health) — the Total
    // RAM typed in Admin is only a fallback until the first Ping.
    const total = Number.isInteger(health.ramTotalMb) ? health.ramTotalMb : null;
    db.prepare(
      "UPDATE workers SET status = 'online', used_ram_mb = ?, total_ram_mb = COALESCE(?, total_ram_mb), active_apps = ?, last_seen_at = datetime('now') WHERE id = ?"
    ).run(used, total, apps, worker.id);
    // Worker is back: Paused deployments become Stopped so the user can start them.
    db.prepare("UPDATE deployments SET status = 'Stopped' WHERE worker_id = ? AND status = 'Paused'").run(worker.id);
    return { ok: true, health };
  } catch (e) {
    console.error('[workers] ping failed:', worker.name, worker.base_url, e.message, 'cause:', e.cause && (e.cause.code || e.cause.name || e.cause.message));
    db.prepare("UPDATE workers SET status = 'offline' WHERE id = ?").run(worker.id);
    db.prepare("UPDATE deployments SET status = 'Paused' WHERE worker_id = ? AND status = 'Running'").run(worker.id);
    return { ok: false, error: e.message };
  }
}

async function pingAllWorkers() {
  const workers = db.prepare('SELECT * FROM workers WHERE enabled = 1').all();
  for (const w of workers) {
    try { await pingWorker(w); } catch (_e) { /* next worker */ }
  }
}

module.exports = {
  maskSecret, publicWorker, listWorkers, getWorker, getWorkerPublic,
  usedRamFromDeployments, runningCount,
  callWorker, workerHealth, pickWorker, deployToWorker,
  controlDeployment, getDeploymentLogs, getDeploymentStatus, sendCommand,
  pingWorker, pingAllWorkers, getInstaBoxStatus,
};
