// Varnox MiniBot — a real lightweight WhatsApp bot, paired with a real
// 8-digit code like EliteProTech's MiniBot.
//
// One Baileys socket per MiniBot, held in this backend process. The auth
// state lives in data/minibot/<id>/ so a paired MiniBot reconnects when the
// backend restarts. Pairing: the user gives their WhatsApp number, WhatsApp
// returns a real 8-digit code (valid ~4 minutes), the user enters it under
// WhatsApp -> Linked Devices -> Link a Device, and the socket connects.
//
// Commands the MiniBot answers: .ping, .menu, .alive. Anything else is
// ignored — it is a mini bot, not a full bot deployment (no coins charged).
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
} = require('@whiskeysockets/baileys');

const DATA_DIR = path.resolve(__dirname, '..', 'data');
const MINIBOT_DIR = path.join(DATA_DIR, 'minibot');
const PAIR_TTL_MS = 4 * 60 * 1000;
const MAX_PER_USER = 3;

// Live sockets: minibot id -> Baileys socket.
const sockets = new Map();

function authDir(id) { return path.join(MINIBOT_DIR, String(id)); }

function friendlyPairError(e) {
  const msg = String((e && e.message) || e || 'unknown error');
  const status = e && e.output && e.output.statusCode;
  const data = e && e.data ? ` ${e.data}` : '';
  if (/bad-request|bad request|not.?found|404/i.test(msg) || status === 404) {
    return 'WhatsApp refused this number — check it is a real WhatsApp number, in full international format (e.g. 254712345678).';
  }
  if (/connection closed|econn|eproto|timeout|timed out|408/i.test(msg) || status === 408) {
    return `WhatsApp closed the connection while creating the code (${status || msg}). Try again.`;
  }
  return `WhatsApp error: ${msg}${status ? ` (code ${status})` : ''}${data}`;
}

// --- Message handling -------------------------------------------------------
function attachMessageHandler(sock, row) {
  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const m of messages) {
      try {
        if (!m.message || m.key.fromMe) continue;
        const jid = m.key.remoteJid || '';
        if (!jid.endsWith('@s.whatsapp.net') && !jid.endsWith('@g.us')) continue;
        // Ignore old messages replayed on reconnect — only answer fresh ones.
        const ts = Number(m.messageTimestamp || 0) * 1000;
        if (ts && Date.now() - ts > 60 * 1000) continue;
        const text = m.message.conversation || m.message.extendedTextMessage?.text || '';
        const body = String(text || '').trim();
        if (!body.startsWith('.')) continue;
        const cmd = body.slice(1).trim().split(/\s+/)[0].toLowerCase();
        let reply = null;
        if (cmd === 'ping') {
          const ms = Math.max(0, Date.now() - ts);
          reply = `🏓 Pong! ${ms}ms`;
        } else if (cmd === 'menu') {
          reply = `🤖 *${row.bot_name}* — Varnox MiniBot\n\n.ping — check speed\n.menu — this list\n.alive — is the bot alive?`;
        } else if (cmd === 'alive') {
          reply = `✅ *${row.bot_name}* is alive and running on Varnox Host.`;
        }
        if (reply) await sock.sendMessage(jid, { text: reply }, { quoted: m });
      } catch (e) {
        console.error('[minibot] message handler error:', e && e.message);
      }
    }
  });
}

// --- Socket lifecycle -------------------------------------------------------
// Connect (or reconnect) one MiniBot. When pairing=true, waits for the
// socket to be ready and requests the real 8-digit code from WhatsApp —
// Baileys 7 only accepts requestPairingCode once the socket is ready (the
// `qr` event fires for an unregistered device); calling it immediately
// after makeWASocket races the connection and fails.
async function connectMinibot(db, row, { pairing = false } = {}) {
  const dir = authDir(row.id);
  fs.mkdirSync(dir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  let version;
  try { version = (await fetchLatestBaileysVersion()).version; } catch (_) { /* non-fatal */ }
  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: 'silent' }),
    browser: ['Varnox MiniBot', 'Chrome', '1.0.0'],
    syncFullHistory: false,
  });
  sockets.set(row.id, sock);
  sock.ev.on('creds.update', saveCreds);
  attachMessageHandler(sock, row);

  let codePromise = null;
  if (pairing) {
    codePromise = new Promise((resolve, reject) => {
      let requested = false;
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) { settled = true; reject(new Error('WhatsApp did not respond in time (no socket ready in 30s). Try again.')); }
      }, 30000);
      timer.unref?.();
      sock.ev.on('connection.update', async (update) => {
        const { qr } = update;
        if (qr && !requested && !settled) {
          requested = true;
          try {
            const raw = await sock.requestPairingCode(row.phone);
            const code = String(raw || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
            if (code.length !== 8) throw new Error(`unexpected pairing code from WhatsApp: ${raw}`);
            settled = true;
            clearTimeout(timer);
            resolve(code);
          } catch (e) {
            console.error(`[minibot ${row.id}] requestPairingCode failed:`, e && e.message);
            if (!settled) { settled = true; clearTimeout(timer); reject(e); }
          }
        }
      });
    });
  }

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'open') {
      console.log(`[minibot ${row.id}] connected (${row.bot_name})`);
      db.prepare("UPDATE minibot_codes SET status='connected' WHERE id=?").run(row.id);
    } else if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      sockets.delete(row.id);
      if (code === DisconnectReason.loggedOut || code === 401 || code === 403) {
        console.log(`[minibot ${row.id}] logged out`);
        db.prepare("UPDATE minibot_codes SET status='logged_out' WHERE id=?").run(row.id);
        return;
      }
      // Dropped connection — reconnect if the MiniBot still exists and is wanted.
      const fresh = db.prepare('SELECT * FROM minibot_codes WHERE id=?').get(row.id);
      if (fresh && (fresh.status === 'connected' || fresh.status === 'waiting')) {
        setTimeout(() => { connectMinibot(db, fresh, { pairing: false }).catch(() => {}); }, 5000);
      }
    }
  });

  if (codePromise) return codePromise;
  return null;
}

