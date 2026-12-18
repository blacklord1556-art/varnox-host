// Varnox Host — real backend.
// Express + SQLite + JWT. Serves the frontend from public/ and the /api.
// Deploy engine: Docker (default) or Pterodactyl (optional) — see src/engine.js.
// Load .env FIRST (before db/auth read their env vars) — see src/loadEnv.js.
require('./loadEnv');
const express = require('express');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcrypt');
const db = require('./db');
const { getBots, getBot, getCoinPacks, getCoinPackByCoins } = db;
const { signToken, authMiddleware, requireAdmin, isGmail, syncAdminRole } = require('./auth');
const engine = require('./engine');
const workers = require('./workers');
const minibot = require('./minibot');
const { initiateStkPush, mpesaConfigured, queryStkPush } = require('./mpesa');
const { flutterwaveConfigured, flutterwaveSecretHash, makeTxRef, createPayment, verifyTransaction } = require('./flutterwave');
const { kopokopoConfigured, initiateStkPush: initiateKopoStkPush, getPaymentRequest } = require('./kopokopo');
const { intasendConfigured, intasendWebhookChallenge, initiateStkPush: initiateIntaStkPush, getInvoice } = require('./intasend');
const { payaloConfigured, callbackKeyValid: payaloCallbackKeyValid, initiateStkPush: initiatePayaloStkPush, getTransactionByGatewayRef } = require('./payalo');
const { jambopayConfigured, createPayment: createJamboPayment, getPayment: getJamboPayment } = require('./jambopay');
const { ipayConfigured, initiateStkPush: initiateIpayStkPush, searchTransaction: searchIpayTransaction, verifySearchHash: verifyIpaySearchHash, orderRef: ipayOrderRef, IPAY_STATUS } = require('./ipay');
const adminRouter = require('./admin');

const app = express();
// Behind a reverse proxy (nginx / Caddy, Variant A or B in proxy/).
// HTTPS is terminated by the proxy, which forwards X-Forwarded-Proto,
// X-Forwarded-For and X-Real-IP — trust the first proxy hop so req.ip
// and req.protocol reflect the real visitor, not the proxy itself.
// The app itself never assumes it is reached directly on :3000.
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));

// Catalog config — the bot catalog itself lives in the `bots` SQLite table
// (see src/db.js); bots.json was removed so there is only one source of truth.
const DEPLOY_COST = 30;
const DEPLOY_DAYS = 30;
const DAILY_CLAIM = 2;
const NEW_USER_COINS = 3;
// Coin packs (top-up prices) live in the `coin_packs` DB table (see
// src/db.js) so the admin can change them from Admin → Top-Up Prices.
// Default rate: KSh 50 = 30 coins. No hardcoded prices here anymore.

const PORT = Number(process.env.PORT || 3000);

function publicUser(row) {
  return { id: row.id, email: row.email, username: row.username || null, provider: row.provider || 'email', coins: row.coins, role: row.role || 'user', is_admin: row.role === 'admin' ? 1 : 0, createdAt: row.created_at };
}
const USERNAME_RE = /^[A-Za-z0-9_-]{3,30}$/;
function publicDeployment(row) {
  return {
    id: row.id, botId: row.bot_id, botName: row.bot_name, appName: row.app_name,
    prefix: row.prefix, ownerNumber: row.owner_number,
    autoReadStatus: !!row.auto_read_status, autoViewStatus: !!row.auto_view_status,
    welcomeMessage: !!row.welcome_message, autoLikeStatus: !!row.auto_like_status,
    autoRecording: !!row.auto_recording, autoTyping: !!row.auto_typing, autoReact: !!row.auto_react,
    status: row.status, engine: row.engine,
    workerId: row.worker_id != null ? row.worker_id : null,
    workerName: row.worker_name || (row.worker_id ? null : 'local'),
    pricePaidCoins: row.price_paid_coins != null ? row.price_paid_coins : 30,
    durationDays: row.duration_days != null ? row.duration_days : 30,
    createdAt: row.created_at, expiresAt: row.expires_at, lastStartedAt: row.last_started_at,
  };
}
function getUserById(id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}
function loadBot(botId) {
  return getBot(botId);
}
const APP_NAME_RE = /^[a-z][a-z0-9-]{2,29}$/;

// --- Health -----------------------------------------------------------------
app.get('/api/health', (_req, res) => {
  const allWorkers = workers.listWorkers();
  res.json({
    ok: true, engine: engine.getEngine(), bots: getBots().length, deployCostCoins: DEPLOY_COST,
    workers: allWorkers.length,
    workersOnline: allWorkers.filter((w) => w.status === 'online').length,
  });
});

// --- Admin (all routes require a logged-in admin) ---------------------------
app.use('/api/admin', authMiddleware, requireAdmin, adminRouter);

// --- Auth: real accounts only. Gmail only, password min 6. No demo login. ---
app.post('/api/auth/register', async (req, res) => {
  const { email, password, username, provider } = req.body || {};
  if (!isGmail(email)) return res.status(400).json({ error: 'Email must end with @gmail.com.' });
  if (!password || password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  const clean = email.trim().toLowerCase();
  const cleanProvider = ['email', 'google', 'github'].includes(provider) ? provider : 'email';
  let cleanUsername = null;
  if (username !== undefined && username !== null && String(username).trim() !== '') {
    cleanUsername = String(username).trim();
    if (!USERNAME_RE.test(cleanUsername)) {
      return res.status(400).json({ error: 'Username must be 3-30 characters (letters, numbers, _ or -).' });
    }
    if (db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(cleanUsername)) {
      return res.status(409).json({ error: 'That username is already taken. Pick another one.' });
    }
  }
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(clean)) {
    return res.status(409).json({ error: 'An account with this Gmail already exists. Please log in.' });
  }
  const hash = await bcrypt.hash(password, 10);
  const info = db.prepare('INSERT INTO users (email, password_hash, coins, username, provider) VALUES (?, ?, ?, ?, ?)').run(clean, hash, NEW_USER_COINS, cleanUsername, cleanProvider);
  const user = syncAdminRole(getUserById(info.lastInsertRowid));
  res.status(201).json({ user: publicUser(user), token: signToken(user) });
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (!isGmail(email)) return res.status(400).json({ error: 'Email must end with @gmail.com.' });
  if (!password) return res.status(400).json({ error: 'Password is required.' });
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email.trim().toLowerCase());
  if (!user) return res.status(401).json({ error: 'No account found for this Gmail. Please register first.' });
  const ok = await bcrypt.compare(password, user.password_hash);
  if (!ok) return res.status(401).json({ error: 'Wrong password.' });
  res.json({ user: publicUser(syncAdminRole(user)), token: signToken(syncAdminRole(user)) });
});

app.get('/api/me', authMiddleware, (req, res) => {
  const user = getUserById(req.user.id);
  if (!user) return res.status(401).json({ error: 'Account not found.' });
  res.json({ user: publicUser(user) });
});

// --- Real Google / GitHub OAuth ----------------------------------------------
// Which providers are configured (client id + secret in .env). The frontend
// uses this to show an honest "not set up yet" message instead of a dead button.
app.get('/api/auth/oauth/config', (_req, res) => {
  const oauth = require('./oauth');
  res.json({ google: oauth.isConfigured('google'), github: oauth.isConfigured('github') });
});

// Start OAuth: 302 to Google/GitHub. Optional ?username= (from the
// Choose-a-Username step on the create-account view) is carried in the
// signed state token so a new account can be created at once.
app.get('/api/auth/:provider', (req, res) => {
  const oauth = require('./oauth');
  const provider = req.params.provider;
  if (!['google', 'github'].includes(provider)) return res.status(404).json({ error: 'Unknown provider.' });
  if (!oauth.isConfigured(provider)) {
    const label = provider === 'google' ? 'Google' : 'GitHub';
    return res.redirect(`${oauth.FRONTEND_URL}/?oauth_error=${encodeURIComponent(`${label} login is not set up yet — the admin needs to add ${provider === 'google' ? 'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET' : 'GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET'} to the backend .env.`)}`);
  }
  const username = req.query.username ? String(req.query.username).trim() : null;
  if (username && !USERNAME_RE.test(username)) {
    return res.redirect(`${oauth.FRONTEND_URL}/?oauth_error=${encodeURIComponent('Username must be 3-30 characters (letters, numbers, _ or -).')}`);
  }
  res.redirect(oauth.authUrl(provider, oauth.makeState(provider, username)));
});

// OAuth callback: provider sends the user back with ?code=&state=.
app.get('/api/auth/:provider/callback', async (req, res) => {
  const oauth = require('./oauth');
  const provider = req.params.provider;
  if (!['google', 'github'].includes(provider)) return res.status(404).json({ error: 'Unknown provider.' });
  const { code, state } = req.query || {};
  try {
    if (!code || !state) throw new Error('Sign-in was cancelled or did not return a code. Please try again.');
    const result = await oauth.handleCallback(provider, String(code), String(state));
    if (result.token) {
      return res.redirect(`${oauth.FRONTEND_URL}/?oauth_token=${result.token}`);
    }
    return res.redirect(
      `${oauth.FRONTEND_URL}/?oauth_pending=${result.pendingToken}&oauth_email=${encodeURIComponent(result.email)}&oauth_provider=${provider}`
    );
  } catch (e) {
    console.error('[oauth] callback failed:', provider, e.message);
    return res.redirect(`${oauth.FRONTEND_URL}/?oauth_error=${encodeURIComponent(e.message || 'Sign-in failed. Please try again.')}`);
  }
});

// Finish an OAuth sign-in that still needs a username: the frontend shows
// Choose a Username after the callback redirected with ?oauth_pending=...
app.post('/api/auth/oauth/complete', async (req, res) => {
  const oauth = require('./oauth');
  const { pendingToken, username } = req.body || {};
  if (!pendingToken || !username) return res.status(400).json({ error: 'Pick a username to finish signing in.' });
  try {
    const result = await oauth.completePending(String(pendingToken), String(username));
    res.status(201).json({ user: publicUser(result.user), token: result.token });
  } catch (e) {
    res.status(400).json({ error: e.message || 'Could not finish signing in.' });
  }
});

