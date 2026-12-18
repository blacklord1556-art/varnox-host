// SQLite database — tables, seeds, helpers.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const dbPath = process.env.DATABASE_PATH || './data/varnox.db';
fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  coins INTEGER NOT NULL DEFAULT 3,
  last_claim_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Payment reports — a user pastes their M-Pesa confirmation message when
-- a payment went through but the coins did not land. The report flow
-- verifies it with Safaricom first; only the ones it cannot match
-- automatically stay here for the admin to check.
CREATE TABLE IF NOT EXISTS payment_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  message TEXT NOT NULL,
  mpesa_code TEXT,
  amount_ksh INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  admin_note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS redeem_codes (
  code TEXT PRIMARY KEY,
  coins INTEGER NOT NULL,
  max_uses INTEGER NOT NULL DEFAULT 1,
  uses INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS user_redeems (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  code TEXT NOT NULL,
  coins INTEGER NOT NULL,
  redeemed_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, code)
);
CREATE TABLE IF NOT EXISTS deployments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  bot_id TEXT NOT NULL,
  bot_name TEXT NOT NULL,
  app_name TEXT UNIQUE NOT NULL,
  session_id TEXT NOT NULL,
  prefix TEXT NOT NULL DEFAULT '.',
  owner_number TEXT,
  auto_read_status INTEGER NOT NULL DEFAULT 0,
  auto_view_status INTEGER NOT NULL DEFAULT 0,
  welcome_message INTEGER NOT NULL DEFAULT 1,
  auto_like_status INTEGER NOT NULL DEFAULT 1,
  auto_recording INTEGER NOT NULL DEFAULT 0,
  auto_typing INTEGER NOT NULL DEFAULT 0,
  auto_react INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'Running',
  engine TEXT NOT NULL DEFAULT 'docker',
  container_id TEXT,
  server_id TEXT,
  price_paid_coins INTEGER NOT NULL DEFAULT 30,
  duration_days INTEGER NOT NULL DEFAULT 30,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  last_started_at TEXT
);
CREATE TABLE IF NOT EXISTS bot_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  bot_name TEXT NOT NULL,
  version TEXT NOT NULL,
  description TEXT NOT NULL,
  repo_url TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_whatsapp TEXT NOT NULL,
  session_prefix TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS minibot_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  bot_name TEXT NOT NULL,
  pair_code TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS contact_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS purchase_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  pack_coins INTEGER NOT NULL,
  amount_ksh INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  mpesa_phone TEXT,
  mpesa_ref TEXT,
  mpesa_checkout_id TEXT,
  method TEXT NOT NULL DEFAULT 'mpesa',
  flw_tx_ref TEXT,
  kopo_ref TEXT,
  inta_ref TEXT,
  payalo_ref TEXT,
  jambo_ref TEXT,
  ipay_ref TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Bots catalog — the single source of truth (bots.json was removed).
-- Only bots with a real, configured repo URL are listed here.
CREATE TABLE IF NOT EXISTS coin_packs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  coins INTEGER NOT NULL,
  price_ksh INTEGER NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  popular INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  description TEXT NOT NULL,
  repo_url TEXT NOT NULL,
  session_prefix TEXT NOT NULL DEFAULT '',
  needs_owner_number INTEGER NOT NULL DEFAULT 0,
  has_toggles INTEGER NOT NULL DEFAULT 0,
  price_coins INTEGER NOT NULL DEFAULT 30,
  duration_days INTEGER NOT NULL DEFAULT 30,
  start_command TEXT NOT NULL DEFAULT 'node .',
  memory_mb INTEGER NOT NULL DEFAULT 512,
  run_env TEXT NOT NULL DEFAULT '{}',
  engine TEXT NOT NULL DEFAULT 'docker',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Workers — the many machines behind the one website.
