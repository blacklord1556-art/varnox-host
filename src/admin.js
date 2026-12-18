// Admin API — all routes are behind authMiddleware + requireAdmin (see server.js).
// Bots, users & coins, redeem codes, deployments overview.
const express = require('express');
const db = require('./db');
const { getBots, getBot, publicBot } = db;
const engine = require('./engine');
const workers = require('./workers');

const router = express.Router();

const GITHUB_REPO_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/;
function validRepoUrl(url) {
  return typeof url === 'string' && GITHUB_REPO_RE.test(url.trim());
}
function slugify(name) {
  return String(name || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'bot';
}
// Pairing site URL (per bot): optional, must be a full https:// URL when
// given. Empty means no pairing button for that bot (except TALKLESS bots,
// which fall back to the user's own pair site — see src/db.js publicBot).
function validatePairSiteUrl(input, existing) {
  const hasKey = input.pairSiteUrl != null || input.pair_site_url != null;
  const raw = input.pairSiteUrl != null ? input.pairSiteUrl : input.pair_site_url;
  // Present (even empty) = the admin set it — empty clears the URL.
  // Absent = keep what the bot already has (e.g. an old client / edit form
  // that does not send the field).
  const url = hasKey ? String(raw || '').trim() : (existing ? (existing.pairSiteUrl || '') : '');
  if (url && !/^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/.*)?$/.test(url)) {
    throw new Error('Pairing site URL must be a full https:// link, e.g. https://talkless-pair-site.onrender.com/');
  }
  if (url.length > 200) throw new Error('Pairing site URL must be 200 characters or less.');
  return url;
}
// --- Per-bot price / run config validation ---
function parseRunEnv(input) {
  if (input == null || input === '') return {};
  if (typeof input === 'object' && !Array.isArray(input)) return input;
  const text = String(input).trim();
  if (!text) return {};
  // JSON first: {"PREFIX":".","FOO":"bar"}
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('run_env JSON must be an object');
      return parsed;
    } catch (e) { throw new Error('Extra env vars must be valid JSON, e.g. {"PREFIX":"."} — ' + e.message); }
  }
  // Otherwise key=value lines, one per line.
  const out = {};
  for (const line of text.split(/\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) throw new Error(`Extra env vars: line "${t}" is not KEY=value`);
    const key = t.slice(0, eq).trim();
    if (!/^[A-Z0-9_]+$/.test(key)) throw new Error(`Extra env vars: "${key}" is not a valid env name (A-Z, 0-9, _)`);
    out[key] = t.slice(eq + 1).trim();
  }
  return out;
}
function validateBotRun(input, existing) {
  const out = {};
  const price = input.priceCoins != null ? input.priceCoins : input.price_coins;
  out.priceCoins = price != null && price !== '' ? Number(price) : (existing ? existing.priceCoins : 30);
  if (!Number.isInteger(out.priceCoins) || out.priceCoins < 0) throw new Error('Price must be a whole number of coins, 0 or more (0 = free).');
  const dur = input.durationDays != null ? input.durationDays : input.duration_days;
  out.durationDays = dur != null && dur !== '' ? Number(dur) : (existing ? existing.durationDays : 30);
  if (!Number.isInteger(out.durationDays) || out.durationDays < 1) throw new Error('Duration must be a whole number of days, 1 or more.');
  const cmd = input.startCommand != null ? input.startCommand : input.start_command;
  out.startCommand = cmd != null && String(cmd).trim() ? String(cmd).trim() : (existing ? existing.startCommand : 'node .');
  if (out.startCommand.length > 200) throw new Error('Start command must be 200 characters or less.');
  if (!/^[a-zA-Z0-9 _\.\/\-\$\{\}]+$/.test(out.startCommand)) throw new Error('Start command may only contain letters, numbers, spaces, . / - _ $ { } (e.g. "node ." or "npm start").');
  const mem = input.memoryMb != null ? input.memoryMb : input.memory_mb;
  out.memoryMb = mem != null && mem !== '' ? Number(mem) : (existing ? existing.memoryMb : 512);
  if (!Number.isInteger(out.memoryMb) || out.memoryMb < 128 || out.memoryMb > 2048) throw new Error('Memory must be a whole number of MB between 128 and 2048.');
  const envRaw = input.runEnv != null ? input.runEnv : input.run_env;
  out.runEnv = parseRunEnv(envRaw == null ? (existing ? existing.runEnv : {}) : envRaw);
  const shimRaw = input.platformShim != null ? input.platformShim : input.platform_shim;
  out.platformShim = shimRaw != null && shimRaw !== '' ? !!shimRaw : (existing ? !!existing.platformShim : false);
  const labelRaw = input.platformLabel != null ? input.platformLabel : input.platform_label;
  out.platformLabel = labelRaw != null && String(labelRaw).trim()
    ? String(labelRaw).trim().slice(0, 40)
    : (existing ? (existing.platformLabel || '') : '');
  if (out.platformLabel && !/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/.test(out.platformLabel)) throw new Error('Platform label may only contain letters, numbers, spaces, . - _ (e.g. "Varnox Host").');
  const eng = input.engine != null ? String(input.engine).trim().toLowerCase() : (existing ? existing.engine : 'docker');
  if (eng !== 'docker' && eng !== 'pterodactyl') throw new Error('Engine must be "docker" or "pterodactyl".');
  out.engine = eng;
  return out;
}
function publicUser(row, activeApps) {
  return {
    id: row.id, email: row.email, coins: row.coins,
    role: row.role || 'user', is_admin: row.role === 'admin' ? 1 : 0,
    createdAt: row.created_at, activeApps: activeApps != null ? activeApps : undefined,
  };
}
function activeCountFor(botId) {
  return db.prepare(
    "SELECT COUNT(*) c FROM deployments WHERE bot_id = ? AND status IN ('Running', 'Deploying', 'Stopped')"
  ).get(botId).c;
}