// --- Bots + overview ---------------------------------------------------------
app.get('/api/bots', (_req, res) => {
  const bots = getBots();
  res.json({
    bots: bots.map((b) => ({
      id: b.id, name: b.name, version: b.version,
      description: b.description, sessionPrefix: b.sessionPrefix, fields: b.fields,
      priceCoins: b.priceCoins, durationDays: b.durationDays,
      startCommand: b.startCommand, memoryMb: b.memoryMb,
      runEnv: b.runEnv, engine: b.engine,
      pairSiteUrl: b.pairSiteUrl || '', pair_site_url: b.pairSiteUrl || '',
    })),
    deployCostCoins: DEPLOY_COST, deployDays: DEPLOY_DAYS,
  });
});

app.get('/api/overview', authMiddleware, (req, res) => {
  const user = getUserById(req.user.id);
  const active = db.prepare("SELECT COUNT(*) c FROM deployments WHERE user_id = ? AND status = 'Running'").get(user.id).c;
  const total = db.prepare("SELECT COUNT(*) c FROM deployments WHERE user_id = ? AND status != 'Failed'").get(user.id).c;
  const expiring = db.prepare(
    "SELECT COUNT(*) c FROM deployments WHERE user_id = ? AND status = 'Running' AND expires_at <= datetime('now', '+3 days')"
  ).get(user.id).c;
  const canClaim = !user.last_claim_at || (Date.now() - new Date(user.last_claim_at).getTime()) >= 24 * 60 * 60 * 1000;
  res.json({
    user: publicUser(user), activeApps: active, totalDeploys: total,
    expiringSoon: expiring, canClaimDaily: canClaim, deployCostCoins: DEPLOY_COST,
  });
});

// --- Coins --------------------------------------------------------------------
app.post('/api/coins/claim', authMiddleware, (req, res) => {
  const user = getUserById(req.user.id);
  const last = user.last_claim_at ? new Date(user.last_claim_at).getTime() : 0;
  if (Date.now() - last < 24 * 60 * 60 * 1000) {
    return res.status(429).json({ error: 'Daily claim already used. Come back tomorrow.', coins: user.coins });
  }
  db.prepare('UPDATE users SET coins = coins + ?, last_claim_at = datetime(\'now\') WHERE id = ?').run(DAILY_CLAIM, user.id);
  res.json({ coins: getUserById(user.id).coins, claimed: DAILY_CLAIM });
});

app.post('/api/coins/redeem', authMiddleware, (req, res) => {
  const { code } = req.body || {};
  if (!code || typeof code !== 'string') return res.status(400).json({ error: 'Enter a redeem code.' });
  const clean = code.trim().toUpperCase();
  const row = db.prepare('SELECT * FROM redeem_codes WHERE code = ? AND active = 1').get(clean);
  if (!row) return res.status(404).json({ error: 'Invalid redeem code.' });
  // max_uses = 0 means unlimited. Seeded VARNOX30 uses 1000000 (also effectively unlimited).
  if (row.max_uses > 0 && row.uses >= row.max_uses) return res.status(410).json({ error: 'This code has already been fully used.' });
  const already = db.prepare('SELECT id FROM user_redeems WHERE user_id = ? AND code = ?').get(req.user.id, clean);
  if (already) return res.status(409).json({ error: 'You already redeemed this code.' });
  db.transaction(() => {
    db.prepare('UPDATE redeem_codes SET uses = uses + 1 WHERE code = ?').run(clean);
    db.prepare('UPDATE users SET coins = coins + ? WHERE id = ?').run(row.coins, req.user.id);
    db.prepare('INSERT INTO user_redeems (user_id, code, coins) VALUES (?, ?, ?)').run(req.user.id, clean, row.coins);
  })();
  res.json({ coins: getUserById(req.user.id).coins, redeemed: row.coins });
});

app.get('/api/coins/packs', (_req, res) => {
  res.json({ packs: getCoinPacks(true), mpesaConfigured: mpesaConfigured(), flutterwaveConfigured: flutterwaveConfigured(), kopokopoConfigured: kopokopoConfigured(), intasendConfigured: intasendConfigured(), payaloConfigured: payaloConfigured(), jambopayConfigured: jambopayConfigured(), ipayConfigured: ipayConfigured() });
});

// Custom top-up: any amount from KSh 5. Coins at the old pack rate —
// 30 coins per KSh 50 (0.6 coins per KSh), so a deploy still costs KSh 50.
// Fixed packs still work if a client sends packCoins.
const COINS_PER_KSH = 30 / 50;
function resolveTopUp(body) {
  const raw = (body || {}).amountKsh;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const amount = Number(raw);
    if (!Number.isInteger(amount) || amount < 5 || amount > 100000) {
      return { error: 'Enter an amount from KSh 5 to KSh 100,000.' };
    }
    return { coins: Math.floor(amount * COINS_PER_KSH), priceKsh: amount, label: 'Custom top-up' };
  }
  const pack = getCoinPackByCoins(Number((body || {}).packCoins));
  if (!pack) return { error: 'Unknown coin pack.' };
  return pack;
}

app.post('/api/coins/purchase', authMiddleware, async (req, res) => {
  const { packCoins, phone } = req.body || {};
  const pack = resolveTopUp(req.body || {});
  if (pack.error) return res.status(400).json({ error: pack.error });
  if (!phone || !/^(\+?254|0)7\d{8}$/.test(String(phone).trim())) {
    return res.status(400).json({ error: 'Enter a valid M-Pesa number, e.g. 07XXXXXXXX.' });
  }
  const info = db.prepare(
    'INSERT INTO purchase_orders (user_id, pack_coins, amount_ksh, mpesa_phone) VALUES (?, ?, ?, ?)'
  ).run(req.user.id, pack.coins, pack.priceKsh, String(phone).trim());
  try {
    const result = await initiateStkPush({ orderId: info.lastInsertRowid, phone: String(phone).trim(), amountKsh: pack.priceKsh });
    if (result && result.checkoutRequestId) {
      db.prepare('UPDATE purchase_orders SET mpesa_checkout_id = ? WHERE id = ?').run(result.checkoutRequestId, info.lastInsertRowid);
    }
    res.status(201).json({ orderId: info.lastInsertRowid, pack, status: 'pending', mpesa: result });
  } catch (e) {
    res.status(501).json({
      orderId: info.lastInsertRowid, pack, status: 'pending',
      error: e.message,
    });
  }
});