-- A worker is one machine that runs bots (an InstaBox box, a Docker VPS, ...).
-- api_key is the worker's shared secret (WORKER_SECRET on the worker); it is
-- NEVER returned to the frontend in full — the API only returns a mask.
-- The built-in "local" worker is NOT a row here: with no workers configured,
-- deploys run on the central VPS itself (see src/workers.js).
CREATE TABLE IF NOT EXISTS workers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'instabox',
  base_url TEXT NOT NULL,
  api_key TEXT NOT NULL,
  instabox_api_key TEXT,
  machine_id TEXT,
  status TEXT NOT NULL DEFAULT 'unknown',
  total_ram_mb INTEGER NOT NULL DEFAULT 8192,
  used_ram_mb INTEGER NOT NULL DEFAULT 0,
  active_apps INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS coin_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  admin_id INTEGER NOT NULL REFERENCES users(id),
  amount INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// --- Migrations for databases created before these columns/tables existed ---
function hasColumn(table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}
if (!hasColumn('users', 'role')) {
  db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'");
}
if (!hasColumn('users', 'is_admin')) {
  // Back-compat alias: 1 when role = 'admin', 0 otherwise. Kept in sync below.
  db.exec("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0");
}
// Username + sign-up provider (added 2026-12-16, Blacklord signing theme):
// username is nullable so accounts created before this step keep working.
// provider is 'email' for Gmail/password accounts, 'google' or 'github'
// when the user came in through that sign-up button — there is no real
// OAuth backend, the account is still created with Gmail + password.
if (!hasColumn('users', 'username')) {
  db.exec("ALTER TABLE users ADD COLUMN username TEXT");
}
if (!hasColumn('users', 'provider')) {
  db.exec("ALTER TABLE users ADD COLUMN provider TEXT NOT NULL DEFAULT 'email'");
}
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username) WHERE username IS NOT NULL");
// Real OAuth (added 2026-12-16): the provider's user id for the account,
// so an OAuth sign-in can be matched even if the email ever changes.
// OAuth accounts have no usable password — password_hash holds a random
// bcrypt hash that nobody knows, so they can only sign in via OAuth.
if (!hasColumn('users', 'oauth_sub')) {
  db.exec("ALTER TABLE users ADD COLUMN oauth_sub TEXT");
}
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_oauth ON users(provider, oauth_sub) WHERE oauth_sub IS NOT NULL");
if (!hasColumn('redeem_codes', 'note')) {
  // Optional admin note: who the code is for / what it is for.
  db.exec("ALTER TABLE redeem_codes ADD COLUMN note TEXT NOT NULL DEFAULT ''");
}
// Per-bot price / run config (added 2026-12-15): older DBs get these columns
// with the old defaults, so existing bots keep charging 30 coins / 30 days.
if (!hasColumn('bots', 'platform_shim')) {
  // Windows platform shim (added 2026-12-16): 1 = lie to the bot that the
  // platform is Windows. Only for bots that refuse Linux (CypherX). OFF by
  // default: it breaks bots using sharp/native modules (TALKLESS).
  db.exec("ALTER TABLE bots ADD COLUMN platform_shim INTEGER NOT NULL DEFAULT 0");
  db.exec("UPDATE bots SET platform_shim = 1 WHERE id = 'cypherx'");
}
if (!hasColumn('bots', 'platform_label')) {
  // Platform label (added 2026-12-16): text the bot reports as its OS in
  // its own menu (e.g. "Varnox Host"). It only changes what os.platform()
  // returns — process.platform stays 'linux', so native modules (sharp,
  // ffmpeg) that pick their binary from process.platform keep working.
  // Empty = the bot reports the real OS.
  db.exec("ALTER TABLE bots ADD COLUMN platform_label TEXT NOT NULL DEFAULT ''");
}
// Real MiniBot (added 2026-12-16): phone number the code was made for, and
// status — waiting (code issued, not linked yet), connected (paired and
// online), logged_out (WhatsApp logged it out). Old rows get the defaults.
if (!hasColumn('minibot_codes', 'phone')) {
  db.exec("ALTER TABLE minibot_codes ADD COLUMN phone TEXT NOT NULL DEFAULT ''");
}
if (!hasColumn('minibot_codes', 'status')) {
  db.exec("ALTER TABLE minibot_codes ADD COLUMN status TEXT NOT NULL DEFAULT 'waiting'");
}
// MiniBot now runs on the Varnox X Ultra engine (added 2026-12-17): the
// engine's pair-request id for this MiniBot, used to poll its status.
if (!hasColumn('minibot_codes', 'pair_request_id')) {
  db.exec("ALTER TABLE minibot_codes ADD COLUMN pair_request_id TEXT NOT NULL DEFAULT ''");
}
// bot's session ID. Set by the admin in Admin → Bots; empty means no
// pairing button for that bot, except TALKLESS bots, which default to
// the user's own pair site (see publicBot below).
if (!hasColumn('bots', 'pair_site_url')) {
  db.exec("ALTER TABLE bots ADD COLUMN pair_site_url TEXT NOT NULL DEFAULT ''");
}
// Flutterwave payments (added 2026-12-17): which rail an order used, and
// the tx_ref sent to Flutterwave, so the verify/webhook routes can find
// the order and check the payment against it. M-Pesa orders keep method
// 'mpesa' and a NULL flw_tx_ref.
if (!hasColumn('purchase_orders', 'method')) {
  db.exec("ALTER TABLE purchase_orders ADD COLUMN method TEXT NOT NULL DEFAULT 'mpesa'");
}
if (!hasColumn('purchase_orders', 'flw_tx_ref')) {
  db.exec('ALTER TABLE purchase_orders ADD COLUMN flw_tx_ref TEXT');
}
// Kopo Kopo payments (added 2026-12-17): the payment-request location URL
// returned by Kopo Kopo, so the callback/status routes can re-fetch the
// payment from Kopo Kopo and verify it before crediting coins.
if (!hasColumn('purchase_orders', 'kopo_ref')) {
  db.exec('ALTER TABLE purchase_orders ADD COLUMN kopo_ref TEXT');
}
// IntaSend + Payalo payments (added 2026-12-17): inta_ref is the IntaSend
// invoice_id returned by the STK Push; payalo_ref is the Payalo
// gatewayReference. Both let the status/callback routes re-fetch the
// payment from the gateway and verify it before crediting coins.
if (!hasColumn('purchase_orders', 'inta_ref')) {
  db.exec('ALTER TABLE purchase_orders ADD COLUMN inta_ref TEXT');
}
if (!hasColumn('purchase_orders', 'payalo_ref')) {
  db.exec('ALTER TABLE purchase_orders ADD COLUMN payalo_ref TEXT');
}
// JamboPay + iPay payments (added 2026-12-17): jambo_ref is the
// JamboPay merchantReference returned by the checkout request;
// ipay_ref is the iPay sid returned by the initiator call. Both let
// the status/callback routes re-fetch the payment from the gateway
// and verify it before crediting coins.
if (!hasColumn('purchase_orders', 'jambo_ref')) {
  db.exec('ALTER TABLE purchase_orders ADD COLUMN jambo_ref TEXT');
}
if (!hasColumn('purchase_orders', 'ipay_ref')) {
  db.exec('ALTER TABLE purchase_orders ADD COLUMN ipay_ref TEXT');
}
// M-Pesa (Daraja) STK Push (added 2026-12-18): the CheckoutRequestID
// returned by the push, so the callback can find the order. Safaricom's
// callback does NOT echo the AccountReference back (it arrives empty),
// so matching by reference alone never credits a payment.
if (!hasColumn('purchase_orders', 'mpesa_checkout_id')) {
  db.exec('ALTER TABLE purchase_orders ADD COLUMN mpesa_checkout_id TEXT');
}
for (const [col, def] of [
  ['price_coins', "INTEGER NOT NULL DEFAULT 30"],
  ['duration_days', "INTEGER NOT NULL DEFAULT 30"],
  ['start_command', "TEXT NOT NULL DEFAULT 'node .'"],
  ['memory_mb', "INTEGER NOT NULL DEFAULT 512"],
  ['run_env', "TEXT NOT NULL DEFAULT '{}'"],
  ['engine', "TEXT NOT NULL DEFAULT 'docker'"],
]) {
  if (!hasColumn('bots', col)) db.exec(`ALTER TABLE bots ADD COLUMN ${col} ${def}`);
}
for (const [col, def] of [
  ['price_paid_coins', "INTEGER NOT NULL DEFAULT 30"],
  ['duration_days', "INTEGER NOT NULL DEFAULT 30"],
  ['worker_id', "INTEGER"],
  ['worker_name', "TEXT"],
  // Deploy toggles, like Elite (added 2026-12-17): Welcome Message and Auto
  // Like Status default ON, the rest OFF.
  ['welcome_message', "INTEGER NOT NULL DEFAULT 1"],
  ['auto_like_status', "INTEGER NOT NULL DEFAULT 1"],
  ['auto_recording', "INTEGER NOT NULL DEFAULT 0"],
  ['auto_typing', "INTEGER NOT NULL DEFAULT 0"],
  ['auto_react', "INTEGER NOT NULL DEFAULT 0"],
]) {
  if (!hasColumn('deployments', col)) db.exec(`ALTER TABLE deployments ADD COLUMN ${col} ${def}`);
}
// InstaBox API key per worker (added 2026-12-16): optional, stored in the DB,
// never returned in full — only a mask. machine_id is the InstaBox machine
// id (m_…); instabox_api_key is the ibk_… key for that machine.
if (!hasColumn('workers', 'instabox_api_key')) {
  db.exec("ALTER TABLE workers ADD COLUMN instabox_api_key TEXT");
}
// max_uses = 0 means unlimited (column is NOT NULL, so 0 is the sentinel).
// Seeded VARNOX30 uses 1000000, which is effectively unlimited too.
// Keep is_admin in sync with role for any pre-existing rows.
db.exec("UPDATE users SET is_admin = CASE WHEN role = 'admin' THEN 1 ELSE 0 END");