// --- Overview ---
router.get('/overview', (req, res) => {
  const users = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  const bots = db.prepare('SELECT COUNT(*) c FROM bots').get().c;
  const active = db.prepare("SELECT COUNT(*) c FROM deployments WHERE status = 'Running'").get().c;
  const totalDeployments = db.prepare('SELECT COUNT(*) c FROM deployments').get().c;
  const coins = db.prepare('SELECT COALESCE(SUM(coins), 0) total FROM users').get().total;
  const pendingBots = db.prepare("SELECT COUNT(*) c FROM bot_submissions WHERE status = 'pending'").get().c;
  res.json({ users, bots, activeDeployments: active, totalDeployments, coinsInCirculation: coins, pendingBotSubmissions: pendingBots });
});

// --- Users & coins ---
router.get('/users', (req, res) => {
  const q = (req.query.search || '').trim().toLowerCase();
  let rows = db.prepare('SELECT * FROM users ORDER BY created_at DESC').all();
  if (q) rows = rows.filter((r) => r.email.toLowerCase().includes(q));
  const users = rows.map((r) => {
    const active = db.prepare("SELECT COUNT(*) c FROM deployments WHERE user_id = ? AND status = 'Running'").get(r.id).c;
    return publicUser(r, active);
  });
  res.json({ users });
});

router.get('/users/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'User not found.' });
  const active = db.prepare("SELECT COUNT(*) c FROM deployments WHERE user_id = ? AND status = 'Running'").get(row.id).c;
  const txns = db.prepare(
    `SELECT ct.*, u.email AS user_email, a.email AS admin_email
     FROM coin_transactions ct
     JOIN users u ON u.id = ct.user_id
     JOIN users a ON a.id = ct.admin_id
     WHERE ct.user_id = ? ORDER BY ct.created_at DESC LIMIT 20`
  ).all(row.id);
  res.json({ user: publicUser(row, active), transactions: txns });
});

router.get('/coins/transactions', (req, res) => {
  const txns = db.prepare(
    `SELECT ct.*, u.email AS user_email, a.email AS admin_email
     FROM coin_transactions ct
     JOIN users u ON u.id = ct.user_id
     JOIN users a ON a.id = ct.admin_id
     ORDER BY ct.created_at DESC LIMIT 50`
  ).all();
  res.json({ transactions: txns });
});

router.post('/users/:id/coins', (req, res) => {
  const { amount, reason } = req.body || {};
  if (!Number.isInteger(amount) || amount === 0) {
    return res.status(400).json({ error: 'Amount must be a non-zero whole number of coins (positive to give, negative to take).' });
  }
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found.' });
  if (target.coins + amount < 0) {
    return res.status(400).json({ error: `That would take ${target.email} below 0 coins (balance: ${target.coins}).` });
  }
  const note = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 200) : 'Admin adjustment';
  db.transaction(() => {
    db.prepare('UPDATE users SET coins = coins + ? WHERE id = ?').run(amount, target.id);
    db.prepare('INSERT INTO coin_transactions (user_id, admin_id, amount, reason) VALUES (?, ?, ?, ?)')
      .run(target.id, req.user.id, amount, note);
  })();
  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(target.id);
  res.json({ user: publicUser(updated), given: amount, reason: note, admin: req.user.email });
});