// Daraja callback — Safaricom calls this after STK Push. Credits coins ONLY
// when ResultCode is 0. (Untested without a real Daraja app — see src/mpesa.js.)
app.post('/api/coins/mpesa/callback', (req, res) => {
  try {
    const stk = req.body && req.body.Body && req.body.Body.stkCallback;
    if (!stk) return res.json({ ResultCode: 0, ResultDesc: 'Ignored: not an STK callback' });
    // Safaricom's STK callback does NOT echo the AccountReference back
    // (it arrives empty), so match the order by the CheckoutRequestID
    // stored when the push was sent. Fall back to the reference.
    const checkoutId = String(stk.CheckoutRequestID || '');
    let order = checkoutId ? db.prepare('SELECT * FROM purchase_orders WHERE mpesa_checkout_id = ?').get(checkoutId) : null;
    const ref = String(stk.AccountReference || '');
    if (!order) {
      const refId = Number(ref.replace(/[^0-9]/g, ''));
      if (refId) order = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(refId);
    }
    const orderId = order ? order.id : 0;
    console.log('[MPESA] CALLBACK result=' + stk.ResultCode + ' ref=' + ref + ' order=' + orderId + ' checkout=' + checkoutId + ' merchant=' + (stk.MerchantRequestID || ''));
    if (stk.ResultCode === 0 && order) {
      if (order.status !== 'paid') {
        db.transaction(() => {
          db.prepare("UPDATE purchase_orders SET status = 'paid', mpesa_ref = ? WHERE id = ?")
            .run(String((stk.CallbackMetadata && stk.CallbackMetadata.Item || []).find((i) => i.Name === 'MpesaReceiptNumber')?.Value || ''), orderId);
          db.prepare('UPDATE users SET coins = coins + ? WHERE id = ?').run(order.pack_coins, order.user_id);
        })();
        console.log('[MPESA] CALLBACK CREDITED order=' + orderId + ' coins=' + order.pack_coins + ' user=' + order.user_id);
      } else {
        console.log('[MPESA] CALLBACK SKIP order=' + orderId + ' status=' + order.status);
      }
    } else if (order) {
      db.prepare("UPDATE purchase_orders SET status = 'failed' WHERE id = ?").run(orderId);
      console.log('[MPESA] CALLBACK FAILED order=' + orderId + ' result=' + stk.ResultCode);
    } else {
      console.log('[MPESA] CALLBACK NO-ORDER checkout=' + checkoutId + ' ref=' + ref);
    }
    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (e) {
    console.log('[MPESA] CALLBACK ERROR ' + (e && e.message ? e.message : e));
    res.json({ ResultCode: 0, ResultDesc: 'Accepted with errors' });
  }
});

// "Payment went through but coins didn't come" — the user pastes their
// M-Pesa confirmation SMS. We pull the receipt code (e.g. QK7X8Y9ZAB) and
// the amount out of it, then:
//   1. already credited? (the receipt code sits on a paid order) -> say so.
//   2. a pending order for this user for that amount? -> ask Safaricom
//      (STK Push Query on the stored CheckoutRequestID); ResultCode 0
//      means it really paid, so credit it now.
//   3. otherwise -> save a report for the admin to check by hand.
app.post('/api/coins/mpesa/report', authMiddleware, async (req, res) => {
  const text = String((req.body && req.body.message) || '').trim();
  if (!text) return res.status(400).json({ error: 'Paste your M-Pesa message first.' });
  const codeMatch = text.match(/\b[A-Z0-9]{10}\b/);
  const amountMatch = text.match(/KSh\s*([\d,]+(?:\.\d{1,2})?)/i);
  const code = codeMatch ? codeMatch[0] : null;
  const amountKsh = amountMatch ? Math.round(parseFloat(amountMatch[1].replace(/,/g, ''))) : null;
  if (!code || !amountKsh || amountKsh < 1) {
    return res.status(400).json({ error: 'That does not look like an M-Pesa message — it should start with a code like QK7X8Y9ZAB and show the amount (KSh …). Paste the full message from your phone.' });
  }
  // Already credited? The callback stores the receipt code on the order.
  const credited = db.prepare("SELECT * FROM purchase_orders WHERE mpesa_ref = ? AND status = 'paid'").get(code);
  if (credited) {
    return res.json({ status: 'already_credited', orderId: credited.id, coins: credited.pack_coins, own: credited.user_id === req.user.id });
  }
  // Duplicate report for the same code?
  const dup = db.prepare("SELECT id FROM payment_reports WHERE user_id = ? AND mpesa_code = ? AND status = 'pending'").get(req.user.id, code);
  if (dup) return res.json({ status: 'reported', reportId: dup.id, note: 'Already sent — the admin is checking it.' });
  // A pending order for this user for the same amount?
  const order = db.prepare("SELECT * FROM purchase_orders WHERE user_id = ? AND method = 'mpesa' AND status = 'pending' AND amount_ksh = ? AND mpesa_checkout_id IS NOT NULL ORDER BY id DESC LIMIT 1").get(req.user.id, amountKsh);
  if (order) {
    let q;
    try {
      q = await queryStkPush(order.mpesa_checkout_id);
    } catch (e) {
      db.prepare('INSERT INTO payment_reports (user_id, message, mpesa_code, amount_ksh, status, admin_note) VALUES (?, ?, ?, ?, ?, ?)')
        .run(req.user.id, text, code, amountKsh, 'pending', 'Auto-check failed: ' + e.message);
      console.log('[MPESA] REPORT query-failed order=' + order.id + ' code=' + code);
      return res.json({ status: 'reported', note: 'Could not verify automatically — sent to the admin.' });
    }
    if (String(q.ResultCode) === '0') {
      db.transaction(() => {
        db.prepare("UPDATE purchase_orders SET status = 'paid', mpesa_ref = ? WHERE id = ?").run(code, order.id);
        db.prepare('UPDATE users SET coins = coins + ? WHERE id = ?').run(order.pack_coins, order.user_id);
      })();
      const balance = db.prepare('SELECT coins FROM users WHERE id = ?').get(order.user_id).coins;
      console.log('[MPESA] REPORT CREDITED order=' + order.id + ' code=' + code + ' coins=' + order.pack_coins);
      return res.json({ status: 'credited', orderId: order.id, coins: order.pack_coins, balance });
    }
    // Safaricom says it did not go through — keep the report so the admin
    // can double-check the code in the M-Pesa Business portal.
    const note = 'Auto-check: Safaricom says "' + (q.ResultDesc || '') + '" (ResultCode ' + q.ResultCode + ')';
    const info = db.prepare('INSERT INTO payment_reports (user_id, message, mpesa_code, amount_ksh, status, admin_note) VALUES (?, ?, ?, ?, ?, ?)')
      .run(req.user.id, text, code, amountKsh, 'pending', note);
    console.log('[MPESA] REPORT not-paid order=' + order.id + ' code=' + code + ' result=' + q.ResultCode);
    return res.json({ status: 'not_paid', resultCode: String(q.ResultCode), resultDesc: q.ResultDesc || '', reportId: info.lastInsertRowid });
  }
  // No matching pending order — the admin checks it by hand.
  const info = db.prepare('INSERT INTO payment_reports (user_id, message, mpesa_code, amount_ksh, status, admin_note) VALUES (?, ?, ?, ?, ?, ?)')
    .run(req.user.id, text, code, amountKsh, 'pending', 'No pending order for this amount found.');
  console.log('[MPESA] REPORT no-order code=' + code + ' amount=' + amountKsh);
  return res.json({ status: 'reported', reportId: info.lastInsertRowid });
});

// --- Flutterwave (M-Pesa / card, no Till needed) ---------------------------
// Create a hosted checkout for a pack. The user pays on Flutterwave's page;
// coins move only after server-side verification (see below), never on the
// strength of the redirect alone.
app.post('/api/coins/purchase/flutterwave', authMiddleware, async (req, res) => {
  const { packCoins } = req.body || {};
  const pack = resolveTopUp(req.body || {});
  if (pack.error) return res.status(400).json({ error: pack.error });
  const info = db.prepare(
    "INSERT INTO purchase_orders (user_id, pack_coins, amount_ksh, status, method) VALUES (?, ?, ?, 'pending', 'flutterwave')"
  ).run(req.user.id, pack.coins, pack.priceKsh);
  const orderId = info.lastInsertRowid;
  const txRef = makeTxRef(orderId);
  db.prepare('UPDATE purchase_orders SET flw_tx_ref = ? WHERE id = ?').run(txRef, orderId);
  try {
    const { link } = await createPayment({
      txRef,
      amountKsh: pack.priceKsh,
      email: req.user.email,
      name: req.user.username || undefined,
    });
    res.status(201).json({ orderId, pack, status: 'pending', link, txRef });
  } catch (e) {
    res.status(501).json({
      orderId, pack, status: 'pending',
      error: e.message,
    });
  }
});

// Credit an order from a VERIFIED Flutterwave transaction. Returns
// { ok, already } — already means the order was paid before (double
// verify / double webhook), so the coins are not credited twice.
function creditFlutterwaveOrder(order, tx) {
  if (!tx || tx.status !== 'successful') return { ok: false, reason: 'Payment was not successful.' };
  if (String(tx.tx_ref) !== String(order.flw_tx_ref)) return { ok: false, reason: 'Reference mismatch.' };
  if (String(tx.currency) !== 'KES') return { ok: false, reason: 'Wrong currency.' };
  if (Number(tx.amount) < Number(order.amount_ksh)) return { ok: false, reason: 'Amount paid is less than the pack price.' };
  if (order.status === 'paid') return { ok: true, already: true };
  db.transaction(() => {
    db.prepare("UPDATE purchase_orders SET status = 'paid', mpesa_ref = ? WHERE id = ?")
      .run(String(tx.id || ''), order.id);
    db.prepare('UPDATE users SET coins = coins + ? WHERE id = ?').run(order.pack_coins, order.user_id);
  })();
  return { ok: true };
}

// Verify after the Flutterwave redirect (?status=&tx_ref=&transaction_id=).
// The redirect query is untrusted input — the transaction is re-checked
// with Flutterwave's API before any coins move.
app.get('/api/coins/purchase/flutterwave/verify', authMiddleware, async (req, res) => {
  const { transaction_id: transactionId, tx_ref: txRef } = req.query || {};
  if (!transactionId || !txRef) return res.status(400).json({ error: 'Missing transaction details.' });
  const order = db.prepare("SELECT * FROM purchase_orders WHERE flw_tx_ref = ? AND method = 'flutterwave'").get(String(txRef));
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.user_id !== req.user.id) return res.status(403).json({ error: 'Not your order.' });
  try {
    const tx = await verifyTransaction(transactionId);
    const result = creditFlutterwaveOrder(order, tx);
    if (!result.ok) return res.json({ paid: false, status: tx.status, error: result.reason, orderId: order.id });
    res.json({ paid: true, already: !!result.already, orderId: order.id, coins: getUserById(req.user.id).coins, packCoins: order.pack_coins });
  } catch (e) {
    res.status(502).json({ paid: false, error: e.message, orderId: order.id });
  }
});

// Flutterwave webhook — a hint only. The verif-hash header must match the
// secret hash set in the Flutterwave dashboard, and the transaction is
// still verified with the API before coins move. Always answers 200 so
// Flutterwave stops retrying a good delivery.
app.post('/api/coins/flutterwave/webhook', async (req, res) => {
  try {
    const secretHash = flutterwaveSecretHash();
    if (secretHash && req.headers['verif-hash'] !== secretHash) {
      return res.status(401).json({ error: 'Bad webhook hash.' });
    }
    const data = (req.body && req.body.data) || {};
    const txRef = String(data.tx_ref || '');
    if (!txRef || !data.id) return res.json({ ok: true });
    const order = db.prepare("SELECT * FROM purchase_orders WHERE flw_tx_ref = ? AND method = 'flutterwave'").get(txRef);
    if (!order || order.status === 'paid') return res.json({ ok: true });
    try {
      const tx = await verifyTransaction(data.id);
      creditFlutterwaveOrder(order, tx);
    } catch (_e) { /* verification failed — leave the order pending; the redirect verify can still catch it */ }
    res.json({ ok: true });
  } catch (_e) {
    res.json({ ok: true });
  }
});

// --- Kopo Kopo (M-Pesa STK Push, cheapest M-Pesa rate) ---------------------
// Send an STK Push to the buyer's phone. The buyer enters their M-Pesa PIN;
// Kopo Kopo POSTs the result to the callback below, and the frontend polls
// the status route while the buyer waits.
app.post('/api/coins/purchase/kopokopo', authMiddleware, async (req, res) => {
  const { packCoins, phone, firstName, lastName } = req.body || {};
  const pack = resolveTopUp(req.body || {});
  if (pack.error) return res.status(400).json({ error: pack.error });
  if (!phone || !String(phone).trim()) return res.status(400).json({ error: 'Enter your M-Pesa number first.' });
  const nameBase = (req.user.username || req.user.email.split('@')[0] || 'Varnox').replace(/[^A-Za-z ]/g, ' ').trim();
  const nameParts = nameBase.split(/\s+/).filter(Boolean);
  const info = db.prepare(
    "INSERT INTO purchase_orders (user_id, pack_coins, amount_ksh, status, method, mpesa_phone) VALUES (?, ?, ?, 'pending', 'kopokopo', ?)"
  ).run(req.user.id, pack.coins, pack.priceKsh, String(phone).trim());
  const orderId = info.lastInsertRowid;
  try {
    const { location, id } = await initiateKopoStkPush({
      orderId,
      userId: req.user.id,
      pack,
      phone: String(phone).trim(),
      firstName: (firstName || nameParts[0] || 'Varnox').trim(),
      lastName: (lastName || nameParts.slice(1).join(' ') || 'Customer').trim(),
      email: req.user.email,
    });
    db.prepare('UPDATE purchase_orders SET kopo_ref = ? WHERE id = ?').run(location, orderId);
    res.status(201).json({ orderId, pack, status: 'pending', location, paymentId: id });
  } catch (e) {
    res.status(501).json({ orderId, pack, status: 'pending', error: e.message });
  }
});