function parseRunEnv(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_e) { return {}; }
}

function publicBot(row) {
  if (!row) return null;
  const fields = ['appName', 'sessionId', 'prefix'];
  if (row.needs_owner_number) fields.push('ownerNumber');
  if (row.has_toggles) fields.push('autoReadStatus', 'autoViewStatus');
  const priceCoins = Number.isInteger(row.price_coins) ? row.price_coins : 30;
  const durationDays = Number.isInteger(row.duration_days) && row.duration_days >= 1 ? row.duration_days : 30;
  const memoryMb = Number.isInteger(row.memory_mb) ? row.memory_mb : 512;
  // Pairing site: the admin-set URL if there is one; TALKLESS bots fall
  // back to the user's own pair site, other bots with no URL get none.
  const pairSiteUrl = (row.pair_site_url || '').trim()
    || (String(row.session_prefix || '').toUpperCase().startsWith('TALKLESS')
        ? 'https://talkless-pair-site.onrender.com/' : '');
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    description: row.description,
    repo: row.repo_url,
    repoUrl: row.repo_url,
    sessionPrefix: row.session_prefix,
    needsOwnerNumber: !!row.needs_owner_number,
    hasToggles: !!row.has_toggles,
    priceCoins,
    price_coins: priceCoins,
    durationDays,
    duration_days: durationDays,
    startCommand: row.start_command || 'node .',
    start_command: row.start_command || 'node .',
    memoryMb,
    memory_mb: memoryMb,
    runEnv: parseRunEnv(row.run_env),
    run_env: row.run_env || '{}',
    engine: row.engine || 'docker',
    platformShim: !!row.platform_shim,
    platform_shim: row.platform_shim ? 1 : 0,
    platformLabel: row.platform_label || '',
    platform_label: row.platform_label || '',
    pairSiteUrl,
    pair_site_url: pairSiteUrl,
    fields,
    createdAt: row.created_at,
  };
}