// --- Redeem codes ---
// maxUses: a positive integer, or 0 / omitted-with-unlimited = unlimited.
// note: optional, e.g. who the code is for. Code is auto-generated (VARNOX-XXXX)
// when left blank.
router.get('/coins/redeem-codes', (req, res) => {
  const rows = db.prepare(
    'SELECT code, coins, max_uses AS maxUses, uses, active, note, created_at AS createdAt FROM redeem_codes ORDER BY created_at DESC'
  ).all();
  res.json({
    codes: rows.map((r) => ({ ...r, unlimited: r.maxUses === 0, remaining: r.maxUses === 0 ? null : Math.max(0, r.maxUses - r.uses) })),
  });
});

// Who redeemed each code, and when — all redemptions, newest first.
router.get('/coins/redemptions', (req, res) => {
  const code = (req.query.code || '').trim().toUpperCase();
  const rows = code
    ? db.prepare(
        `SELECT ur.code, ur.coins, ur.redeemed_at AS redeemedAt, u.email AS userEmail, u.id AS userId
         FROM user_redeems ur JOIN users u ON u.id = ur.user_id
         WHERE ur.code = ? ORDER BY ur.redeemed_at DESC`
      ).all(code)
    : db.prepare(
        `SELECT ur.code, ur.coins, ur.redeemed_at AS redeemedAt, u.email AS userEmail, u.id AS userId
         FROM user_redeems ur JOIN users u ON u.id = ur.user_id
         ORDER BY ur.redeemed_at DESC LIMIT 100`
      ).all();
  res.json({ redemptions: rows });
});

// Payment reports — users paste an M-Pesa message when a payment went
// through but the coins did not land. List them (newest first), credit the
// coins by hand, or reject. Crediting uses the same rate as top-ups
// (0.6 coins per KSh — KSh 50 = 30 coins).
router.get('/coins/payment-reports', (req, res) => {
  const rows = db.prepare(
    `SELECT r.id, r.user_id AS userId, r.message, r.mpesa_code AS mpesaCode,
            r.amount_ksh AS amountKsh, r.status, r.admin_note AS adminNote,
            r.created_at AS createdAt, u.email AS userEmail,
            u.username AS userName, u.coins AS userCoins
     FROM payment_reports r JOIN users u ON u.id = r.user_id
     ORDER BY r.created_at DESC LIMIT 50`
  ).all();
  res.json({ reports: rows });
});

router.post('/coins/payment-reports/:id/credit', (req, res) => {
  const report = db.prepare('SELECT * FROM payment_reports WHERE id = ?').get(req.params.id);
  if (!report) return res.status(404).json({ error: 'Report not found.' });
  if (report.status !== 'pending') return res.status(400).json({ error: 'Report already ' + report.status + '.' });
  if (!report.amount_ksh || report.amount_ksh < 1) {
    return res.status(400).json({ error: 'This report has no amount — credit the coins from Users & Coins instead.' });
  }
  const coins = Math.floor(report.amount_ksh * 0.6);
  db.transaction(() => {
    db.prepare('UPDATE users SET coins = coins + ? WHERE id = ?').run(coins, report.user_id);
    db.prepare("UPDATE payment_reports SET status = 'resolved', admin_note = ? WHERE id = ?")
      .run('Credited ' + coins + ' coins by admin.', report.id);
  })();
  res.json({ ok: true, coins });
});

router.post('/coins/payment-reports/:id/reject', (req, res) => {
  const report = db.prepare('SELECT * FROM payment_reports WHERE id = ?').get(req.params.id);
  if (!report) return res.status(404).json({ error: 'Report not found.' });
  if (report.status !== 'pending') return res.status(400).json({ error: 'Report already ' + report.status + '.' });
  const note = String((req.body && req.body.note) || '').trim();
  db.prepare("UPDATE payment_reports SET status = 'rejected', admin_note = ? WHERE id = ?")
    .run(note || 'Rejected by admin.', report.id);
  res.json({ ok: true });
});