// Credit an order from a payment request re-fetched from Kopo Kopo.
// attrs = the request's attributes. Idempotent — a paid order is never
// credited twice, so the callback and the status poll can both run.
function creditKopokopoOrder(order, attrs) {
  if (!attrs || attrs.status !== 'Success') return { ok: false, reason: 'Payment was not successful.' };
  const resource = (attrs.event && attrs.event.resource) || null;
  if (!resource || resource.status !== 'Received') return { ok: false, reason: 'Payment not received.' };
  if (String(resource.currency) !== 'KES') return { ok: false, reason: 'Wrong currency.' };
  if (Number(resource.amount) < Number(order.amount_ksh)) return { ok: false, reason: 'Amount paid is less than the pack price.' };
  const meta = attrs.metadata || {};
  if (meta.reference && String(meta.reference) !== `VARNOX-${order.id}`) return { ok: false, reason: 'Reference mismatch.' };
  if (order.status === 'paid') return { ok: true, already: true };
  db.transaction(() => {
    db.prepare("UPDATE purchase_orders SET status = 'paid', mpesa_ref = ? WHERE id = ?")
      .run(String(resource.reference || ''), order.id);
    db.prepare('UPDATE users SET coins = coins + ? WHERE id = ?').run(order.pack_coins, order.user_id);
  })();
  return { ok: true };
}

// Poll while the buyer waits for (or finishes) the STK prompt. Re-checks
// with Kopo Kopo every time — the callback may not have landed yet.
app.get('/api/coins/purchase/kopokopo/status/:id', authMiddleware, async (req, res) => {
  const order = db.prepare("SELECT * FROM purchase_orders WHERE id = ? AND method = 'kopokopo'").get(Number(req.params.id));
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.user_id !== req.user.id) return res.status(403).json({ error: 'Not your order.' });
  if (order.status === 'paid') return res.json({ paid: true, orderId: order.id, coins: getUserById(req.user.id).coins, packCoins: order.pack_coins });
  if (!order.kopo_ref) return res.json({ paid: false, status: 'pending', orderId: order.id });
  try {
    const attrs = await getPaymentRequest(order.kopo_ref);
    if (attrs.status === 'Failed') {
      db.prepare("UPDATE purchase_orders SET status = 'failed' WHERE id = ?").run(order.id);
      return res.json({ paid: false, status: 'Failed', orderId: order.id });
    }
    const result = creditKopokopoOrder(order, attrs);
    if (!result.ok && attrs.status !== 'Success') return res.json({ paid: false, status: attrs.status, orderId: order.id });
    if (!result.ok) return res.json({ paid: false, status: attrs.status, error: result.reason, orderId: order.id });
    res.json({ paid: true, already: !!result.already, orderId: order.id, coins: getUserById(req.user.id).coins, packCoins: order.pack_coins });
  } catch (e) {
    res.status(502).json({ paid: false, error: e.message, orderId: order.id });
  }
});

// Kopo Kopo callback — the result of an STK Push, posted to the callback_url
// sent in the payment request. The payload is NEVER trusted on its own:
// the payment request is re-fetched from Kopo Kopo and only that verdict
// credits coins. A verification failure answers 502 so Kopo Kopo retries.
app.post('/api/coins/kopokopo/callback', async (req, res) => {
  try {
    const attrs = (req.body && req.body.data && req.body.data.attributes) || null;
    const meta = (attrs && attrs.metadata) || {};
    const ref = String(meta.reference || '');
    const orderId = Number(ref.replace(/[^0-9]/g, ''));
    if (!attrs || !orderId) return res.json({ ok: true });
    const order = db.prepare("SELECT * FROM purchase_orders WHERE id = ? AND method = 'kopokopo'").get(orderId);
    if (!order || order.status === 'paid') return res.json({ ok: true });
    if (attrs.status === 'Failed') {
      db.prepare("UPDATE purchase_orders SET status = 'failed' WHERE id = ?").run(order.id);
      return res.json({ ok: true });
    }
    try {
      const fresh = await getPaymentRequest(order.kopo_ref || (attrs._links && attrs._links.self) || '');
      creditKopokopoOrder(order, fresh);
      res.json({ ok: true });
    } catch (_e) {
      res.status(502).json({ ok: false, error: 'Verification failed — retrying.' });
    }
  } catch (_e) {
    res.json({ ok: true });
  }
});

// --- IntaSend (M-Pesa STK Push) --------------------------------------------
// Send an STK Push to the buyer's phone. The buyer enters their M-Pesa PIN;
// the frontend polls the status route below while the buyer waits.
app.post('/api/coins/purchase/intasend', authMiddleware, async (req, res) => {
  const { packCoins, phone } = req.body || {};
  const pack = resolveTopUp(req.body || {});
  if (pack.error) return res.status(400).json({ error: pack.error });
  if (!phone || !String(phone).trim()) return res.status(400).json({ error: 'Enter your M-Pesa number first.' });
  const info = db.prepare(
    "INSERT INTO purchase_orders (user_id, pack_coins, amount_ksh, status, method, mpesa_phone) VALUES (?, ?, ?, 'pending', 'intasend', ?)"
  ).run(req.user.id, pack.coins, pack.priceKsh, String(phone).trim());
  const orderId = info.lastInsertRowid;
  try {
    const { invoiceId, state } = await initiateIntaStkPush({
      orderId,
      pack,
      phone: String(phone).trim(),
    });
    db.prepare('UPDATE purchase_orders SET inta_ref = ? WHERE id = ?').run(invoiceId, orderId);
    res.status(201).json({ orderId, pack, status: 'pending', invoiceId, state });
  } catch (e) {
    res.status(501).json({ orderId, pack, status: 'pending', error: e.message });
  }
});

// Credit an order from an invoice re-fetched from IntaSend. Idempotent —
// a paid order is never credited twice, so the webhook and the status
// poll can both run. Only COMPLETE fulfils; PARTIAL never does.
function creditIntasendOrder(order, invoice) {
  if (!invoice || invoice.state !== 'COMPLETE') return { ok: false, reason: 'Payment was not complete.' };
  if (invoice.api_ref && String(invoice.api_ref) !== `VARNOX-${order.id}`) return { ok: false, reason: 'Reference mismatch.' };
  if (String(invoice.currency) !== 'KES') return { ok: false, reason: 'Wrong currency.' };
  if (Number(invoice.value) < Number(order.amount_ksh)) return { ok: false, reason: 'Amount paid is less than the pack price.' };
  if (order.status === 'paid') return { ok: true, already: true };
  db.transaction(() => {
    db.prepare("UPDATE purchase_orders SET status = 'paid', mpesa_ref = ? WHERE id = ?")
      .run(String(invoice.mpesa_reference || invoice.provider_ref || ''), order.id);
    db.prepare('UPDATE users SET coins = coins + ? WHERE id = ?').run(order.pack_coins, order.user_id);
  })();
  return { ok: true };
}

// Poll while the buyer waits for (or finishes) the STK prompt. Re-checks
// with IntaSend every time — the webhook may not have landed yet.
app.get('/api/coins/purchase/intasend/status/:id', authMiddleware, async (req, res) => {
  const order = db.prepare("SELECT * FROM purchase_orders WHERE id = ? AND method = 'intasend'").get(Number(req.params.id));
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.user_id !== req.user.id) return res.status(403).json({ error: 'Not your order.' });
  if (order.status === 'paid') return res.json({ paid: true, orderId: order.id, coins: getUserById(req.user.id).coins, packCoins: order.pack_coins });
  if (!order.inta_ref) return res.json({ paid: false, status: 'pending', orderId: order.id });
  try {
    const invoice = await getInvoice(order.inta_ref);
    if (!invoice) return res.json({ paid: false, status: 'pending', error: 'Invoice not found at IntaSend.', orderId: order.id });
    if (invoice.state === 'FAILED' || invoice.state === 'CANCELED') {
      db.prepare("UPDATE purchase_orders SET status = 'failed' WHERE id = ?").run(order.id);
      return res.json({ paid: false, status: invoice.state, error: invoice.failed_reason || 'Payment failed.', orderId: order.id });
    }
    if (invoice.state === 'PARTIAL') {
      return res.json({ paid: false, status: 'PARTIAL', error: 'Only part of the amount was paid — coins are not credited for partial payments.', orderId: order.id });
    }
    const result = creditIntasendOrder(order, invoice);
    if (!result.ok && invoice.state !== 'COMPLETE') return res.json({ paid: false, status: invoice.state, orderId: order.id });
    if (!result.ok) return res.json({ paid: false, status: invoice.state, error: result.reason, orderId: order.id });
    res.json({ paid: true, already: !!result.already, orderId: order.id, coins: getUserById(req.user.id).coins, packCoins: order.pack_coins });
  } catch (e) {
    res.status(502).json({ paid: false, error: e.message, orderId: order.id });
  }
});