function getBots() {
  return db.prepare('SELECT * FROM bots ORDER BY name').all().map(publicBot);
}
function getBot(id) {
  return publicBot(db.prepare('SELECT * FROM bots WHERE id = ?').get(id));
}

// --- Coin packs (top-up prices) — the single source of truth for M-Pesa ---
// Packs live in the DB so the admin can change prices from Admin → Top-Up
// Prices without a code change. `saveKsh` is computed, not stored: how much
// cheaper this pack is than buying the same coins via the cheapest pack.
// The default rate is KSh 50 = 30 coins (KSh 1.67/coin), with a small bulk
// discount on the bigger packs.
function publicPack(row) {
  return {
    id: row.id, coins: row.coins, priceKsh: row.price_ksh, price_ksh: row.price_ksh,
    label: row.label || '', popular: !!row.popular, active: !!row.active,
    sortOrder: row.sort_order, sort_order: row.sort_order, createdAt: row.created_at,
  };
}
function getCoinPacks(activeOnly) {
  const rows = db.prepare(
    'SELECT * FROM coin_packs' + (activeOnly ? ' WHERE active = 1' : '') + ' ORDER BY sort_order, coins'
  ).all().map(publicPack);
  // Save vs the most expensive per-coin pack (usually the smallest pack).
  const base = rows.length ? Math.max(...rows.map((p) => p.priceKsh / p.coins)) : 0;
  return rows.map((p) => ({
    ...p,
    saveKsh: base ? Math.max(0, Math.round(base * p.coins - p.priceKsh)) : 0,
    save_ksh: base ? Math.max(0, Math.round(base * p.coins - p.priceKsh)) : 0,
  }));
}
function getCoinPackByCoins(coins) {
  const row = db.prepare('SELECT * FROM coin_packs WHERE coins = ? AND active = 1').get(coins);
  return row ? publicPack(row) : null;
}
// Seed the default packs once (only when the table is empty, so an admin's
// edits are never overwritten by a restart). Old installs that already had
// the hardcoded KSh 100 = 30 coins rate get the new KSh 50 = 30 coins rate
// the first time this code runs with an empty table; a pack that was already
// edited by the admin is left alone.
if (db.prepare('SELECT COUNT(*) c FROM coin_packs').get().c === 0) {
  const seedPacks = [
    [30, 50, 'Deploy 1 bot for 30 days', 0, 1],
    [100, 150, 'Deploy 3 bots for 30 days', 1, 2],
    [200, 300, 'Deploy 6 bots for 30 days', 0, 3],
    [500, 700, 'Deploy 16 bots for 30 days', 0, 4],
  ];
  const ins = db.prepare('INSERT INTO coin_packs (coins, price_ksh, label, popular, sort_order) VALUES (?, ?, ?, ?, ?)');
  for (const p of seedPacks) ins.run(...p);
} else {
  // One-time migration for installs seeded with the old KSh 100 = 30 coins
  // pack and never edited: move it to the new KSh 50 rate. If the admin
  // already changed that pack's price, leave it alone.
  const old = db.prepare('SELECT * FROM coin_packs WHERE coins = 30 AND price_ksh = 100').get();
  if (old) {
    db.prepare('UPDATE coin_packs SET price_ksh = 50 WHERE id = ?').run(old.id);
    db.prepare("UPDATE coin_packs SET price_ksh = 150 WHERE coins = 100 AND price_ksh = 300").run();
    db.prepare("UPDATE coin_packs SET price_ksh = 300 WHERE coins = 200 AND price_ksh = 550").run();
    db.prepare("UPDATE coin_packs SET price_ksh = 700 WHERE coins = 500 AND price_ksh = 1200").run();
  }
}