function generateCode() {
  const crypto = require('crypto');
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1, to avoid confusion
  for (let attempt = 0; attempt < 20; attempt++) {
    let suffix = '';
    for (let i = 0; i < 4; i++) suffix += chars[crypto.randomInt(chars.length)];
    const code = `VARNOX-${suffix}`;
    if (!db.prepare('SELECT code FROM redeem_codes WHERE code = ?').get(code)) return code;
  }
  return `VARNOX-${Date.now().toString(36).toUpperCase()}`;
}

router.post('/coins/redeem-codes', (req, res) => {
  const { code, coins, maxUses, unlimited, note } = req.body || {};
  if (!Number.isInteger(coins) || coins <= 0) return res.status(400).json({ error: 'Coins must be a positive whole number.' });
  let max;
  if (unlimited === true || maxUses === 0 || maxUses === 'unlimited') max = 0;
  else {
    max = maxUses == null ? 1 : maxUses;
    if (!Number.isInteger(max) || max <= 0) return res.status(400).json({ error: 'maxUses must be a positive whole number, or set unlimited.' });
  }
  let clean = typeof code === 'string' ? code.trim().toUpperCase() : '';
  if (!clean) clean = generateCode();
  else if (!/^[A-Z0-9-]{3,32}$/.test(clean)) {
    return res.status(400).json({ error: 'Code must be 3-32 letters/numbers/dashes, or leave it blank to auto-generate one.' });
  }
  if (db.prepare('SELECT code FROM redeem_codes WHERE code = ?').get(clean)) {
    return res.status(409).json({ error: 'That redeem code already exists.' });
  }
  const noteText = typeof note === 'string' ? note.trim().slice(0, 200) : '';
  db.prepare('INSERT INTO redeem_codes (code, coins, max_uses, note) VALUES (?, ?, ?, ?)').run(clean, coins, max, noteText);
  res.status(201).json({ code: clean, coins, maxUses: max, unlimited: max === 0, uses: 0, active: 1, note: noteText });
});

// Create a code for one user ("Give a redeem code"): same as above, but the
// note defaults to the target user's email so the admin can see who it is for.
// Body: { coins, maxUses, unlimited, note?, userId? } — code auto-generated
// unless a code is supplied. Returns the code to copy/share with that user.
router.post('/coins/redeem-codes/for-user', (req, res) => {
  const { coins, maxUses, unlimited, note, userId, code } = req.body || {};
  let target = null;
  if (userId != null) {
    target = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!target) return res.status(404).json({ error: 'User not found.' });
  }
  if (!Number.isInteger(coins) || coins <= 0) return res.status(400).json({ error: 'Coins must be a positive whole number.' });
  let max;
  if (unlimited === true || maxUses === 0 || maxUses === 'unlimited') max = 0;
  else {
    max = maxUses == null ? 1 : maxUses;
    if (!Number.isInteger(max) || max <= 0) return res.status(400).json({ error: 'maxUses must be a positive whole number, or set unlimited.' });
  }
  let clean = typeof code === 'string' ? code.trim().toUpperCase() : '';
  if (!clean) clean = generateCode();
  else if (!/^[A-Z0-9-]{3,32}$/.test(clean)) {
    return res.status(400).json({ error: 'Code must be 3-32 letters/numbers/dashes, or leave it blank to auto-generate one.' });
  }
  if (db.prepare('SELECT code FROM redeem_codes WHERE code = ?').get(clean)) {
    return res.status(409).json({ error: 'That redeem code already exists.' });
  }
  const noteText = typeof note === 'string' && note.trim()
    ? note.trim().slice(0, 200)
    : (target ? `For ${target.email}` : '');
  db.prepare('INSERT INTO redeem_codes (code, coins, max_uses, note) VALUES (?, ?, ?, ?)').run(clean, coins, max, noteText);
  res.status(201).json({
    code: clean, coins, maxUses: max, unlimited: max === 0, uses: 0, active: 1, note: noteText,
    forUser: target ? { id: target.id, email: target.email } : null,
    message: target ? `Share this code with ${target.email}: ${clean}` : `Code created: ${clean}`,
  });
});

// Disable / re-enable a code without deleting it.
router.patch('/coins/redeem-codes/:code', (req, res) => {
  const clean = String(req.params.code || '').trim().toUpperCase();
  const { active } = req.body || {};
  if (active !== 0 && active !== 1 && active !== true && active !== false) {
    return res.status(400).json({ error: 'Send { "active": true } or { "active": false }.' });
  }
  const info = db.prepare('UPDATE redeem_codes SET active = ? WHERE code = ?').run(active ? 1 : 0, clean);
  if (!info.changes) return res.status(404).json({ error: 'Redeem code not found.' });
  res.json({ ok: true, code: clean, active: active ? 1 : 0 });
});

