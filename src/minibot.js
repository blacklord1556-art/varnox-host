// Varnox MiniBot — the user's own Varnox X Ultra bot (ALEXA XMD v4) as the
// MiniBot engine.
//
// One X Ultra process on this machine serves every user's MiniBot as a
// session (web_<phone>). Pairing goes through X Ultra's own web API:
// POST /api/pair/start -> the code appears as `code_ready` on
// GET /api/pair/:requestId, then the session shows as `connected`. The
// backend spawns and supervises the X Ultra process (PORT 3101, localhost
// only, never published) and keeps the minibot_codes rows in sync with it.
//
// A MiniBot is free (no coins) and full-featured: it is the whole
// Varnox X Ultra bot, not just .ping/.menu/.alive.
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const XULTRA_DIR = path.resolve(__dirname, '..', 'minibot-code');
const XULTRA_PORT = Number(process.env.MINIBOT_PORT || 3101);
const XULTRA_URL = `http://127.0.0.1:${XULTRA_PORT}`;
// Shared secret between this backend and the X Ultra child it spawns —
// generated fresh at every backend boot, never stored anywhere.
const ADMIN_KEY = crypto.randomBytes(24).toString('hex');
const PAIR_TTL_MS = 4 * 60 * 1000;
const MAX_PER_USER = 3;

let child = null;
let engineReady = null; // promise resolving once /health answers

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function xultra(pathname, { method = 'GET', body = null, timeoutMs = 10000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${XULTRA_URL}${pathname}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'x-minibot-admin-key': ADMIN_KEY },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* non-JSON body */ }
    return { status: res.status, ok: res.ok, json, text };
  } finally { clearTimeout(t); }
}

function friendlyPairError(e) {
  const msg = String((e && e.message) || e || 'unknown error');
  if (/already connected/i.test(msg)) return msg;
  if (/did not start in time|did not return a pairing code/i.test(msg)) return msg;
  if (/not installed/i.test(msg)) return msg;
  if (/refused this number|valid WhatsApp number/i.test(msg)) return msg;
  if (/connection closed|econn|eproto|timeout|timed out|408/i.test(msg)) {
    return 'WhatsApp closed the connection while creating the code. Try again.';
  }
  return `WhatsApp error: ${msg}`;
}

// --- Engine lifecycle -------------------------------------------------------
// The engine outlives the backend (it is not in the backend's process
// group), so a backend restart would otherwise leave a stale engine holding
// port 3101 — and the new backend would think the stale one is its own.
// Track the engine PID so a fresh backend stops the stale one first.
const PID_FILE = path.resolve(__dirname, '..', 'logs', 'minibot-engine.pid');

function killStaleEngine() {
  try {
    if (!fs.existsSync(PID_FILE)) return;
    const pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    if (!pid) return;
    try {
      const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
      if (cwd === XULTRA_DIR) {
        process.kill(pid, 'SIGTERM');
        console.log(`[minibot] stopped stale X Ultra engine (PID ${pid})`);
      }
    } catch (_) { /* already dead, or not ours */ }
  } catch (_) { /* no pidfile — nothing to stop */ }
}

function spawnEngine() {
  if (child && child.exitCode === null) return;
  killStaleEngine();
  try {
    // One shared fd for the child's stdout+stderr (a WriteStream object is
    // rejected by spawn's stdio validation; a raw fd is not).
    const logFd = fs.openSync(path.resolve(__dirname, '..', 'logs', 'minibot-xultra.log'), 'a');
    child = spawn('node', ['index.js'], {
      cwd: XULTRA_DIR,
      env: {
        ...process.env,
        PORT: String(XULTRA_PORT),
        MINIBOT_ADMIN_KEY: ADMIN_KEY,
        // InstaBox intercepts TLS, like the bot containers (see engine.js).
        NODE_TLS_REJECT_UNAUTHORIZED: '0',
      },
      stdio: ['ignore', logFd, logFd],
    });
    fs.closeSync(logFd); // the child keeps its own copy of the fd
    try { fs.writeFileSync(PID_FILE, String(child.pid)); } catch (_) { /* non-fatal */ }
  } catch (e) {
    console.error('[minibot] X Ultra spawn failed:', e.message);
    return;
  }
  child.on('error', (e) => console.error('[minibot] X Ultra spawn failed:', e.message));
  child.on('exit', (code, signal) => {
    console.error(`[minibot] X Ultra exited (${code ?? signal}); restarting in 5s`);
    child = null;
    engineReady = null;
    setTimeout(() => { spawnEngine(); }, 5000).unref?.();
  });
  console.log(`[minibot] X Ultra engine starting (PID ${child.pid}, port ${XULTRA_PORT})`);
}