function closeSocket(id) {
  const sock = sockets.get(id);
  if (sock) {
    try { sock.end(); } catch (_) { /* already closed */ }
    sockets.delete(id);
  }
}

// --- Public API -------------------------------------------------------------
function listMinibots(db, userId) {
  return db.prepare('SELECT id, bot_name, phone, pair_code, status, created_at, expires_at FROM minibot_codes WHERE user_id=? ORDER BY id DESC').all(userId);
}

function getMinibot(db, id, userId) {
  return db.prepare('SELECT id, bot_name, phone, pair_code, status, created_at, expires_at FROM minibot_codes WHERE id=? AND user_id=?').get(id, userId) || null;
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
    const code = await connectMinibot(db, row, { pairing: true });
    const newExpiry = new Date(Date.now() + PAIR_TTL_MS).toISOString();
    db.prepare('UPDATE minibot_codes SET pair_code=?, expires_at=? WHERE id=?').run(code, newExpiry, row.id);
    return { ...row, pair_code: code, expires_at: newExpiry };
  } catch (e) {
    // Clean up the failed attempt completely — the user just retries.
    closeSocket(row.id);
    try { fs.rmSync(authDir(row.id), { recursive: true, force: true }); } catch (_) {}
    db.prepare('DELETE FROM minibot_codes WHERE id=?').run(row.id);
    throw Object.assign(new Error(friendlyPairError(e)), { status: e.status || 502 });
  }
}

function deleteMinibot(db, id, userId) {
  const row = db.prepare('SELECT * FROM minibot_codes WHERE id=? AND user_id=?').get(id, userId);
  if (!row) return false;
  closeSocket(id);
  try { fs.rmSync(authDir(id), { recursive: true, force: true }); } catch (_) {}
  db.prepare('DELETE FROM minibot_codes WHERE id=?').run(id);
  return true;
}

// On backend boot: expire stale waiting codes, reconnect paired MiniBots.
function initMinibots(db) {
  try {
    const stale = db.prepare("SELECT id FROM minibot_codes WHERE status='waiting' AND expires_at <= datetime('now')").all();
    for (const r of stale) {
      closeSocket(r.id);
      try { fs.rmSync(authDir(r.id), { recursive: true, force: true }); } catch (_) {}
      db.prepare('DELETE FROM minibot_codes WHERE id=?').run(r.id);
    }
    const connected = db.prepare("SELECT * FROM minibot_codes WHERE status='connected'").all();
    for (const row of connected) {
      connectMinibot(db, row, { pairing: false }).catch((e) => {
        console.error(`[minibot ${row.id}] reconnect failed:`, e && e.message);
      });
    }
    if (stale.length || connected.length) {
      console.log(`[minibot] init: expired ${stale.length} stale codes, reconnecting ${connected.length} paired MiniBots`);
    }
  } catch (e) {
    console.error('[minibot] init failed:', e && e.message);
  }
  // Prune expired waiting codes every 30s.
  setInterval(() => {
    try {
      const stale = db.prepare("SELECT id FROM minibot_codes WHERE status='waiting' AND expires_at <= datetime('now')").all();
      for (const r of stale) {
        closeSocket(r.id);
        try { fs.rmSync(authDir(r.id), { recursive: true, force: true }); } catch (_) {}
        db.prepare('DELETE FROM minibot_codes WHERE id=?').run(r.id);
        console.log(`[minibot ${r.id}] pairing code expired`);
      }
    } catch (e) { console.error('[minibot] prune failed:', e && e.message); }
  }, 30 * 1000).unref?.();
}

module.exports = { listMinibots, getMinibot, requestPairCode, deleteMinibot, initMinibots };