router.delete('/coins/redeem-codes/:code', (req, res) => {
  const clean = String(req.params.code || '').trim().toUpperCase();
  const info = db.prepare('DELETE FROM redeem_codes WHERE code = ?').run(clean);
  if (!info.changes) return res.status(404).json({ error: 'Redeem code not found.' });
  res.json({ ok: true, deleted: clean });
});

// --- Coin packs / top-up prices ---
// The prices users see on Purchase Coins (and the landing page) come from
// the `coin_packs` table, so the admin can change them here — no code
// change, no redeploy. Changing a price applies to new purchases only;
// orders already placed keep the price they were created with.
function validatePack(input, existing) {
  const out = {};
  const coins = input.coins != null ? Number(input.coins) : (existing ? existing.coins : null);
  if (!Number.isInteger(coins) || coins <= 0) throw new Error('Coins must be a positive whole number.');
  out.coins = coins;
  const price = input.priceKsh != null ? input.priceKsh : input.price_ksh;
  out.priceKsh = price != null && price !== '' ? Number(price) : (existing ? existing.priceKsh : null);
  if (!Number.isInteger(out.priceKsh) || out.priceKsh <= 0) throw new Error('Price (KSh) must be a positive whole number.');
  out.label = input.label != null ? String(input.label).trim().slice(0, 100) : (existing ? existing.label : '');
  out.popular = input.popular != null ? !!input.popular : (existing ? !!existing.popular : false);
  out.active = input.active != null ? !!input.active : (existing ? !!existing.active : true);
  const sort = input.sortOrder != null ? input.sortOrder : input.sort_order;
  out.sortOrder = sort != null && sort !== '' ? Number(sort) : (existing ? existing.sortOrder : 0);
  if (!Number.isInteger(out.sortOrder) || out.sortOrder < 0) throw new Error('Order must be a whole number, 0 or more.');
  return out;
}
function publicPackRow(row) {
  return {
    id: row.id, coins: row.coins, priceKsh: row.price_ksh, price_ksh: row.price_ksh,
    label: row.label || '', popular: !!row.popular, active: !!row.active,
    sortOrder: row.sort_order, sort_order: row.sort_order, createdAt: row.created_at,
  };
}
router.get('/coins/packs', (req, res) => {
  const rows = db.prepare('SELECT * FROM coin_packs ORDER BY sort_order, coins').all();
  res.json({ packs: rows.map(publicPackRow) });
});
router.post('/coins/packs', (req, res) => {
  let v;
  try { v = validatePack(req.body || {}, null); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  if (db.prepare('SELECT id FROM coin_packs WHERE coins = ?').get(v.coins)) {
    return res.status(409).json({ error: `A pack with ${v.coins} coins already exists — edit that one instead.` });
  }
  const info = db.prepare(
    'INSERT INTO coin_packs (coins, price_ksh, label, popular, active, sort_order) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(v.coins, v.priceKsh, v.label, v.popular ? 1 : 0, v.active ? 1 : 0, v.sortOrder);
  res.status(201).json({ pack: publicPackRow(db.prepare('SELECT * FROM coin_packs WHERE id = ?').get(info.lastInsertRowid)) });
});
router.put('/coins/packs/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM coin_packs WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Coin pack not found.' });
  let v;
  try { v = validatePack(req.body || {}, publicPackRow(existing)); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  if (v.coins !== existing.coins && db.prepare('SELECT id FROM coin_packs WHERE coins = ?').get(v.coins)) {
    return res.status(409).json({ error: `A pack with ${v.coins} coins already exists.` });
  }
  db.prepare(
    'UPDATE coin_packs SET coins = ?, price_ksh = ?, label = ?, popular = ?, active = ?, sort_order = ? WHERE id = ?'
  ).run(v.coins, v.priceKsh, v.label, v.popular ? 1 : 0, v.active ? 1 : 0, v.sortOrder, req.params.id);
  res.json({ pack: publicPackRow(db.prepare('SELECT * FROM coin_packs WHERE id = ?').get(req.params.id)) });
});
router.delete('/coins/packs/:id', (req, res) => {
  const existing = db.prepare('SELECT * FROM coin_packs WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Coin pack not found.' });
  const count = db.prepare('SELECT COUNT(*) c FROM coin_packs').get().c;
  if (count <= 1) return res.status(409).json({ error: 'Cannot delete the last coin pack — users need at least one way to top up.' });
  db.prepare('DELETE FROM coin_packs WHERE id = ?').run(req.params.id);
  res.json({ ok: true, deleted: Number(req.params.id) });
});