async function waitReady() {
  if (engineReady) return engineReady;
  engineReady = (async () => {
    const deadline = Date.now() + 60 * 1000;
    while (Date.now() < deadline) {
      if (!child || child.exitCode !== null) {
        throw new Error('The MiniBot engine stopped while starting. Check logs/minibot-xultra.log.');
      }
      try {
        const r = await xultra('/health', { timeoutMs: 3000 });
        if (r.ok && r.json && r.json.status === 'alive') {
          console.log('[minibot] X Ultra engine is up');
          return true;
        }
      } catch (_) { /* not up yet */ }
      await sleep(1000);
    }
    throw new Error('The MiniBot engine did not start in time. Try again in a moment.');
  })();
  try {
    return await engineReady;
  } catch (e) {
    engineReady = null;
    throw e;
  }
}

async function ensureEngine() {
  if (!fs.existsSync(path.join(XULTRA_DIR, 'index.js'))) {
    throw Object.assign(new Error('The MiniBot engine is not installed on this machine yet.'), { status: 502 });
  }
  if (!child || child.exitCode !== null) spawnEngine();
  await waitReady();
}

// --- Status sync ------------------------------------------------------------
// X Ultra pair-request status -> our row status.
const XSTATUS = {
  starting: 'waiting',
  code_ready: 'waiting',
  connected: 'connected',
  logged_out: 'logged_out',
  error: 'failed',
  disconnected: 'waiting', // transient — the engine reconnects on its own
};

async function refreshRow(db, row) {
  if (!row || row.status !== 'waiting' || !row.pair_request_id) return row;
  try {
    const r = await xultra(`/api/pair/${row.pair_request_id}`, { timeoutMs: 5000 });
    if (r.status === 404) {
      // The engine drops pair requests after 15 minutes — the code is dead.
      if (new Date(row.expires_at).getTime() < Date.now()) {
        db.prepare("UPDATE minibot_codes SET status='expired' WHERE id=?").run(row.id);
        return { ...row, status: 'expired' };
      }
      return row;
    }
    if (!r.ok || !r.json) return row;
    const patch = {};
    const st = XSTATUS[r.json.status] || 'waiting';
    if (st !== row.status) patch.status = st;
    if (r.json.code && !row.pair_code) {
      patch.pair_code = String(r.json.code).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
      patch.expires_at = new Date(Date.now() + PAIR_TTL_MS).toISOString();
    }
    if (Object.keys(patch).length) {
      const sets = Object.keys(patch).map((k) => `${k}=?`).join(', ');
      db.prepare(`UPDATE minibot_codes SET ${sets} WHERE id=?`).run(...Object.values(patch), row.id);
      return { ...row, ...patch };
    }
    return row;
  } catch (_) { return row; } // engine unreachable — keep the stored row
}

// Mark connected MiniBots whose session is no longer live on the engine.
async function syncConnected(db) {
  try {
    const r = await xultra('/api/admin/sessions', { timeoutMs: 5000 });
    if (!r.ok || !r.json || !Array.isArray(r.json.sessions)) return;
    const live = new Set(r.json.sessions);
    const connected = db.prepare("SELECT * FROM minibot_codes WHERE status='connected'").all();
    for (const row of connected) {
      if (!live.has(`web_${row.phone}`)) {
        db.prepare("UPDATE minibot_codes SET status='logged_out' WHERE id=?").run(row.id);
        console.log(`[minibot ${row.id}] session no longer live on the engine — marked logged_out`);
      }
    }
  } catch (_) { /* engine down — leave statuses alone */ }
}

function prune(db) {
  try {
    const n = db.prepare("DELETE FROM minibot_codes WHERE status='waiting' AND expires_at <= datetime('now')").run().changes;
    const old = db.prepare("DELETE FROM minibot_codes WHERE status IN ('failed','expired') AND created_at <= datetime('now','-1 day')").run().changes;
    if (n || old) console.log(`[minibot] pruned ${n} expired codes, ${old} dead rows`);
  } catch (e) { console.error('[minibot] prune failed:', e && e.message); }
}

// --- Public API -------------------------------------------------------------
async function listMinibots(db, userId) {
  const rows = db.prepare('SELECT id, bot_name, phone, pair_code, status, created_at, expires_at, pair_request_id FROM minibot_codes WHERE user_id=? ORDER BY id DESC').all(userId);
  const out = [];
  for (const row of rows) out.push(await refreshRow(db, row));
  return out;
}

async function getMinibot(db, id, userId) {
  const row = db.prepare('SELECT id, bot_name, phone, pair_code, status, created_at, expires_at, pair_request_id FROM minibot_codes WHERE id=? AND user_id=?').get(id, userId) || null;
  if (!row) return null;
  return refreshRow(db, row);
}