// IntaSend webhook — a `collection_event` fires whenever an invoice is
// created or changes state. The payload is NEVER trusted on its own:
// the `challenge` must match the one set in the IntaSend dashboard
// (webhooks are not signed — the challenge is the only proof of origin),
// and the invoice is re-fetched from IntaSend before coins move.
// Always answers 200 so IntaSend stops retrying a good delivery.
app.post('/api/coins/intasend/webhook', async (req, res) => {
  try {
    const body = req.body || {};
    if (body.topic && body.topic !== 'collection_event') return res.json({ ok: true });
    const challenge = intasendWebhookChallenge();
    if (challenge && body.challenge !== challenge) {
      return res.status(401).json({ error: 'Bad webhook challenge.' });
    }
    const invoiceId = String(body.invoice_id || '');
    const apiRef = String(body.api_ref || '');
    if (!invoiceId && !apiRef) return res.json({ ok: true });
    let order = invoiceId
      ? db.prepare("SELECT * FROM purchase_orders WHERE inta_ref = ? AND method = 'intasend'").get(invoiceId)
      : null;
    if (!order && apiRef) {
      const orderId = Number(apiRef.replace(/[^0-9]/g, ''));
      if (orderId) order = db.prepare("SELECT * FROM purchase_orders WHERE id = ? AND method = 'intasend'").get(orderId);
    }
    if (!order || order.status === 'paid') return res.json({ ok: true });
    if (body.state === 'FAILED' || body.state === 'CANCELED') {
      db.prepare("UPDATE purchase_orders SET status = 'failed' WHERE id = ?").run(order.id);
      return res.json({ ok: true });
    }
    if (body.state !== 'COMPLETE') return res.json({ ok: true });
    try {
      const invoice = await getInvoice(order.inta_ref || invoiceId);
      if (invoice) creditIntasendOrder(order, invoice);
    } catch (_e) { /* verification failed — leave the order pending; the status poll can still catch it */ }
    res.json({ ok: true });
  } catch (_e) {
    res.json({ ok: true });
  }
});

// --- Payalo (M-Pesa STK Push, direct pay-in) -------------------------------
// Send an STK Push to the buyer's phone. The buyer enters their M-Pesa PIN;
// Payalo POSTs the result to the callback below, and the frontend polls
// the status route while the buyer waits (at most once every 2 minutes —
// that is Payalo's polling rule).
app.post('/api/coins/purchase/payalo', authMiddleware, async (req, res) => {
  const { packCoins, phone } = req.body || {};
  const pack = resolveTopUp(req.body || {});
  if (pack.error) return res.status(400).json({ error: pack.error });
  if (!phone || !String(phone).trim()) return res.status(400).json({ error: 'Enter your M-Pesa number first.' });
  const nameBase = (req.user.username || req.user.email.split('@')[0] || 'Varnox').replace(/[^A-Za-z ]/g, ' ').trim();
  const nameParts = nameBase.split(/\s+/).filter(Boolean);
  const info = db.prepare(
    "INSERT INTO purchase_orders (user_id, pack_coins, amount_ksh, status, method, mpesa_phone) VALUES (?, ?, ?, 'pending', 'payalo', ?)"
  ).run(req.user.id, pack.coins, pack.priceKsh, String(phone).trim());
  const orderId = info.lastInsertRowid;
  try {
    const { gatewayReference, merchantReference } = await initiatePayaloStkPush({
      orderId,
      userId: req.user.id,
      pack,
      phone: String(phone).trim(),
      firstName: (nameParts[0] || 'Varnox').trim(),
      lastName: (nameParts.slice(1).join(' ') || 'Customer').trim(),
      email: req.user.email,
    });
    db.prepare('UPDATE purchase_orders SET payalo_ref = ? WHERE id = ?').run(gatewayReference, orderId);
    res.status(201).json({ orderId, pack, status: 'pending', gatewayReference, merchantReference });
  } catch (e) {
    res.status(501).json({ orderId, pack, status: 'pending', error: e.message });
  }
});

// Credit an order from a transaction re-fetched from Payalo. Idempotent —
// a paid order is never credited twice, so the callback and the status
// poll can both run. finalAmount can be null even on success, so fall
// back to requestedAmount (per Payalo's docs).
function creditPayaloOrder(order, tx) {
  if (!tx || tx.status !== 'success') return { ok: false, reason: 'Payment was not successful.' };
  if (tx.merchantReference && !String(tx.merchantReference).startsWith(`VARNOX-${order.id}-`)) return { ok: false, reason: 'Reference mismatch.' };
  const amount = tx.finalAmount || tx.requestedAmount;
  if (!amount || String(amount.currency) !== 'KES') return { ok: false, reason: 'Wrong currency.' };
  if (Number(amount.value) < Number(order.amount_ksh)) return { ok: false, reason: 'Amount paid is less than the pack price.' };
  if (order.status === 'paid') return { ok: true, already: true };
  db.transaction(() => {
    db.prepare("UPDATE purchase_orders SET status = 'paid', mpesa_ref = ? WHERE id = ?")
      .run(String(tx.providerReference || ''), order.id);
    db.prepare('UPDATE users SET coins = coins + ? WHERE id = ?').run(order.pack_coins, order.user_id);
  })();
  return { ok: true };
}

// A "failed" with transaction_placement_expired and no completedAt is NOT
// final yet (Payalo had not started the payment) — keep it pending.
function payaloFailedIsFinal(tx) {
  if (!tx || tx.status !== 'failed') return false;
  return !(tx.errorCode === 'transaction_placement_expired' && !tx.completedAt);
}

// Poll while the buyer waits for (or finishes) the STK prompt. Re-checks
// with Payalo every time — the callback is one attempt with no retry, so
// it may never land.
app.get('/api/coins/purchase/payalo/status/:id', authMiddleware, async (req, res) => {
  const order = db.prepare("SELECT * FROM purchase_orders WHERE id = ? AND method = 'payalo'").get(Number(req.params.id));
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.user_id !== req.user.id) return res.status(403).json({ error: 'Not your order.' });
  if (order.status === 'paid') return res.json({ paid: true, orderId: order.id, coins: getUserById(req.user.id).coins, packCoins: order.pack_coins });
  if (!order.payalo_ref) return res.json({ paid: false, status: 'pending', orderId: order.id });
  try {
    const tx = await getTransactionByGatewayRef(order.payalo_ref);
    if (!tx) return res.json({ paid: false, status: 'pending', error: 'Payment not found at Payalo.', orderId: order.id });
    if (payaloFailedIsFinal(tx)) {
      db.prepare("UPDATE purchase_orders SET status = 'failed' WHERE id = ?").run(order.id);
      return res.json({ paid: false, status: 'failed', error: tx.errorMessage || 'Payment failed.', orderId: order.id });
    }
    const result = creditPayaloOrder(order, tx);
    if (!result.ok && tx.status !== 'success') return res.json({ paid: false, status: tx.status, orderId: order.id });
    if (!result.ok) return res.json({ paid: false, status: tx.status, error: result.reason, orderId: order.id });
    res.json({ paid: true, already: !!result.already, orderId: order.id, coins: getUserById(req.user.id).coins, packCoins: order.pack_coins });
  } catch (e) {
    res.status(502).json({ paid: false, error: e.message, orderId: order.id });
  }
});

// Payalo callback — the result of a Direct Pay-In, posted to the resultUrl
// sent in the payment request. The payload is NEVER trusted on its own:
// the X-API-KEY header must match the brand API key (there is no
// signature — the header is the only proof of origin), and the
// transaction is re-fetched from Payalo before coins move. Payalo makes
// one attempt with no retry, so a 2xx is always answered — a failed
// verification cannot be retried, and the status poll is the backstop.
app.post('/api/coins/payalo/callback', async (req, res) => {
  try {
    if (!payaloCallbackKeyValid(req.headers['x-api-key'])) {
      return res.status(401).json({ error: 'Bad API key.' });
    }
    const tx = req.body || {};
    const mref = String(tx.merchantReference || '');
    const orderId = Number(mref.replace(/^VARNOX-/, '').split('-')[0]);
    if (!mref || !orderId) return res.json({ ok: true });
    const order = db.prepare("SELECT * FROM purchase_orders WHERE id = ? AND method = 'payalo'").get(orderId);
    if (!order || order.status === 'paid') return res.json({ ok: true });
    if (payaloFailedIsFinal(tx)) {
      db.prepare("UPDATE purchase_orders SET status = 'failed' WHERE id = ?").run(order.id);
      return res.json({ ok: true });
    }
    if (tx.status !== 'success') return res.json({ ok: true });
    try {
      const fresh = await getTransactionByGatewayRef(tx.gatewayReference || order.payalo_ref);
      if (fresh) creditPayaloOrder(order, fresh);
    } catch (_e) { /* leave pending; the status poll can still catch it */ }
    res.json({ ok: true });
  } catch (_e) {
    res.json({ ok: true });
  }
});

// --- JamboPay (hosted checkout: M-Pesa, Airtel, cards) --------------------
// Create the checkout and hand the buyer its URL. The buyer pays on
// JamboPay's page (picking M-Pesa there triggers the STK prompt on
// their phone); the frontend opens it in a new tab and polls the
// status route below while the buyer pays.
app.post('/api/coins/purchase/jambopay', authMiddleware, async (req, res) => {
  const { packCoins, phone } = req.body || {};
  const pack = resolveTopUp(req.body || {});
  if (pack.error) return res.status(400).json({ error: pack.error });
  if (!phone || !String(phone).trim()) return res.status(400).json({ error: 'Enter your M-Pesa number first.' });
  const info = db.prepare(
    "INSERT INTO purchase_orders (user_id, pack_coins, amount_ksh, status, method, mpesa_phone) VALUES (?, ?, ?, 'pending', 'jambopay', ?)"
  ).run(req.user.id, pack.coins, pack.priceKsh, String(phone).trim());
  const orderId = info.lastInsertRowid;
  try {
    const { checkoutUrl, merchantReference } = await createJamboPayment({
      orderId,
      pack,
      phone: String(phone).trim(),
      email: req.user.email,
    });
    db.prepare('UPDATE purchase_orders SET jambo_ref = ? WHERE id = ?').run(merchantReference, orderId);
    res.status(201).json({ orderId, pack, status: 'pending', checkoutUrl, merchantReference });
  } catch (e) {
    res.status(501).json({ orderId, pack, status: 'pending', error: e.message });
  }
});