// --- Bots CRUD (single source of truth: the `bots` SQLite table) ---
router.get('/bots', (req, res) => {
  res.json({ bots: getBots() });
});

router.post('/bots', (req, res) => {
  const { name, version, description, repoUrl, sessionPrefix, needsOwnerNumber, hasToggles } = req.body || {};
  if (!name || !version || !description || !repoUrl) {
    return res.status(400).json({ error: 'Name, version, description and repo URL are all required.' });
  }
  if (!validRepoUrl(repoUrl)) {
    return res.status(400).json({ error: 'Repo URL must be a valid GitHub URL, e.g. https://github.com/owner/repo' });
  }
  let run;
  try { run = validateBotRun(req.body || {}, null); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  let pairSiteUrl;
  try { pairSiteUrl = validatePairSiteUrl(req.body || {}, null); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  const id = slugify(name);
  if (getBot(id)) return res.status(409).json({ error: `A bot with the id "${id}" already exists.` });
  db.prepare(
    `INSERT INTO bots (id, name, version, description, repo_url, session_prefix, needs_owner_number, has_toggles,
       price_coins, duration_days, start_command, memory_mb, run_env, engine, platform_shim, platform_label, pair_site_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, String(name).trim(), String(version).trim(), String(description).trim(), repoUrl.trim(),
    String(sessionPrefix || '').trim(), needsOwnerNumber ? 1 : 0, hasToggles ? 1 : 0,
    run.priceCoins, run.durationDays, run.startCommand, run.memoryMb, JSON.stringify(run.runEnv), run.engine, run.platformShim ? 1 : 0, run.platformLabel, pairSiteUrl);
  res.status(201).json({ bot: getBot(id) });
});

router.put('/bots/:id', (req, res) => {
  const existing = getBot(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Bot not found.' });
  const { name, version, description, repoUrl, sessionPrefix, needsOwnerNumber, hasToggles } = req.body || {};
  if (repoUrl !== undefined && !validRepoUrl(repoUrl)) {
    return res.status(400).json({ error: 'Repo URL must be a valid GitHub URL, e.g. https://github.com/owner/repo' });
  }
  // Price/run changes apply to NEW deploys only — existing deployments keep
  // the price_paid_coins / duration_days stored when they were created.
  let run;
  try { run = validateBotRun(req.body || {}, existing); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  let pairSiteUrl;
  try { pairSiteUrl = validatePairSiteUrl(req.body || {}, existing); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  db.prepare(
    `UPDATE bots SET name = ?, version = ?, description = ?, repo_url = ?, session_prefix = ?,
       needs_owner_number = ?, has_toggles = ?,
       price_coins = ?, duration_days = ?, start_command = ?, memory_mb = ?, run_env = ?, engine = ?, platform_shim = ?, platform_label = ?, pair_site_url = ?
     WHERE id = ?`
  ).run(
    name ? String(name).trim() : existing.name,
    version ? String(version).trim() : existing.version,
    description ? String(description).trim() : existing.description,
    repoUrl ? repoUrl.trim() : existing.repoUrl,
    sessionPrefix !== undefined ? String(sessionPrefix).trim() : existing.sessionPrefix,
    needsOwnerNumber !== undefined ? (needsOwnerNumber ? 1 : 0) : (existing.needsOwnerNumber ? 1 : 0),
    hasToggles !== undefined ? (hasToggles ? 1 : 0) : (existing.hasToggles ? 1 : 0),
    run.priceCoins, run.durationDays, run.startCommand, run.memoryMb, JSON.stringify(run.runEnv), run.engine, run.platformShim ? 1 : 0, run.platformLabel, pairSiteUrl,
    req.params.id
  );
  res.json({ bot: getBot(req.params.id) });
});

router.delete('/bots/:id', (req, res) => {
  const existing = getBot(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Bot not found.' });
  const active = activeCountFor(req.params.id);
  if (active > 0) {
    return res.status(409).json({ error: `Cannot delete ${existing.name}: it has ${active} active deployment(s). Stop and delete those apps first.` });
  }
  db.prepare('DELETE FROM bots WHERE id = ?').run(req.params.id);
  res.json({ ok: true, deleted: req.params.id });
});

// --- Workers (one website, many machines) ---
// The secret is NEVER returned to the frontend — only a mask. It is stored
// here so the central backend can call the worker's /deploy etc. with
// `x-worker-secret`. Each worker needs its own secret (WORKER_SECRET on it).
const WORKER_TYPES = ['instabox', 'docker', 'pterodactyl'];
function validateWorker(input, existing) {
  const out = {};
  out.name = input.name != null ? String(input.name).trim().slice(0, 80) : (existing ? existing.name : '');
  if (!out.name) throw new Error('Worker name is required (e.g. "instabox-1").');
  const type = input.type != null ? String(input.type).trim().toLowerCase() : (existing ? existing.type : 'instabox');
  if (!WORKER_TYPES.includes(type)) throw new Error('Worker type must be "instabox", "docker" or "pterodactyl".');
  out.type = type;
  const url = input.baseUrl != null ? input.baseUrl : input.base_url;
  out.baseUrl = url != null ? String(url).trim().replace(/\/$/, '') : (existing ? existing.base_url : '');
  if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?(\/.*)?$/.test(out.baseUrl)) {
    throw new Error('Base URL must be a valid http(s) URL, e.g. https://3001-xxx.instabox.tech or http://127.0.0.1:4000');
  }
  const secret = input.apiKey != null ? input.apiKey : input.api_key;
  out.apiKey = secret != null && String(secret) !== '' ? String(secret) : (existing ? existing.api_key : '');
  if (!out.apiKey || out.apiKey.length < 8) throw new Error('Worker secret is required (at least 8 characters) — it must match WORKER_SECRET on that worker machine.');
  const ram = input.totalRamMb != null ? input.totalRamMb : input.total_ram_mb;
  out.totalRamMb = ram != null && ram !== '' ? Number(ram) : (existing ? existing.total_ram_mb : 8192);
  if (!Number.isInteger(out.totalRamMb) || out.totalRamMb < 512 || out.totalRamMb > 65536) {
    throw new Error('Total RAM must be a whole number of MB between 512 and 65536.');
  }
  out.machineId = input.machineId != null ? input.machineId : input.machine_id;
  out.machineId = out.machineId != null && String(out.machineId).trim() ? String(out.machineId).trim() : (existing ? existing.machine_id : null);
  // InstaBox API key — a DIFFERENT credential from the worker secret above.
  // Worker secret (api_key) = shared secret for Varnox ↔ worker agent
  // (x-worker-secret header). InstaBox API key (ibk_…) = InstaBox account
  // key for that machine, used ONLY to read its real InstaBox status.
  // Optional; blank on edit keeps the current key (same pattern as apiKey).
  const ibk = input.instaboxApiKey != null ? input.instaboxApiKey : input.instabox_api_key;
  if (ibk != null && String(ibk).trim() !== '') {
    out.instaboxApiKey = String(ibk).trim();
    if (!/^ibk_.{10,}$/.test(out.instaboxApiKey)) {
      throw new Error('InstaBox API key must start with "ibk_" and be at least 14 characters long (ibk_ + 10 or more characters).');
    }
  } else {
    out.instaboxApiKey = existing ? (existing.instabox_api_key || null) : null;
  }
  out.enabled = input.enabled != null ? !!input.enabled : (existing ? !!existing.enabled : true);
  return out;
}

router.get('/workers', (req, res) => {
  res.json({ workers: workers.listWorkers() });
});

router.post('/workers', async (req, res) => {
  let v;
  try { v = validateWorker(req.body || {}, null); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  const info = db.prepare(
    `INSERT INTO workers (name, type, base_url, api_key, instabox_api_key, machine_id, total_ram_mb, enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(v.name, v.type, v.baseUrl, v.apiKey, v.instaboxApiKey, v.machineId, v.totalRamMb, v.enabled ? 1 : 0);
  // Auto-ping the new worker right away, so its REAL total/used RAM (from
  // its /health) is stored instead of the typed Total RAM fallback — that is
  // what deploy-time picking uses. A worker that does not answer yet still
  // gets added; Ping it again later.
  try { await workers.pingWorker(workers.getWorker(info.lastInsertRowid)); } catch (_e) { /* stays unknown until Ping */ }
  res.status(201).json({ worker: workers.getWorkerPublic(info.lastInsertRowid) });
});

router.put('/workers/:id', (req, res) => {
  const existing = workers.getWorker(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Worker not found.' });
  let v;
  try { v = validateWorker(req.body || {}, existing); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  db.prepare(
    `UPDATE workers SET name = ?, type = ?, base_url = ?, api_key = ?, instabox_api_key = ?, machine_id = ?,
       total_ram_mb = ?, enabled = ? WHERE id = ?`
  ).run(v.name, v.type, v.baseUrl, v.apiKey, v.instaboxApiKey, v.machineId, v.totalRamMb, v.enabled ? 1 : 0, req.params.id);
  res.json({ worker: workers.getWorkerPublic(req.params.id) });
});

router.delete('/workers/:id', (req, res) => {
  const existing = workers.getWorker(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Worker not found.' });
  const active = db.prepare(
    "SELECT COUNT(*) c FROM deployments WHERE worker_id = ? AND status IN ('Running', 'Deploying', 'Stopped', 'Paused')"
  ).get(req.params.id).c;
  if (active > 0) {
    return res.status(409).json({ error: `Cannot delete worker ${existing.name}: it has ${active} active deployment(s). Stop and delete those apps first, or disable the worker instead.` });
  }
  db.prepare('DELETE FROM workers WHERE id = ?').run(req.params.id);
  res.json({ ok: true, deleted: Number(req.params.id) });
});

router.post('/workers/:id/ping', async (req, res) => {
  const existing = workers.getWorker(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Worker not found.' });
  const result = await workers.pingWorker(existing);
  if (!result.ok) return res.status(502).json({ error: `Worker ${existing.name} did not answer: ${result.error}`, worker: workers.getWorkerPublic(req.params.id) });
  res.json({ ok: true, worker: workers.getWorkerPublic(req.params.id), health: result.health });
});

// --- InstaBox status (read-only) ---
// GET /api/admin/workers/:id/instabox-status
// Uses the worker's stored InstaBox API key + machine ID to ask the InstaBox
// API for that machine's REAL state. Read-only: Varnox never wakes, resumes
// or starts a machine — that is keep-it-alive's job (see docs/MULTI_WORKER.md).
// The key is never logged and never appears in the response or in errors.
router.get('/workers/:id/instabox-status', async (req, res) => {
  const existing = workers.getWorker(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Worker not found.' });
  try {
    const status = await workers.getInstaBoxStatus(existing);
    res.json({ ok: true, worker: workers.getWorkerPublic(req.params.id), instabox: status });
  } catch (e) {
    const code = e.status || 502;
    res.status(code).json({ error: e.message, code: e.code || 'INSTABOX_ERROR' });
  }
});

// --- All deployments ---
router.get('/deployments', (req, res) => {
  const rows = db.prepare(
    `SELECT d.*, u.email AS user_email FROM deployments d
     JOIN users u ON u.id = d.user_id ORDER BY d.created_at DESC`
  ).all();
  res.json({
    deployments: rows.map((r) => ({
      id: r.id, userEmail: r.user_email, botId: r.bot_id, botName: r.bot_name,
      appName: r.app_name, status: r.status, engine: r.engine,
      workerId: r.worker_id != null ? r.worker_id : null,
      workerName: r.worker_name || (r.worker_id ? null : 'local'),
      pricePaidCoins: r.price_paid_coins != null ? r.price_paid_coins : 30,
      durationDays: r.duration_days != null ? r.duration_days : 30,
      createdAt: r.created_at, expiresAt: r.expires_at,
    })),
  });
});

router.post('/deployments/:id/stop', async (req, res) => {
  const row = db.prepare('SELECT * FROM deployments WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Deployment not found.' });
  try { await workers.controlDeployment(row, 'stop'); } catch (e) { return res.status(502).json({ error: `Could not stop the app: ${e.message}` }); }
  db.prepare("UPDATE deployments SET status = 'Stopped' WHERE id = ?").run(row.id);
  res.json({ ok: true, status: 'Stopped' });
});

router.delete('/deployments/:id', async (req, res) => {
  const row = db.prepare('SELECT * FROM deployments WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Deployment not found.' });
  try { await workers.controlDeployment(row, 'remove'); } catch (e) { console.warn('[admin delete] engine cleanup warning:', e.message); }
  db.prepare('DELETE FROM deployments WHERE id = ?').run(row.id);
  res.json({ ok: true });
});

module.exports = router;