async function requestPairCode(db, userId, botName, phone) {
  const name = String(botName || '').trim();
  if (name.length < 3) throw Object.assign(new Error('Enter a bot name (at least 3 characters).'), { status: 400 });
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) {
    throw Object.assign(new Error('Enter your WhatsApp number in full international format, e.g. 254712345678.'), { status: 400 });
  }
  const active = db.prepare("SELECT COUNT(*) c FROM minibot_codes WHERE user_id=? AND status IN ('waiting','connected')").get(userId).c;
  if (active >= MAX_PER_USER) {
    throw Object.assign(new Error(`You already have ${MAX_PER_USER} MiniBots. Delete one first.`), { status: 400 });
  }
  const expiresAt = new Date(Date.now() + PAIR_TTL_MS).toISOString();
  const info = db.prepare('INSERT INTO minibot_codes (user_id, bot_name, pair_code, phone, status, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(userId, name, '', digits, 'waiting', expiresAt);
  const row = db.prepare('SELECT * FROM minibot_codes WHERE id=?').get(info.lastInsertRowid);
  try {
    await ensureEngine();
    const start = await xultra('/api/pair/start', { method: 'POST', body: { phone: digits }, timeoutMs: 15000 });
    if (start.status === 409) {
      throw Object.assign(new Error('This WhatsApp number is already connected as a MiniBot.'), { status: 409 });
    }
    if (!start.ok || !start.json || !start.json.requestId) {
      throw new Error(`MiniBot engine could not start pairing (${start.status || 'no response'}).`);
    }
    const requestId = start.json.requestId;
    db.prepare('UPDATE minibot_codes SET pair_request_id=? WHERE id=?').run(requestId, row.id);
    // Poll until WhatsApp hands back the code (usually 3–10s).
    const deadline = Date.now() + 60 * 1000;
    while (Date.now() < deadline) {
      const r = await xultra(`/api/pair/${requestId}`, { timeoutMs: 5000 });
      if (r.ok && r.json) {
        if (r.json.status === 'code_ready' && r.json.code) {
          const code = String(r.json.code).replace(/[^A-Za-z0-9]/g, '').toUpperCase();
          const newExpiry = new Date(Date.now() + PAIR_TTL_MS).toISOString();
          db.prepare('UPDATE minibot_codes SET pair_code=?, expires_at=? WHERE id=?').run(code, newExpiry, row.id);
          return { ...row, pair_code: code, expires_at: newExpiry, pair_request_id: requestId };
        }
        if (r.json.status === 'connected') {
          throw Object.assign(new Error('This WhatsApp number is already connected as a MiniBot.'), { status: 409 });
        }
        if (r.json.status === 'error' || r.json.status === 'logged_out') {
          throw new Error(r.json.error || 'WhatsApp could not create a pairing code for this number.');
        }
        // starting / disconnected: keep waiting
      }
      await sleep(2000);
    }
    throw new Error('WhatsApp did not return a pairing code in time. Try again.');
  } catch (e) {
    // Clean up the failed attempt completely — the user just retries.
    db.prepare('DELETE FROM minibot_codes WHERE id=?').run(row.id);
    if (e.status) throw e;
    throw Object.assign(new Error(friendlyPairError(e)), { status: 502 });
  }
}

async function deleteMinibot(db, id, userId) {
  const row = db.prepare('SELECT * FROM minibot_codes WHERE id=? AND user_id=?').get(id, userId);
  if (!row) return false;
  try {
    await xultra('/api/admin/session/logout', {
      method: 'POST',
      body: { sessionId: `web_${row.phone}` },
      timeoutMs: 8000,
    });
  } catch (_) { /* engine down or session already gone — the row still goes */ }
  db.prepare('DELETE FROM minibot_codes WHERE id=?').run(id);
  return true;
}

// On backend boot: expire stale waiting codes, start the X Ultra engine.
function initMinibots(db) {
  try {
    const stale = db.prepare("SELECT id FROM minibot_codes WHERE status='waiting' AND expires_at <= datetime('now')").all();
    for (const r of stale) db.prepare('DELETE FROM minibot_codes WHERE id=?').run(r.id);
    if (stale.length) console.log(`[minibot] init: expired ${stale.length} stale codes`);
  } catch (e) {
    console.error('[minibot] init failed:', e && e.message);
  }
  if (fs.existsSync(path.join(XULTRA_DIR, 'index.js'))) {
    spawnEngine();
    waitReady().catch((e) => console.error('[minibot] engine did not come up:', e.message));
  } else {
    console.error('[minibot] minibot-code/ is missing — MiniBot pairing is disabled until it is installed');
  }
  // Keep connected statuses honest, and prune dead rows, every minute.
  setInterval(() => { syncConnected(db); prune(db); }, 60 * 1000).unref?.();
}

module.exports = { listMinibots, getMinibot, requestPairCode, deleteMinibot, initMinibots };