// Seed the catalog with ONLY the bot that has a real repo.
// Placeholder / TODO bots were removed — the admin adds bots from the Admin section.
db.prepare(
  `INSERT OR IGNORE INTO bots (id, name, version, description, repo_url, session_prefix, needs_owner_number, has_toggles,
    price_coins, duration_days, start_command, memory_mb, run_env, engine)
   VALUES ('elite-pro-v1', 'Elite Pro V1', 'v1.0.0', 'Powerful WhatsApp bot with AI, group management & more',
           'https://github.com/EliteProTech/ELITE-PRO-V1', 'ELITEPRO~', 0, 1,
           30, 30, 'node .', 512, '{}', 'docker')`
).run();

// Seed redeem codes from env, e.g. REDEEM_SEED_CODES=VARNOX30=30,EXTRA10=10
const seed = process.env.REDEEM_SEED_CODES || 'VARNOX30=30';
for (const pair of seed.split(',').map((s) => s.trim()).filter(Boolean)) {
  const [code, coins] = pair.split('=');
  if (code && coins && Number(coins) > 0) {
    db.prepare(
      'INSERT OR IGNORE INTO redeem_codes (code, coins, max_uses) VALUES (?, ?, 1000000)'
    ).run(code.trim().toUpperCase(), Number(coins));
  }
}

module.exports = db;
module.exports.getBots = getBots;
module.exports.getBot = getBot;
module.exports.publicBot = publicBot;
module.exports.getCoinPacks = getCoinPacks;
module.exports.getCoinPackByCoins = getCoinPackByCoins;
module.exports.publicPack = publicPack;
