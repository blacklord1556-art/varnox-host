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
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Bots catalog — the single source of truth (bots.json was removed).
-- Only bots with a real, configured repo URL are listed here.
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