// Credit an order from a payment re-fetched from JamboPay. Idempotent —
// a paid order is never credited twice, so the IPN and the status poll
// can both run. Only COMPLETED fulfils.
function creditJamboOrder(order, payment) {
  if (!payment || String(payment.status || '').toUpperCase() !== 'COMPLETED') return { ok: false, reason: 'Payment was not completed.' };
  if (payment.merchantReference && String(payment.merchantReference) !== order.jambo_ref) return { ok: false, reason: 'Reference mismatch.' };
  if (payment.orderId && String(payment.orderId) !== `VARNOX-${order.id}`) return { ok: false, reason: 'Reference mismatch.' };
  if (String(payment.currency) !== 'KES') return { ok: false, reason: 'Wrong currency.' };
  if (Number(payment.amount) < Number(order.amount_ksh)) return { ok: false, reason: 'Amount paid is less than the pack price.' };
  if (order.status === 'paid') return { ok: true, already: true };
  db.transaction(() => {
    db.prepare("UPDATE purchase_orders SET status = 'paid', mpesa_ref = ? WHERE id = ?")
      .run(String(payment.transactionId || ''), order.id);
    db.prepare('UPDATE users SET coins = coins + ? WHERE id = ?').run(order.pack_coins, order.user_id);
  })();
  return { ok: true };
}

function jamboFailedStatus(payment) {
  const s = String((payment && payment.status) || '').toUpperCase();
  return s === 'FAILED' || s === 'CANCELLED' || s === 'EXPIRED';
}

// Poll while the buyer pays on JamboPay's checkout page. Re-checks with
// JamboPay every time — the IPN may not have landed yet.
app.get('/api/coins/purchase/jambopay/status/:id', authMiddleware, async (req, res) => {
  const order = db.prepare("SELECT * FROM purchase_orders WHERE id = ? AND method = 'jambopay'").get(Number(req.params.id));
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.user_id !== req.user.id) return res.status(403).json({ error: 'Not your order.' });
  if (order.status === 'paid') return res.json({ paid: true, orderId: order.id, coins: getUserById(req.user.id).coins, packCoins: order.pack_coins });
  if (!order.jambo_ref) return res.json({ paid: false, status: 'pending', orderId: order.id });
  try {
    const payment = await getJamboPayment(order.jambo_ref);
    if (!payment) return res.json({ paid: false, status: 'pending', error: 'Payment not found at JamboPay.', orderId: order.id });
    if (jamboFailedStatus(payment)) {
      db.prepare("UPDATE purchase_orders SET status = 'failed' WHERE id = ?").run(order.id);
      return res.json({ paid: false, status: payment.status, error: 'Payment failed or was cancelled.', orderId: order.id });
    }
    const result = creditJamboOrder(order, payment);
    if (!result.ok && String(payment.status || '').toUpperCase() !== 'COMPLETED') return res.json({ paid: false, status: payment.status, orderId: order.id });
    if (!result.ok) return res.json({ paid: false, status: payment.status, error: result.reason, orderId: order.id });
    res.json({ paid: true, already: !!result.already, orderId: order.id, coins: getUserById(req.user.id).coins, packCoins: order.pack_coins });
  } catch (e) {
    res.status(502).json({ paid: false, error: e.message, orderId: order.id });
  }
});

// JamboPay IPN — posted when a payment changes state. The payload is
// NEVER trusted on its own: no checksum construction is published for
// it, so the payment is always re-fetched from JamboPay before coins
// move. Always answers 200 so JamboPay stops retrying a good delivery.
app.post('/api/coins/jambopay/ipn', async (req, res) => {
  try {
    const body = req.body || {};
    const mref = String(body.merchantReference || '');
    const orderIdRaw = String(body.orderId || '');
    let order = mref
      ? db.prepare("SELECT * FROM purchase_orders WHERE jambo_ref = ? AND method = 'jambopay'").get(mref)
      : null;
    if (!order && orderIdRaw) {
      const orderId = Number(orderIdRaw.replace(/^VARNOX-/, ''));
      if (orderId) order = db.prepare("SELECT * FROM purchase_orders WHERE id = ? AND method = 'jambopay'").get(orderId);
    }
    if (!order || order.status === 'paid') return res.json({ ok: true });
    if (jamboFailedStatus(body)) {
      db.prepare("UPDATE purchase_orders SET status = 'failed' WHERE id = ?").run(order.id);
      return res.json({ ok: true });
    }
    if (String(body.status || '').toUpperCase() !== 'COMPLETED') return res.json({ ok: true });
    try {
      const payment = await getJamboPayment(order.jambo_ref || mref);
      if (payment) creditJamboOrder(order, payment);
    } catch (_e) { /* verification failed — leave the order pending; the status poll can still catch it */ }
    res.json({ ok: true });
  } catch (_e) {
    res.json({ ok: true });
  }
});

// --- iPay (M-Pesa STK Push) --------------------------------------------------
// Register the transaction with iPay, then send an STK Push to the
// buyer's phone. The buyer enters their M-Pesa PIN; the frontend polls
// the status route below while the buyer waits.
app.post('/api/coins/purchase/ipay', authMiddleware, async (req, res) => {
  const { packCoins, phone } = req.body || {};
  const pack = resolveTopUp(req.body || {});
  if (pack.error) return res.status(400).json({ error: pack.error });
  if (!phone || !String(phone).trim()) return res.status(400).json({ error: 'Enter your M-Pesa number first.' });
  const info = db.prepare(
    "INSERT INTO purchase_orders (user_id, pack_coins, amount_ksh, status, method, mpesa_phone) VALUES (?, ?, ?, 'pending', 'ipay', ?)"
  ).run(req.user.id, pack.coins, pack.priceKsh, String(phone).trim());
  const orderId = info.lastInsertRowid;
  try {
    const { sid, oid } = await initiateIpayStkPush({
      orderId,
      pack,
      phone: String(phone).trim(),
      email: req.user.email,
    });
    db.prepare('UPDATE purchase_orders SET ipay_ref = ? WHERE id = ?').run(sid, orderId);
    res.status(201).json({ orderId, pack, status: 'pending', sid, oid });
  } catch (e) {
    res.status(501).json({ orderId, pack, status: 'pending', error: e.message });
  }
});

// Credit an order from a transaction re-fetched from iPay. Idempotent —
// a paid order is never credited twice, so the callback and the status
// poll can both run. Only a search result with status 1 and reasonCode
// SUCCESS fulfils; the hash iPay returns is checked best-effort (see
// verifySearchHash in src/ipay.js) and a mismatch only warns.
function creditIpayOrder(order, search) {
  if (!search || Number(search.status) !== 1) return { ok: false, reason: 'Payment was not successful.' };
  if (String(search.reasonCode || '') !== 'SUCCESS') return { ok: false, reason: 'Payment was not successful.' };
  const d = search.data || {};
  if (String(d.oid || '') !== ipayOrderRef(order.id)) return { ok: false, reason: 'Reference mismatch.' };
  if (d.payment_mode && String(d.payment_mode) !== 'MPESA') return { ok: false, reason: 'Wrong payment channel.' };
  if (Number(d.transaction_amount) < Number(order.amount_ksh)) return { ok: false, reason: 'Amount paid is less than the pack price.' };
  if (order.status === 'paid') return { ok: true, already: true };
  if (!verifyIpaySearchHash(search)) console.warn(`[ipay] search hash mismatch on order ${order.id} — crediting on the verified search result (oid/amount/mode all match)`);
  db.transaction(() => {
    db.prepare("UPDATE purchase_orders SET status = 'paid', mpesa_ref = ? WHERE id = ?")
      .run(String(d.transaction_code || ''), order.id);
    db.prepare('UPDATE users SET coins = coins + ? WHERE id = ?').run(order.pack_coins, order.user_id);
  })();
  return { ok: true };
}

// Poll while the buyer waits for (or finishes) the STK prompt. Re-checks
// with iPay every time — the callback may not have landed yet. A search
// with no record yet stays pending: the record only appears once the
// customer has paid.
app.get('/api/coins/purchase/ipay/status/:id', authMiddleware, async (req, res) => {
  const order = db.prepare("SELECT * FROM purchase_orders WHERE id = ? AND method = 'ipay'").get(Number(req.params.id));
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.user_id !== req.user.id) return res.status(403).json({ error: 'Not your order.' });
  if (order.status === 'paid') return res.json({ paid: true, orderId: order.id, coins: getUserById(req.user.id).coins, packCoins: order.pack_coins });
  if (!order.ipay_ref) return res.json({ paid: false, status: 'pending', orderId: order.id });
  try {
    const search = await searchIpayTransaction(order.id);
    if (!search) return res.json({ paid: false, status: 'pending', orderId: order.id });
    const result = creditIpayOrder(order, search);
    if (!result.ok && Number(search.status) !== 1) return res.json({ paid: false, status: 'pending', orderId: order.id });
    if (!result.ok) return res.json({ paid: false, status: search.reasonCode || 'pending', error: result.reason, orderId: order.id });
    res.json({ paid: true, already: !!result.already, orderId: order.id, coins: getUserById(req.user.id).coins, packCoins: order.pack_coins });
  } catch (e) {
    res.status(502).json({ paid: false, error: e.message, orderId: order.id });
  }
});

// iPay callback — iPay GETs this URL with the result (crl=0, autopay=1
// in the initiator call). The query is NEVER trusted on its own: a
// success code is re-verified with /transaction/search before coins
// move. Always answers 200. Also accepts POST for robustness — the
// handler reads the same fields from query and body.
async function handleIpayCallback(req, res) {
  try {
    const q = { ...(req.query || {}), ...(req.body || {}) };
    const oid = String(q.id || '');
    const status = String(q.status || '');
    const orderId = Number(oid.replace(/^VARNOX/, ''));
    if (!oid || !orderId) return res.json({ ok: true });
    const order = db.prepare("SELECT * FROM purchase_orders WHERE id = ? AND method = 'ipay'").get(orderId);
    if (!order || order.status === 'paid') return res.json({ ok: true });
    if (status === IPAY_STATUS.FAILED || status === IPAY_STATUS.USED) {
      db.prepare("UPDATE purchase_orders SET status = 'failed' WHERE id = ?").run(order.id);
      return res.json({ ok: true });
    }
    if (status === IPAY_STATUS.LESS) {
      db.prepare("UPDATE purchase_orders SET status = 'failed' WHERE id = ?").run(order.id);
      return res.json({ ok: true });
    }
    if (status !== IPAY_STATUS.SUCCESS) return res.json({ ok: true });
    try {
      const search = await searchIpayTransaction(order.id);
      if (search) creditIpayOrder(order, search);
    } catch (_e) { /* verification failed — leave the order pending; the status poll can still catch it */ }
    res.json({ ok: true });
  } catch (_e) {
    res.json({ ok: true });
  }
}
app.get('/api/coins/ipay/callback', handleIpayCallback);
app.post('/api/coins/ipay/callback', handleIpayCallback);

// --- Deploy -------------------------------------------------------------------
app.post('/api/deploy', authMiddleware, async (req, res) => {
  const { botId, appName, sessionId, prefix, ownerNumber, autoReadStatus, autoViewStatus,
    welcomeMessage, autoLikeStatus, autoRecording, autoTyping, autoReact } = req.body || {};
  const bot = loadBot(botId);
  if (!bot) return res.status(400).json({ error: 'Unknown bot. Pick a bot from the catalog.' });
  if (!appName || !APP_NAME_RE.test(String(appName))) {
    return res.status(400).json({ error: 'App name must be lowercase, no spaces, 3-30 characters (letters, numbers, dashes), starting with a letter.' });
  }
  if (!sessionId || String(sessionId).trim().length < 8) {
    return res.status(400).json({ error: 'Paste a valid session ID.' });
  }
  if (bot.fields.includes('ownerNumber') && ownerNumber && !/^\+?\d{9,15}$/.test(String(ownerNumber).trim())) {
    return res.status(400).json({ error: 'Owner number must be a WhatsApp number with country code, e.g. 2547XXXXXXXX.' });
  }
  const cleanName = String(appName).toLowerCase();
  if (db.prepare('SELECT id FROM deployments WHERE app_name = ?').get(cleanName)) {
    return res.status(409).json({ error: 'That app name is already taken. Pick another one.' });
  }
  const user = getUserById(req.user.id);
  const priceCoins = bot.priceCoins != null ? bot.priceCoins : DEPLOY_COST;
  const durationDays = bot.durationDays != null ? bot.durationDays : DEPLOY_DAYS;
  if (user.coins < priceCoins) {
    return res.status(402).json({
      error: `Not enough coins. Deploying ${bot.name} costs ${priceCoins} coins and you have ${user.coins}. Claim your daily +2, redeem a code, or buy coins.`,
      coins: user.coins, cost: priceCoins,
    });
  }
  const effectiveEngine = engine.getEngineForBot ? engine.getEngineForBot(bot) : engine.getEngine();
  // --- Worker selection (one website, many machines) ---
  // Pterodactyl bots run on the central Pterodactyl panel, not on a worker.
  // Docker bots: if the admin configured workers, pick the enabled one with
  // the most free RAM; if none can take it, 503 with NO coins taken and no
  // deployment record. If no workers are configured at all, the built-in
  // "local" worker runs the bot on this central VPS (existing Docker engine).
  let worker = null;
  let workerName = 'local';
  if (effectiveEngine !== 'pterodactyl') {
    const configured = db.prepare('SELECT COUNT(*) c FROM workers WHERE enabled = 1').get().c;
    if (configured > 0) {
      worker = workers.pickWorker(bot);
      if (!worker) {
        return res.status(503).json({
          error: 'WORKER_UNAVAILABLE: no worker machine is online with enough free RAM right now. Try again in a few minutes — no coins were taken.',
          code: 'WORKER_UNAVAILABLE',
          coins: user.coins, cost: priceCoins,
        });
      }
      workerName = worker.name;
    }
  }
  const expiresAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000).toISOString();
  const dep = {
    user_id: user.id, bot_id: bot.id, bot_name: bot.name, app_name: cleanName,
    session_id: String(sessionId).trim(), prefix: (prefix || '.').slice(0, 3),
    owner_number: ownerNumber ? String(ownerNumber).trim() : null,
    auto_read_status: autoReadStatus ? 1 : 0, auto_view_status: autoViewStatus ? 1 : 0,
    // Elite defaults: Welcome Message and Auto Like Status ON unless the user turns them off.
    welcome_message: welcomeMessage === undefined ? 1 : (welcomeMessage ? 1 : 0),
    auto_like_status: autoLikeStatus === undefined ? 1 : (autoLikeStatus ? 1 : 0),
    auto_recording: autoRecording ? 1 : 0, auto_typing: autoTyping ? 1 : 0, auto_react: autoReact ? 1 : 0,
  };
  const info = db.prepare(
    `INSERT INTO deployments (user_id, bot_id, bot_name, app_name, session_id, prefix, owner_number,
      auto_read_status, auto_view_status, welcome_message, auto_like_status, auto_recording, auto_typing, auto_react,
      status, engine, price_paid_coins, duration_days, expires_at, worker_id, worker_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Deploying', ?, ?, ?, ?, ?, ?)`
  ).run(dep.user_id, dep.bot_id, dep.bot_name, dep.app_name, dep.session_id, dep.prefix,
    dep.owner_number, dep.auto_read_status, dep.auto_view_status,
    dep.welcome_message, dep.auto_like_status, dep.auto_recording, dep.auto_typing, dep.auto_react,
    effectiveEngine, priceCoins, durationDays, expiresAt,
    worker ? worker.id : null, workerName);
  const depId = info.lastInsertRowid;
  // Deduct first, refund on failure — a failed deploy never costs coins.
  db.prepare('UPDATE users SET coins = coins - ? WHERE id = ?').run(priceCoins, user.id);
  try {
    const result = worker
      ? await workers.deployToWorker(worker, { ...dep, id: depId, app_name: cleanName }, bot)
      : await engine.deploy(
          { ...dep, id: depId, app_name: cleanName },
          bot
        );
    db.prepare("UPDATE deployments SET status = 'Running', container_id = ?, server_id = ?, last_started_at = datetime('now') WHERE id = ?")
      .run(result.containerId || null, result.serverId || null, depId);
    const row = db.prepare('SELECT * FROM deployments WHERE id = ?').get(depId);
    res.status(201).json({ app: publicDeployment(row), coins: getUserById(user.id).coins });
  } catch (e) {
    // Clean failure: refund, mark failed, never pretend it deployed.
    db.prepare('UPDATE users SET coins = coins + ? WHERE id = ?').run(priceCoins, user.id);
    db.prepare("UPDATE deployments SET status = 'Failed' WHERE id = ?").run(depId);
    console.error('[deploy] failed for', cleanName, e.message);
    res.status(502).json({
      error: e.message || 'Deploy failed. No coins were taken.',
      coins: getUserById(user.id).coins,
    });
  }
});

// --- My Apps ------------------------------------------------------------------
function loadOwnedApp(req, res) {
  const row = db.prepare('SELECT * FROM deployments WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!row) { res.status(404).json({ error: 'App not found.' }); return null; }
  return row;
}

app.get('/api/apps', authMiddleware, (req, res) => {
  const rows = db.prepare('SELECT * FROM deployments WHERE user_id = ? ORDER BY created_at DESC').all(req.user.id);
  res.json({ apps: rows.map(publicDeployment) });
});

app.get('/api/apps/:id', authMiddleware, (req, res) => {
  const row = loadOwnedApp(req, res);
  if (row) res.json({ app: publicDeployment(row) });
});

app.post('/api/apps/:id/start', authMiddleware, async (req, res) => {
  const row = loadOwnedApp(req, res); if (!row) return;
  if (row.status === 'Expired') return res.status(410).json({ error: 'This app expired. Renew it first.' });
  try {
    await workers.controlDeployment(row, 'start');
    db.prepare("UPDATE deployments SET status = 'Running', last_started_at = datetime('now') WHERE id = ?").run(row.id);
    res.json({ app: publicDeployment(db.prepare('SELECT * FROM deployments WHERE id = ?').get(row.id)) });
  } catch (e) { res.status(502).json({ error: `Could not start the app: ${e.message}` }); }
});

app.post('/api/apps/:id/stop', authMiddleware, async (req, res) => {
  const row = loadOwnedApp(req, res); if (!row) return;
  try {
    await workers.controlDeployment(row, 'stop');
    db.prepare("UPDATE deployments SET status = 'Stopped' WHERE id = ?").run(row.id);
    res.json({ app: publicDeployment(db.prepare('SELECT * FROM deployments WHERE id = ?').get(row.id)) });
  } catch (e) { res.status(502).json({ error: `Could not stop the app: ${e.message}` }); }
});

app.post('/api/apps/:id/restart', authMiddleware, async (req, res) => {
  const row = loadOwnedApp(req, res); if (!row) return;
  if (row.status === 'Expired') return res.status(410).json({ error: 'This app expired. Renew it first.' });
  try {
    await workers.controlDeployment(row, 'restart');
    db.prepare("UPDATE deployments SET status = 'Running', last_started_at = datetime('now') WHERE id = ?").run(row.id);
    res.json({ app: publicDeployment(db.prepare('SELECT * FROM deployments WHERE id = ?').get(row.id)) });
  } catch (e) { res.status(502).json({ error: `Could not restart the app: ${e.message}` }); }
});

// Recover: the bot logged out on WhatsApp (dead session). The owner pastes a
// fresh session ID and the SAME app is redeployed with it — same app name,
// same expiry, no coins. The old session is only replaced once the redeploy
// succeeds, so a failed recover can simply be tried again.
app.post('/api/apps/:id/recover', authMiddleware, async (req, res) => {
  const row = loadOwnedApp(req, res); if (!row) return;
  if (row.status === 'Expired') return res.status(410).json({ error: 'This app expired. Renew it first.' });
  const sessionId = String(((req.body || {}).sessionId) || '').trim();
  if (!sessionId || sessionId.length < 8) return res.status(400).json({ error: 'Paste a valid session ID (at least 8 characters).' });
  const bot = loadBot(row.bot_id);
  if (!bot) return res.status(400).json({ error: 'Unknown bot for this app.' });
  const dep = { ...row, session_id: sessionId };
  db.prepare("UPDATE deployments SET status = 'Deploying' WHERE id = ?").run(row.id);
  try {
    const worker = row.worker_id ? workers.getWorker(row.worker_id) : null;
    const result = worker
      ? await workers.deployToWorker(worker, dep, bot)
      : await engine.deploy(dep, bot);
    db.prepare("UPDATE deployments SET session_id = ?, status = 'Running', container_id = ?, server_id = ?, last_started_at = datetime('now') WHERE id = ?")
      .run(sessionId, result.containerId || null, result.serverId || null, row.id);
    res.json({ app: publicDeployment(db.prepare('SELECT * FROM deployments WHERE id = ?').get(row.id)) });
  } catch (e) {
    db.prepare("UPDATE deployments SET status = 'Stopped' WHERE id = ?").run(row.id);
    console.error('[recover] failed for', row.app_name, e.message);
    res.status(502).json({ error: e.message || 'Recover failed. Try again with a fresh session ID.' });
  }
});

app.post('/api/apps/:id/command', authMiddleware, async (req, res) => {
  const row = loadOwnedApp(req, res); if (!row) return;
  const command = String(((req.body || {}).command) || '').trim();
  if (!command || command.length > 500) return res.status(400).json({ error: 'Type a command (up to 500 characters).' });
  try {
    await workers.sendCommand(row, command);
    res.json({ ok: true });
  } catch (e) { res.status(502).json({ error: e.message || 'Could not send the command.' }); }
});

app.post('/api/apps/:id/renew', authMiddleware, (req, res) => {
  const row = loadOwnedApp(req, res); if (!row) return;
  const user = getUserById(req.user.id);
  const bot = loadBot(row.bot_id);
  const renewCost = row.price_paid_coins != null ? row.price_paid_coins : (bot && bot.priceCoins != null ? bot.priceCoins : DEPLOY_COST);
  const renewDays = row.duration_days != null ? row.duration_days : (bot && bot.durationDays != null ? bot.durationDays : DEPLOY_DAYS);
  if (user.coins < renewCost) {
    return res.status(402).json({ error: `Not enough coins. Renew costs ${renewCost} coins and you have ${user.coins}.`, coins: user.coins, cost: renewCost });
  }
  const base = Math.max(Date.now(), new Date(row.expires_at).getTime());
  const expiresAt = new Date(base + renewDays * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('UPDATE users SET coins = coins - ? WHERE id = ?').run(renewCost, user.id);
  db.prepare("UPDATE deployments SET expires_at = ?, status = CASE WHEN status = 'Expired' THEN 'Stopped' ELSE status END WHERE id = ?").run(expiresAt, row.id);
  res.json({ app: publicDeployment(db.prepare('SELECT * FROM deployments WHERE id = ?').get(row.id)), coins: getUserById(user.id).coins });
});

app.delete('/api/apps/:id', authMiddleware, async (req, res) => {
  const row = loadOwnedApp(req, res); if (!row) return;
  try { await workers.controlDeployment(row, 'remove'); } catch (e) { console.warn('[delete] engine cleanup warning:', e.message); }
  db.prepare('DELETE FROM deployments WHERE id = ?').run(row.id);
  res.json({ ok: true });
});

// --- Logs: recent lines + live stream (SSE) ------------------------------------
app.get('/api/apps/:id/logs', authMiddleware, async (req, res) => {
  const row = loadOwnedApp(req, res); if (!row) return;
  const lines = Math.min(Number(req.query.lines || 200), 1000);
  const logs = await workers.getDeploymentLogs(row, lines);
  res.json({ app: publicDeployment(row), logs });
});

app.get('/api/apps/:id/logs/stream', authMiddleware, async (req, res) => {
  const row = loadOwnedApp(req, res); if (!row) return;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive',
  });
  res.write(`data: ${JSON.stringify({ logs: await workers.getDeploymentLogs(row, 200) })}\n\n`);
  const timer = setInterval(async () => {
    try { res.write(`data: ${JSON.stringify({ logs: await workers.getDeploymentLogs(row, 200) })}\n\n`); }
    catch (_e) { clearInterval(timer); }
  }, 3000);
  req.on('close', () => clearInterval(timer));
});

// --- Add Bot / MiniBot / Contact ------------------------------------------------
app.post('/api/add-bot', authMiddleware, (req, res) => {
  const { botName, version, description, repoUrl, authorName, authorWhatsapp, sessionPrefix } = req.body || {};
  if (!botName || !version || !description || !repoUrl || !authorName || !authorWhatsapp) {
    return res.status(400).json({ error: 'All fields except session prefix are required.' });
  }
  if (!/^https:\/\/github\.com\//.test(String(repoUrl))) {
    return res.status(400).json({ error: 'GitHub repo URL must start with https://github.com/' });
  }
  const info = db.prepare(
    `INSERT INTO bot_submissions (user_id, bot_name, version, description, repo_url, author_name, author_whatsapp, session_prefix)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(req.user.id, botName, version, description, repoUrl, authorName, authorWhatsapp, sessionPrefix || null);
  res.status(201).json({ id: info.lastInsertRowid, status: 'pending', message: 'Submitted. All bots are reviewed before listing.' });
});

// MiniBot — the user's own Varnox X Ultra bot as the MiniBot engine, paired
// with a real 8-digit code from WhatsApp (see src/minibot.js). Free: no coins.
app.post('/api/minibot', authMiddleware, async (req, res) => {
  const { botName, phone } = req.body || {};
  try {
    const row = await minibot.requestPairCode(db, req.user.id, botName, phone);
    res.status(201).json({
      id: row.id, pairCode: row.pair_code, expiresAt: row.expires_at, status: row.status,
      steps: [
        'Enter your WhatsApp number above (full international format, e.g. 254712345678)',
        "Click 'Get Pair Code' to receive your real 8-digit code",
        'Open WhatsApp → Linked Devices → Link a Device',
        'Enter the code to connect your MiniBot',
      ],
      note: 'The code is valid for about 4 minutes. Once linked, your MiniBot is the full Varnox X Ultra bot — hundreds of commands, starting with .menu.',
    });
  } catch (e) {
    res.status(e.status || 502).json({ error: e.message || 'Could not get a pair code.' });
  }
});

app.get('/api/minibot', authMiddleware, async (req, res) => {
  res.json({ minibots: await minibot.listMinibots(db, req.user.id) });
});

app.get('/api/minibot/:id', authMiddleware, async (req, res) => {
  const row = await minibot.getMinibot(db, Number(req.params.id), req.user.id);
  if (!row) return res.status(404).json({ error: 'MiniBot not found.' });
  res.json(row);
});

app.delete('/api/minibot/:id', authMiddleware, async (req, res) => {
  if (!(await minibot.deleteMinibot(db, Number(req.params.id), req.user.id))) {
    return res.status(404).json({ error: 'MiniBot not found.' });
  }
  res.json({ ok: true });
});

app.post('/api/contact', (req, res) => {
  const { name, email, message } = req.body || {};
  if (!name || !email || !message) return res.status(400).json({ error: 'Name, email and message are all required.' });
  const userId = req.headers.authorization ? null : null; // contact is public; no auth required
  db.prepare('INSERT INTO contact_messages (user_id, name, email, message) VALUES (?, ?, ?, ?)')
    .run(userId, name, email, message);
  // No email is actually sent — messages are stored in the DB for the admin to read.
  res.status(201).json({ ok: true, message: 'Message saved. We will get back to you.' });
});

// --- Expiry job: stop expired apps every 60 seconds ----------------------------
async function expireApps() {
  const expired = db.prepare(
    "SELECT * FROM deployments WHERE status IN ('Running', 'Stopped') AND expires_at <= datetime('now')"
  ).all();
  for (const row of expired) {
    try { await workers.controlDeployment(row, 'stop'); } catch (_e) { /* already stopped / gone */ }
    db.prepare("UPDATE deployments SET status = 'Expired' WHERE id = ?").run(row.id);
    console.log(`[expiry] ${row.app_name} expired and was stopped.`);
  }
}
setInterval(expireApps, 60 * 1000);
expireApps().catch((e) => console.error('[expiry] initial run failed:', e.message));

// --- Worker health poller: every 60s ping enabled workers, update status/RAM,
// and mark deployments on a paused/offline worker as Paused (not deleted).
// Waking the worker back up is keep-it-alive's job (see docs/MULTI_WORKER.md).
setInterval(() => { workers.pingAllWorkers().catch((e) => console.error('[workers] poll failed:', e.message)); }, 60 * 1000);
workers.pingAllWorkers().catch((e) => console.error('[workers] initial poll failed:', e.message));

// --- Frontend (plain HTML/CSS/JS, no build step) --------------------------------
app.use(express.static(path.join(__dirname, '..', 'public')));
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Varnox Host running on http://localhost:${PORT} (engine: ${engine.getEngine()})`);
  minibot.initMinibots(db);
  if (process.env.JWT_SECRET === undefined) console.log('Set JWT_SECRET in .env before going live.');
});

module.exports = app;
