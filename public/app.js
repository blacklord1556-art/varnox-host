setTimeout(() => { const s = document.getElementById('splash'); if (s) { s.classList.add('hide'); setTimeout(() => s.remove(), 700); } }, 1400);
// Varnox Host frontend — plain JS, every call goes to the real /api backend.
// No demo login, no fake data: if the backend is down, the UI shows the error.
// API_BASE: when the frontend is served by the backend itself (same origin,
// the normal VPS install) this stays ''. When the frontend is hosted
// separately (e.g. Vercel at varnox.blacklord.tech) set it in
// public/index.html to the backend URL, e.g. 'https://api.varnox.blacklord.tech'.
const API_BASE = (window.VARNOX_API_BASE || '').replace(/\/$/, '');
const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
let token = localStorage.getItem('varnox_token') || null;
let user = null;
let bots = [];
let apps = [];
let appFilter = 'all';
// Custom top-up: any amount from KSh 5. Same rate as the old packs —
// 30 coins per KSh 50 (0.6 coins per KSh), so a deploy still costs KSh 50.
const COINS_PER_KSH = 30 / 50;
function topupAmount() {
  const el = $('#topup-amount');
  const v = el ? Number(el.value) : NaN;
  return Number.isFinite(v) ? Math.floor(v) : NaN;
}
function topupCoins(amount) { return Math.floor(amount * COINS_PER_KSH); }
function refreshTopupPreview() {
  const el = $('#topup-preview'); if (!el) return;
  const amount = topupAmount();
  if (!Number.isFinite(amount) || amount < 5) { el.textContent = 'Enter an amount from KSh 5.'; return; }
  const coins = topupCoins(amount);
  const bots = Math.floor(coins / 30);
  el.textContent = 'You get ' + coins + ' coins' + (bots > 0 ? ' · Deploy ' + bots + (bots === 1 ? ' bot' : ' bots') + ' for 30 days' : '');
}
// Fresh balance from the server — the purchase page never re-read it, so it
// showed the number from when the dashboard last loaded.
async function refreshBalance() {
  try {
    const me = await api('/api/me');
    const b = $('#purchase-balance'); if (b) b.textContent = me.user.coins;
    const c = $('#coin-balance'); if (c) c.textContent = me.user.coins;
    const s = $('#stat-coins'); if (s) s.textContent = me.user.coins;
    return me.user.coins;
  } catch (_e) { return null; }
}
let logsTimer = null;
let oauthConfigured = { google: false, github: false };
let pendingOAuthToken = null; // from ?oauth_pending= after an OAuth callback

async function api(path, opts = {}) {
  const res = await fetch(API_BASE + path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('Request failed (' + res.status + ')'));
  return data;
}

function show(view) {
  ['landing', 'login', 'dash'].forEach((v) => $('#view-' + v).classList.toggle('hidden', v !== view));
  if (view === 'login' && typeof showAuthView === 'function') showAuthView('login');
  window.scrollTo(0, 0);
}
function showPage(page) {
  ['overview', 'deploy', 'apps', 'addbot', 'minibot', 'purchase', 'contact', 'logs', 'admin'].forEach((p) => {
    const el = $('#page-' + p);
    if (el) el.classList.toggle('hidden', p !== page);
  });
  $$('.bottom-nav button[data-page]').forEach((b) => b.classList.toggle('active', b.dataset.page === page));
  $$('#drawer a[data-page]').forEach((a) => a.classList.toggle('active', a.dataset.page === page));
  closeDrawer();
  if (page === 'overview') loadOverview();
  if (page === 'deploy') loadBots();
  if (page === 'apps') loadApps();
  if (page === 'minibot') loadMinibots();
  if (page === 'purchase') loadPacks();
  if (page === 'admin') loadAdmin();
}
function openDrawer() { $('#drawer').classList.add('open'); $('#scrim').classList.remove('hidden'); $('#menu-btn').textContent = '✕'; }
function closeDrawer() { $('#drawer').classList.remove('open'); $('#scrim').classList.add('hidden'); const mb = $('#menu-btn'); if (mb) mb.textContent = '☰'; }

document.addEventListener('click', (e) => {
  const nav = e.target.closest('[data-nav]');
  if (nav) { e.preventDefault(); show(nav.dataset.nav === 'login' ? 'login' : 'landing'); return; }
  const page = e.target.closest('[data-page]');
  if (page) { e.preventDefault(); showPage(page.dataset.page); }
});
$('#menu-btn').addEventListener('click', () => { $('#drawer').classList.contains('open') ? closeDrawer() : openDrawer(); });
$('#scrim').addEventListener('click', closeDrawer);
$('#nav-redeem').addEventListener('click', () => { showPage('overview'); setTimeout(() => $('#redeem-code').focus(), 50); });

function bindPwToggle(btnId, inputId) {
  const btn = $(btnId); if (!btn) return;
  btn.addEventListener('click', () => {
    const pw = $(inputId);
    pw.type = pw.type === 'password' ? 'text' : 'password';
    btn.setAttribute('aria-label', pw.type === 'password' ? 'Show password' : 'Hide password');
  });
}
bindPwToggle('#toggle-pw', '#password');
bindPwToggle('#toggle-reg-pw', '#reg-password');

// --- Blacklord signing theme: login / create account / choose username / forgot ---
let authProvider = 'email'; // provider stored on the account created from this form
let pendingProvider = null; // provider tapped on a Google/GitHub button, awaiting a username
const USERNAME_RE = /^[A-Za-z0-9_-]{3,30}$/;
function showAuthView(name) {
  ['login', 'register', 'username', 'forgot'].forEach((v) => {
    const el = $('#auth-' + v); if (el) el.classList.toggle('hidden', v !== name);
  });
  window.scrollTo(0, 0);
}
function providerLabel(p) { return p === 'google' ? 'Google' : p === 'github' ? 'GitHub' : 'email'; }
function oauthError(msg) {
  const err = $('#auth-error');
  if (err) { err.textContent = msg; err.classList.remove('hidden'); }
  show('login'); showAuthView('login');
}
// Real OAuth: the buttons go to the backend, which redirects to
// Google/GitHub. On the LOGIN view that is direct (returning users have
// no username to pick). On the CREATE-ACCOUNT view the button first
// asks for a username (Choose a Username), and that username is carried
// to the provider in the OAuth state, so a new account is created at once.
// If a provider is not configured in the backend .env, the button says
// so honestly instead of sending the user nowhere.
$$('.oauth-btn[data-provider]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const provider = btn.dataset.provider;
    if (!oauthConfigured[provider]) {
      oauthError(providerLabel(provider) + ' login is not set up yet — the admin needs to add ' +
        (provider === 'google' ? 'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET' : 'GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET') +
        ' to the backend .env. You can still sign in with Gmail + password below.');
      return;
    }
    pendingProvider = provider;
    // Which view is this button on? Login = direct OAuth, register = username first.
    if (btn.closest('#auth-register')) {
      $('#username-subtitle').textContent = 'You chose ' + providerLabel(provider) + ' — now pick a username for your account.';
      showAuthView('username');
      setTimeout(() => $('#choose-username').focus(), 50);
    } else {
      window.location.href = API_BASE + '/api/auth/' + provider;
    }
  });
});
$('#show-register').addEventListener('click', () => { authProvider = 'email'; $('#register-provider-note').classList.add('hidden'); showAuthView('register'); });
$('#show-login-from-register').addEventListener('click', () => showAuthView('login'));
$('#forgot-link').addEventListener('click', () => showAuthView('forgot'));
$('#forgot-back').addEventListener('click', () => showAuthView('login'));
$('#username-back').addEventListener('click', () => showAuthView('register'));
$('#username-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#choose-username').value.trim();
  const err = $('#username-error');
  if (!USERNAME_RE.test(name)) {
    err.textContent = 'Username must be 3-30 characters (letters, numbers, _ or -).';
    err.classList.remove('hidden');
    return;
  }
  err.classList.add('hidden');
  // Case 1: we just came back from Google/GitHub and still need a username.
  if (pendingOAuthToken) {
    try {
      const data = await api('/api/auth/oauth/complete', { method: 'POST', body: JSON.stringify({ pendingToken: pendingOAuthToken, username: name }) });
      token = data.token; user = data.user;
      localStorage.setItem('varnox_token', token);
      pendingOAuthToken = null;
      enterDashboard();
    } catch (e2) {
      err.textContent = e2.message; err.classList.remove('hidden');
    }
    return;
  }
  // Case 2: username picked BEFORE OAuth (create-account view) — go to the provider now.
  if (pendingProvider) {
    window.location.href = API_BASE + '/api/auth/' + pendingProvider + '?username=' + encodeURIComponent(name);
    return;
  }
  // Case 3: plain email sign-up (kept for the old path).
  authProvider = 'email';
  $('#reg-username').value = name;
  showAuthView('register');
  setTimeout(() => $('#reg-email').focus(), 50);
});
$('#register-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = $('#reg-username').value.trim();
  const email = $('#reg-email').value.trim();
  const password = $('#reg-password').value;
  const err = $('#register-error');
  err.classList.add('hidden');
  $('#register-submit').disabled = true;
  try {
    const data = await api('/api/auth/register', { method: 'POST', body: JSON.stringify({ email, password, username, provider: authProvider }) });
    token = data.token; user = data.user;
    localStorage.setItem('varnox_token', token);
    enterDashboard();
  } catch (e2) {
    err.textContent = e2.message; err.classList.remove('hidden');
  } finally { $('#register-submit').disabled = false; }
});

$('#auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('#email').value.trim();
  const password = $('#password').value;
  const err = $('#auth-error');
  err.classList.add('hidden');
  $('#auth-submit').disabled = true;
  try {
    // Try login first; if no account exists, register with the same details.
    let data;
    try { data = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }); }
    catch (loginErr) {
      if (/No account found/.test(loginErr.message)) {
        data = await api('/api/auth/register', { method: 'POST', body: JSON.stringify({ email, password }) });
      } else throw loginErr;
    }
    token = data.token; user = data.user;
    localStorage.setItem('varnox_token', token);
    enterDashboard();
  } catch (e2) {
    err.textContent = e2.message; err.classList.remove('hidden');
  } finally { $('#auth-submit').disabled = false; }
});

$('#logout-btn').addEventListener('click', () => {
  token = null; user = null;
  localStorage.removeItem('varnox_token');
  closeDrawer(); show('landing');
});

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

async function enterDashboard() {
  show('dash');
  try {
    const me = await api('/api/me');
    user = me.user;
  } catch (_e) { /* token may be stale; overview will surface it */ }
  if (user) {
    const displayName = user.username || user.email.split('@')[0];
    $('#greeting').textContent = '🌙 ' + greeting() + ', ' + displayName;
    $('#avatar').textContent = (displayName[0] || 'b').toLowerCase();
    const da = $('#drawer-avatar'); if (da) da.textContent = (displayName[0] || 'b').toLowerCase();
    const du = $('#drawer-username'); if (du) du.textContent = displayName;
    // Admin link is visible ONLY to admins (role comes from /api/me JWT).
    const isAdmin = user.role === 'admin' || user.is_admin === 1;
    $('#admin-drawer-link').classList.toggle('hidden', !isAdmin);
    $('#admin-drawer-heading').classList.toggle('hidden', !isAdmin);
  }
  showPage('overview');
  // If the user just came back from Flutterwave's checkout, verify the payment.
  handleFlutterwaveReturn();
}

async function loadOverview() {
  try {
    const d = await api('/api/overview');
    user = d.user;
    $('#stat-active').textContent = d.activeApps;
    $('#stat-coins').textContent = d.user.coins;
    $('#stat-expiring').textContent = d.expiringSoon;
    $('#stat-total').textContent = d.totalDeploys;
    $('#coin-balance').textContent = d.user.coins;
    $('#purchase-balance').textContent = d.user.coins;
    $('#daily-status').textContent = d.canClaimDaily ? 'Daily claim available!' : 'Daily claim already used — come back tomorrow.';
    $('#claim-btn').disabled = !d.canClaimDaily;
    const a = await api('/api/apps');
    apps = a.apps;
    $('#apps-count').textContent = apps.length;
    $('#overview-apps').innerHTML = apps.length === 0
      ? '<div class="card"><p class="muted">No apps deployed yet — Click ‘Deploy New’ below to deploy your first bot.</p></div>'
      : apps.slice(0, 3).map((x) => `<div class="card"><b>${x.appName}</b> <span class="muted">· ${x.botName} · ${x.status}</span></div>`).join('');
  } catch (e) {
    $('#overview-apps').innerHTML = '<div class="error">' + e.message + '</div>';
  }
}

$('#claim-btn').addEventListener('click', async () => {
  const msg = $('#coin-msg'); msg.innerHTML = '';
  try {
    const d = await api('/api/coins/claim', { method: 'POST', body: '{}' });
    msg.innerHTML = '<div class="success">Claimed +' + d.claimed + ' coins. Balance: ' + d.coins + '</div>';
    loadOverview();
  } catch (e) { msg.innerHTML = '<div class="error">' + e.message + '</div>'; }
});

$('#redeem-btn').addEventListener('click', async () => {
  const code = $('#redeem-code').value.trim();
  const msg = $('#coin-msg'); msg.innerHTML = '';
  try {
    const d = await api('/api/coins/redeem', { method: 'POST', body: JSON.stringify({ code }) });
    msg.innerHTML = '<div class="success">Redeemed +' + d.redeemed + ' coins. Balance: ' + d.coins + '</div>';
    $('#redeem-code').value = '';
    loadOverview();
  } catch (e) { msg.innerHTML = '<div class="error">' + e.message + '</div>'; }
});

async function loadBots() {
  try {
    const d = await api('/api/bots');
    bots = d.bots;
    renderBots('');
  } catch (e) {
    $('#bot-list').innerHTML = '<div class="error">' + e.message + '</div>';
  }
}
$('#bot-search').addEventListener('input', (e) => renderBots(e.target.value.toLowerCase()));

function renderBots(q) {
  const list = bots.filter((b) => (b.name + ' ' + b.version).toLowerCase().includes(q));
  $('#bot-list').innerHTML = list.length === 0 ? '<p class="muted">No bots match that search.</p>' : list.map((b) => `
    <div class="bot">
      <h3>${b.name}</h3><div class="ver">${b.version}</div>
      <p>${b.description}</p>
      <div class="row"><span class="muted" style="font-size:12px">${(b.priceCoins != null ? b.priceCoins : 30)} coins / ${(b.durationDays != null ? b.durationDays : 30)} days · ${b.engine || 'docker'}</span>
      <button class="btn" onclick="openConfigure('${b.id}')">Deploy</button></div>
    </div>`).join('');
}

window.openConfigure = function (botId) {
  const b = bots.find((x) => x.id === botId);
  if (!b) return;
  const has = (f) => b.fields.includes(f);
  const cost = b.priceCoins != null ? b.priceCoins : 30;
  const days = b.durationDays != null ? b.durationDays : 30;
  const balance = user && user.coins != null ? user.coins : null;
  const canAfford = balance == null || balance >= cost;
  const toggles = [
    ['welcomeMessage', 'Welcome<br>Message', true],
    ['autoLikeStatus', 'Auto Like<br>Status', true],
    ['autoRecording', 'Auto<br>Recording', false],
    ['autoTyping', 'Auto<br>Typing', false],
    ['autoRead', 'Auto<br>Read', false],
    ['autoViewStatus', 'Auto View<br>Status', false],
    ['autoReact', 'Auto<br>React', false],
  ];
  $('#configure-wrap').innerHTML = `
    <div class="card" id="configure-card">
      <h2>Configure ${b.name}</h2><p class="muted">Bot Config</p>
      <form id="deploy-form">
        <label>App Name</label>
        <input name="appName" placeholder="my-whatsapp-bot" required pattern="[a-z][a-z0-9-]{2,29}" maxlength="30" title="3-30 characters — lowercase letters, numbers, hyphens">
        <p class="muted" style="font-size:12px;margin-top:4px">3–30 characters — lowercase letters, numbers, hyphens</p>
        <label>Session ID</label>
        <div class="session-wrap">
          <input name="sessionId" placeholder="${b.sessionPrefix}..." required>
          ${b.pairSiteUrl ? `<button type="button" class="btn btn-green session-btn" onclick="window.open('${b.pairSiteUrl}', '_blank')">Get Session</button>` : ''}
        </div>
        <p class="muted" style="font-size:12px;margin-top:4px">${b.pairSiteUrl ? 'No session ID yet? Tap Get Session, get it from the pairing site first, then come back here and paste it.' : 'Paste your session ID — ask the admin for this bot\'s pairing site link.'}</p>
        <label>Command Prefix</label>
        <input name="prefix" placeholder="Default is ." value=".">
        <p class="muted" style="font-size:12px;margin-top:4px">Default prefix for bot commands</p>
        ${has('ownerNumber') ? '<label>Owner Number</label><input name="ownerNumber" placeholder="2547XXXXXXXX"><p class="muted" style="font-size:12px;margin-top:4px">Your WhatsApp number with country code</p>' : ''}
        <div class="toggle-grid">
          ${toggles.map(([name, label, on]) => `
          <label class="toggle-card"><span>${label}</span><span class="switch"><input type="checkbox" name="${name}" ${on ? 'checked' : ''}><span class="knob"></span></span></label>`).join('')}
        </div>
        ${balance != null && !canAfford ? `<div class="coins-warn">⚠&nbsp; You need ${cost} coins but only have ${balance}. <a href="#" data-page="purchase">Purchase coins →</a></div>` : ''}
        <div class="cost-card">
          <div class="cost-left"><span class="cost-icon">🪙</span><span><span class="cost-label">DEPLOY COST</span><b class="cost-value">${cost} <small>coins</small></b></span></div>
          <span class="cost-balance">💳&nbsp; Balance: <b>${balance != null ? balance : '…'}</b></span>
        </div>
        <div style="height:14px"></div>
        <button class="btn btn-green btn-block" type="submit" ${canAfford ? '' : 'disabled'}>🚀 Deploy for ${cost} coins</button>
        <button class="btn btn-ghost btn-block" type="button" onclick="document.getElementById('configure-wrap').innerHTML=''">Change</button>
        <div id="deploy-msg"></div>
      </form>
      <p class="muted" style="text-align:center;margin-top:18px;font-size:12px">© 2026 Varnox Host. All rights reserved.</p>
    </div>`;
  document.getElementById('configure-card').scrollIntoView({ behavior: 'smooth' });
  if (balance == null) {
    api('/api/me').then((me) => { user = me.user; const el = document.querySelector('#configure-card .cost-balance b'); if (el) el.textContent = me.user.coins; }).catch(() => {});
  }
  $('#deploy-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const msg = $('#deploy-msg'); msg.innerHTML = '<p class="muted">Deploying… this can take a minute while the bot is installed.</p>';
    try {
      const d = await api('/api/deploy', {
        method: 'POST',
        body: JSON.stringify({
          botId: b.id,
          appName: fd.get('appName'),
          sessionId: fd.get('sessionId'),
          prefix: fd.get('prefix') || '.',
          ownerNumber: fd.get('ownerNumber') || '',
          welcomeMessage: !!fd.get('welcomeMessage'),
          autoLikeStatus: !!fd.get('autoLikeStatus'),
          autoRecording: !!fd.get('autoRecording'),
          autoTyping: !!fd.get('autoTyping'),
          autoReadStatus: !!fd.get('autoRead'),
          autoViewStatus: !!fd.get('autoViewStatus'),
          autoReact: !!fd.get('autoReact'),
        }),
      });
      msg.innerHTML = '<div class="success">Deployed! ' + d.app.appName + ' is ' + d.app.status + '. Balance: ' + d.coins + ' coins. Opening the console…</div>';
      setTimeout(async () => { await loadApps(); openLogs(d.app.id); }, 800);
    } catch (err) { msg.innerHTML = '<div class="error">' + err.message + '</div>'; }
  });
};

async function loadApps() {
  try {
    const d = await api('/api/apps');
    apps = d.apps;
    renderApps();
  } catch (e) { $('#apps-list').innerHTML = '<div class="error">' + e.message + '</div>'; }
}
$('#app-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  appFilter = b.dataset.filter;
  $$('#app-tabs button').forEach((x) => x.classList.toggle('active', x === b));
  renderApps();
});
function renderApps() {
  const list = apps.filter((a) => appFilter === 'all' || a.status === appFilter);
  const createCard = `
    <div class="card create-server-card">
      <div class="create-server-head"><span class="create-server-icon">🖥️</span><div><h3>Create a Server</h3><p class="muted">Deploy a new bot for 30 coins (30 days)</p></div></div>
      <button class="btn btn-green btn-block" data-page="deploy">Deploy Now →</button>
    </div>`;
  $('#apps-list').innerHTML = createCard + (list.length === 0
    ? `<div class="card apps-empty" style="text-align:center;padding:32px 20px"><p style="font-size:28px">🖥️</p><p><b>No apps deployed yet</b></p><p class="muted">Click "Deploy Now" above to deploy your first bot.</p></div>`
    : list.map((a) => `
    <div class="bot">
      <h3>${a.appName}</h3><div class="ver">${a.botName} · ${a.status} · worker: ${a.workerName || 'local'} · ${a.pricePaidCoins != null ? a.pricePaidCoins : 30} coins paid / ${a.durationDays != null ? a.durationDays : 30} days · expires ${new Date(a.expiresAt).toLocaleDateString()}</div>
      <div class="row" style="flex-wrap:wrap;gap:6px;margin-top:10px">
        <button class="btn" onclick="appAction(${a.id},'start')">Start</button>
        <button class="btn" onclick="appAction(${a.id},'stop')">Stop</button>
        <button class="btn" onclick="appAction(${a.id},'restart')">Restart</button>
        <button class="btn btn-green" onclick="openRecover(${a.id})">Recover</button>
        <button class="btn" onclick="openLogs(${a.id})">Logs</button>
        <button class="btn" onclick="renewApp(${a.id}, ${a.pricePaidCoins != null ? a.pricePaidCoins : 30}, ${a.durationDays != null ? a.durationDays : 30})">Renew (${a.pricePaidCoins != null ? a.pricePaidCoins : 30})</button>
        <button class="btn btn-red" onclick="deleteApp(${a.id})">Delete</button>
      </div>
      <div id="app-msg-${a.id}"></div>
    </div>`).join(''));
}
window.appAction = async function (id, action) {
  try {
    await api('/api/apps/' + id + '/' + action, { method: 'POST', body: '{}' });
    loadApps();
  } catch (e) { alert(e.message); }
};
window.renewApp = async function (id, price, days) {
  price = price != null ? price : 30; days = days != null ? days : 30;
  if (!confirm('Renew this app for ' + days + ' more days? It costs ' + price + ' coins.')) return;
  try { await api('/api/apps/' + id + '/renew', { method: 'POST', body: '{}' }); loadApps(); }
  catch (e) { alert(e.message); }
};
window.deleteApp = async function (id) {
  if (!confirm('Delete this app? The bot will be stopped and removed.')) return;
  try { await api('/api/apps/' + id, { method: 'DELETE' }); loadApps(); }
  catch (e) { alert(e.message); }
};

// Recover: the bot logged out on WhatsApp. The owner gets a fresh session ID
// from the bot's pairing site, pastes it here, and the SAME app is redeployed
// with it — same name, same expiry, no coins.
// Dashboard "Recover Bot" button (beside Deploy Bot): pick the app that
// logged out, then jump to My Apps with its recover form open.
$('#dashboard-recover-btn').addEventListener('click', async () => {
  const picker = $('#recover-picker');
  if (!picker.classList.contains('hidden')) { picker.classList.add('hidden'); picker.innerHTML = ''; return; }
  picker.innerHTML = '<p class="muted">Loading your apps…</p>';
  picker.classList.remove('hidden');
  try {
    await loadApps();
    picker.innerHTML = apps.length === 0
      ? '<p class="muted">No apps yet — deploy a bot first, then you can recover it here if it logs out.</p>'
      : '<p class="muted" style="font-size:12px">Pick the app that logged out:</p>' + apps.map((a) => `
        <div class="row" style="justify-content:space-between;align-items:center;padding:8px 0;border-top:1px solid #1e293b">
          <span><b>${a.appName}</b> <span class="muted" style="font-size:12px">· ${a.botName} · ${a.status}</span></span>
          <button class="btn btn-green" onclick="recoverFromDashboard(${a.id})">Recover</button>
        </div>`).join('');
  } catch (e) { picker.innerHTML = '<div class="error">' + e.message + '</div>'; }
});
window.recoverFromDashboard = async function (id) {
  $('#recover-picker').classList.add('hidden');
  showPage('apps');
  await loadApps();
  openRecover(id);
};

window.openRecover = async function (id) {
  const a = apps.find((x) => x.id === id); if (!a) return;
  if (!bots.length || !bots.find((x) => x.id === a.botId)) {
    try { const d = await api('/api/bots'); bots = d.bots; } catch (_e) { /* keep going without the pairing link */ }
  }
  const b = bots.find((x) => x.id === a.botId);
  const box = $('#app-msg-' + id); if (!box) return;
  box.innerHTML = `
    <div class="card" style="margin-top:10px">
      <h3 style="font-size:15px">Recover ${a.appName}</h3>
      <p class="muted" style="font-size:12px">Your bot logged out on WhatsApp? Get a fresh session ID from the pairing site, paste it below, and this same app will be redeployed with it — same name, same expiry, no coins.</p>
      ${b && b.pairSiteUrl ? `<p style="margin:6px 0 8px"><a class="btn" href="${b.pairSiteUrl}" target="_blank" rel="noopener">🔗 Get Session ID — Pairing Site</a></p>` : ''}
      <form id="recover-form-${id}">
        <label>New Session ID</label>
        <input name="sessionId" placeholder="${b ? b.sessionPrefix : ''}..." required>
        <div style="height:8px"></div>
        <button class="btn btn-green btn-block" type="submit">Recover Bot</button>
        <button class="btn btn-ghost btn-block" type="button" onclick="document.getElementById('app-msg-${id}').innerHTML=''">Cancel</button>
        <div id="recover-msg-${id}"></div>
      </form>
    </div>`;
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  $('#recover-form-' + id).addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const msg = $('#recover-msg-' + id); msg.innerHTML = '<p class="muted">Recovering… redeploying the bot with the new session, this can take a minute.</p>';
    try {
      const d = await api('/api/apps/' + id + '/recover', { method: 'POST', body: JSON.stringify({ sessionId: fd.get('sessionId') }) });
      msg.innerHTML = '<div class="success">Recovered! ' + d.app.appName + ' is ' + d.app.status + ' with the new session. Opening the console…</div>';
      setTimeout(async () => { await loadApps(); openLogs(d.app.id); }, 800);
    } catch (err) { msg.innerHTML = '<div class="error">' + err.message + '</div>'; }
  });
};

// Render ANSI colours from bot logs as coloured text, like a real terminal
// (chalk output). HTML is escaped first; unknown escape sequences are stripped.
const ANSI_FG = ['#9ca3af', '#ef4444', '#22c55e', '#eab308', '#3b82f6', '#d946ef', '#06b6d4', '#f8fafc'];
const ANSI_FG_BRIGHT = ['#6b7280', '#f87171', '#4ade80', '#facc15', '#60a5fa', '#e879f9', '#22d3ee', '#ffffff'];
const ANSI_BG = ['#000000', '#7f1d1d', '#14532d', '#713f12', '#1e3a8a', '#701a75', '#155e75', '#e5e7eb'];
function xterm256(n) {
  if (n < 8) return ANSI_FG[n];
  if (n < 16) return ANSI_FG_BRIGHT[n - 8];
  if (n >= 232) { const v = 8 + (n - 232) * 10; return `rgb(${v},${v},${v})`; }
  const c = n - 16, r = Math.floor(c / 36), g = Math.floor((c % 36) / 6), b = c % 6;
  const f = (x) => (x === 0 ? 0 : 55 + x * 40);
  return `rgb(${f(r)},${f(g)},${f(b)})`;
}
function ansiToHtml(input) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let html = '', fg = null, bg = null, bold = false, open = false;
  const close = () => { if (open) { html += '</span>'; open = false; } };
  const openSpan = () => {
    if (fg === null && bg === null && !bold) return;
    const style = [];
    if (fg !== null) style.push('color:' + fg);
    if (bg !== null) style.push('background:' + bg);
    if (bold) style.push('font-weight:700');
    html += '<span style="' + style.join(';') + '">';
    open = true;
  };
  const tokens = String(input || '').replace(/\r\n?/g, '\n').split(/(\x1b\[[0-9;]*m|\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))/g);
  for (const t of tokens) {
    if (!t) continue;
    if (t.startsWith('\x1b[') && t.endsWith('m')) {
      close();
      const codes = t.slice(2, -1).split(';').filter((s) => s !== '').map(Number);
      if (!codes.length) codes.push(0);
      for (let i = 0; i < codes.length; i++) {
        const c = codes[i];
        if (c === 0) { fg = null; bg = null; bold = false; }
        else if (c === 1) bold = true;
        else if (c === 22) bold = false;
        else if (c >= 30 && c <= 37) fg = (bold ? ANSI_FG_BRIGHT : ANSI_FG)[c - 30];
        else if (c === 39) fg = null;
        else if (c >= 90 && c <= 97) fg = ANSI_FG_BRIGHT[c - 90];
        else if (c >= 40 && c <= 47) bg = ANSI_BG[c - 40];
        else if (c === 49) bg = null;
        else if (c >= 100 && c <= 107) bg = ANSI_BG[c - 100];
        else if (c === 38 || c === 48) {
          const isFg = c === 38;
          if (codes[i + 1] === 5 && codes[i + 2] != null) { const col = xterm256(codes[i + 2]); if (isFg) fg = col; else bg = col; i += 2; }
          else if (codes[i + 1] === 2 && codes[i + 4] != null) { const col = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`; if (isFg) fg = col; else bg = col; i += 4; }
        }
      }
      openSpan();
    } else if (t.startsWith('\x1b')) {
      // Any other escape sequence: strip it.
    } else {
      html += esc(t);
    }
  }
  close();
  return html;
}

async function fetchLogs(id) {
  try {
    const d = await api('/api/apps/' + id + '/logs?lines=200');
    $('#logs-box').innerHTML = ansiToHtml(d.logs || '(no logs yet)');
    $('#logs-box').scrollTop = $('#logs-box').scrollHeight;
  } catch (e) { $('#logs-box').textContent = 'Could not load logs: ' + e.message; }
}
let currentLogsId = null;
window.openLogs = function (id) {
  const a = apps.find((x) => x.id === id);
  currentLogsId = id;
  showPage('logs');
  $('#logs-title').textContent = 'Logs — ' + (a ? a.appName : id);
  $('#logs-sub').textContent = a ? a.botName + ' · ' + a.status : '';
  fetchLogs(id);
  clearInterval(logsTimer);
  logsTimer = setInterval(() => fetchLogs(id), 5000);
  $('#logs-refresh').onclick = () => fetchLogs(id);
  $('#logs-start').onclick = () => currentLogsId && appAction(currentLogsId, 'start');
  $('#logs-stop').onclick = () => currentLogsId && appAction(currentLogsId, 'stop');
  $('#logs-restart').onclick = () => currentLogsId && appAction(currentLogsId, 'restart');
  $('#console-send').onclick = sendConsoleCommand;
  $('#console-input').onkeydown = (e) => { if (e.key === 'Enter') sendConsoleCommand(); };
};
async function sendConsoleCommand() {
  const input = $('#console-input');
  const cmd = input.value.trim();
  if (!cmd || !currentLogsId) return;
  input.value = '';
  try { await api('/api/apps/' + currentLogsId + '/command', { method: 'POST', body: JSON.stringify({ command: cmd }) }); }
  catch (e) { alert(e.message); }
  fetchLogs(currentLogsId);
}

async function loadPacks() {
  try {
    const d = await api('/api/coins/packs');
    refreshTopupPreview();
    refreshBalance();
    // Flutterwave button only shows once the backend has its keys.
    const flwCard = $('#flw-card');
    if (flwCard) flwCard.style.display = d.flutterwaveConfigured ? '' : 'none';
    // Kopo Kopo button only shows once the backend has its keys.
    const kopoCard = $('#kopo-card');
    if (kopoCard) kopoCard.style.display = d.kopokopoConfigured ? '' : 'none';
    // IntaSend button only shows once the backend has its keys.
    const intaCard = $('#inta-card');
    if (intaCard) intaCard.style.display = d.intasendConfigured ? '' : 'none';
    // Payalo button only shows once the backend has its keys.
    const payaloCard = $('#payalo-card');
    if (payaloCard) payaloCard.style.display = d.payaloConfigured ? '' : 'none';
    // JamboPay button only shows once the backend has its keys.
    const jamboCard = $('#jambo-card');
    if (jamboCard) jamboCard.style.display = d.jambopayConfigured ? '' : 'none';
    // iPay button only shows once the backend has its keys.
    const ipayCard = $('#ipay-card');
    if (ipayCard) ipayCard.style.display = d.ipayConfigured ? '' : 'none';
  } catch (e) { const m = $('#pay-msg'); if (m) m.innerHTML = '<div class="error">' + e.message + '</div>'; }
}
// Flutterwave return: after paying on Flutterwave's page the user lands
// back here with ?status=&tx_ref=&transaction_id=. Verify server-side
// (the redirect query alone is never trusted) and show the result.
async function handleFlutterwaveReturn() {
  const params = new URLSearchParams(window.location.search);
  const transactionId = params.get('transaction_id');
  const txRef = params.get('tx_ref');
  if (!transactionId || !txRef) return;
  // Clean the payment query out of the address bar.
  window.history.replaceState({}, '', window.location.pathname);
  showPage('purchase');
  const msg = $('#flw-msg'); if (msg) msg.innerHTML = '<p class="muted">Confirming your payment…</p>';
  try {
    const d = await api('/api/coins/purchase/flutterwave/verify?transaction_id=' + encodeURIComponent(transactionId) + '&tx_ref=' + encodeURIComponent(txRef));
    if (msg) {
      msg.innerHTML = d.paid
        ? '<div class="success">✅ Payment confirmed! +' + d.packCoins + ' coins. Your balance is now ' + d.coins + ' coins.</div>'
        : '<div class="error">Payment not confirmed: ' + (d.error || d.status || 'unknown') + '</div>';
    }
    loadOverview();
  } catch (e) {
    if (msg) msg.innerHTML = '<div class="error">' + e.message + '</div>';
  }
}
// Landing page top-up card — any amount from KSh 5 now, no fixed packs.
async function loadLandingPacks() {
  const priceEl = $('#landing-pack-price');
  if (priceEl) priceEl.textContent = 'From KSh 5';
  const listEl = $('#landing-pack-list');
  if (listEl) listEl.innerHTML = 'Any amount — KSh 50 = 30 coins.<br>Deploy 1 bot for 30 days.<br>Pay with M-Pesa.';
}
const topupInput = $('#topup-amount');
if (topupInput) topupInput.addEventListener('input', refreshTopupPreview);
refreshTopupPreview();
// One tap only: while a payment is in flight the Pay Now button hides and
// only a loading spinner shows, so a double tap cannot send two STK pushes
// to the same phone (the second one fails at Safaricom with 4999).
let mpesaPaying = false;
function setMpesaPayBusy(busy) {
  mpesaPaying = busy;
  const btn = $('#pay-btn'); if (btn) btn.classList.toggle('hidden', busy);
  const ld = $('#pay-loading'); if (ld) ld.classList.toggle('hidden', !busy);
}
$('#pay-btn').addEventListener('click', async () => {
  if (mpesaPaying) return;
  const msg = $('#pay-msg'); msg.innerHTML = '';
  const amount = topupAmount();
  if (!Number.isFinite(amount) || amount < 5 || amount > 100000) { msg.innerHTML = '<div class="error">Enter an amount from KSh 5 to KSh 100,000.</div>'; return; }
  const phone = $('#mpesa-phone').value.trim();
  if (!phone) { msg.innerHTML = '<div class="error">Enter your M-Pesa number above first.</div>'; return; }
  setMpesaPayBusy(true);
  try {
    const d = await api('/api/coins/purchase', { method: 'POST', body: JSON.stringify({ amountKsh: amount, phone }) });
    msg.innerHTML = '<div class="success">Order #' + d.orderId + ' saved as pending. ' + (d.mpesa && d.mpesa.message ? d.mpesa.message : '') + '</div>';
    // The coins land when Safaricom's confirmation arrives (a few seconds).
    // Watch the balance and show the confirmation live — no refresh needed.
    const beforeCoins = await refreshBalance();
    let tries = 0;
    const timer = setInterval(async () => {
      tries++;
      const now = await refreshBalance();
      if (now !== null && now !== beforeCoins) {
        clearInterval(timer);
        setMpesaPayBusy(false);
        msg.innerHTML = '<div class="success">✅ Payment confirmed! +' + (now - beforeCoins) + ' coins. Your balance is now ' + now + ' coins.</div>';
        loadOverview();
      } else if (tries >= 24) {
        clearInterval(timer);
        setMpesaPayBusy(false);
        msg.innerHTML = '<p class="muted">Still waiting — if you paid and the coins don\'t appear in a minute, paste your M-Pesa message in the box below and we will check it with Safaricom.</p>';
      }
    }, 5000);
  } catch (e) { setMpesaPayBusy(false); msg.innerHTML = '<div class="error">' + e.message + '</div>'; }
});

// "Payment went through but coins didn't come" — paste the M-Pesa SMS and
// the site checks it with Safaricom; if it really paid, the coins land now.
$('#mpesa-report-btn').addEventListener('click', async () => {
  const out = $('#mpesa-report-out'); out.innerHTML = '';
  const text = $('#mpesa-report-text').value.trim();
  if (!text) { out.innerHTML = '<div class="error">Paste your M-Pesa message first.</div>'; return; }
  const btn = $('#mpesa-report-btn'); btn.disabled = true;
  out.innerHTML = '<p class="muted">Checking with Safaricom…</p>';
  try {
    const d = await api('/api/coins/mpesa/report', { method: 'POST', body: JSON.stringify({ message: text }) });
    if (d.status === 'credited') {
      out.innerHTML = '<div class="success">✅ Payment confirmed! +' + d.coins + ' coins added. Your balance is now ' + d.balance + ' coins.</div>';
      refreshBalance(); loadOverview();
    } else if (d.status === 'already_credited') {
      out.innerHTML = '<div class="success">This payment was already credited (' + d.coins + ' coins, order #' + d.orderId + '). Your balance is up to date.</div>';
      refreshBalance();
    } else if (d.status === 'not_paid') {
      out.innerHTML = '<div class="error">Safaricom says this payment did not go through: ' + (d.resultDesc || '') + ' Check your M-Pesa balance — if money left your account, the admin has your message and will check it.</div>';
    } else {
      out.innerHTML = '<p class="muted">We could not match this payment automatically — it has been sent to the admin to check. Your coins will be added once it is verified.</p>';
    }
  } catch (e) { out.innerHTML = '<div class="error">' + e.message + '</div>'; }
  btn.disabled = false;
});
$('#pay-flw-btn').addEventListener('click', async () => {
  const msg = $('#flw-msg'); msg.innerHTML = '';
  const amount = topupAmount();
  if (!Number.isFinite(amount) || amount < 5 || amount > 100000) { msg.innerHTML = '<div class="error">Enter an amount from KSh 5 to KSh 100,000.</div>'; return; }
  msg.innerHTML = '<p class="muted">Opening Flutterwave checkout…</p>';
  try {
    const d = await api('/api/coins/purchase/flutterwave', { method: 'POST', body: JSON.stringify({ amountKsh: amount }) });
    if (d.link) { window.location.href = d.link; return; }
    msg.innerHTML = '<div class="error">' + (d.error || 'Flutterwave did not return a payment link.') + '</div>';
  } catch (e) { msg.innerHTML = '<div class="error">' + e.message + '</div>'; }
});
$('#pay-kopo-btn').addEventListener('click', async () => {
  const msg = $('#kopo-msg'); msg.innerHTML = '';
  const amount = topupAmount();
  if (!Number.isFinite(amount) || amount < 5 || amount > 100000) { msg.innerHTML = '<div class="error">Enter an amount from KSh 5 to KSh 100,000.</div>'; return; }
  const phone = $('#mpesa-phone').value.trim();
  if (!phone) { msg.innerHTML = '<div class="error">Enter your M-Pesa number above first.</div>'; return; }
  msg.innerHTML = '<p class="muted">Sending STK Push…</p>';
  try {
    const d = await api('/api/coins/purchase/kopokopo', { method: 'POST', body: JSON.stringify({ amountKsh: amount, phone, firstName: $('#kopo-first').value.trim(), lastName: $('#kopo-last').value.trim() }) });
    if (d.error && !d.orderId) { msg.innerHTML = '<div class="error">' + d.error + '</div>'; return; }
    if (d.error) { msg.innerHTML = '<div class="error">' + d.error + '</div>'; return; }
    msg.innerHTML = '<p class="muted">📲 STK Push sent to ' + phone + ' — enter your M-Pesa PIN on your phone. Waiting for confirmation…</p>';
    // Poll for up to ~2 minutes; the Kopo Kopo callback credits the coins
    // even if the buyer closes this page, so a timeout is not a failure.
    let tries = 0;
    const timer = setInterval(async () => {
      tries++;
      try {
        const s = await api('/api/coins/purchase/kopokopo/status/' + d.orderId);
        if (s.paid) {
          clearInterval(timer);
          msg.innerHTML = '<div class="success">✅ Payment confirmed! +' + s.packCoins + ' coins. Your balance is now ' + s.coins + ' coins.</div>';
          loadOverview();
        } else if (s.status === 'Failed') {
          clearInterval(timer);
          msg.innerHTML = '<div class="error">Payment failed. Check your M-Pesa balance and try again.</div>';
        } else if (tries >= 24) {
          clearInterval(timer);
          msg.innerHTML = '<p class="muted">Still waiting — if you paid, your coins will appear once Kopo Kopo confirms it. You can leave this page.</p>';
        }
      } catch (_e) { /* keep polling; the callback may still land */ }
    }, 5000);
  } catch (e) { msg.innerHTML = '<div class="error">' + e.message + '</div>'; }
});
$('#pay-inta-btn').addEventListener('click', async () => {
  const msg = $('#inta-msg'); msg.innerHTML = '';
  const amount = topupAmount();
  if (!Number.isFinite(amount) || amount < 5 || amount > 100000) { msg.innerHTML = '<div class="error">Enter an amount from KSh 5 to KSh 100,000.</div>'; return; }
  const phone = $('#mpesa-phone').value.trim();
  if (!phone) { msg.innerHTML = '<div class="error">Enter your M-Pesa number above first.</div>'; return; }
  msg.innerHTML = '<p class="muted">Sending STK Push…</p>';
  try {
    const d = await api('/api/coins/purchase/intasend', { method: 'POST', body: JSON.stringify({ amountKsh: amount, phone }) });
    msg.innerHTML = '<p class="muted">📲 STK Push sent to ' + phone + ' — enter your M-Pesa PIN on your phone. Waiting for confirmation…</p>';
    // Poll for up to ~2 minutes (the customer has about a minute to enter
    // their PIN); the IntaSend webhook credits the coins even if the buyer
    // closes this page, so a timeout is not a failure.
    let tries = 0;
    const timer = setInterval(async () => {
      tries++;
      try {
        const s = await api('/api/coins/purchase/intasend/status/' + d.orderId);
        if (s.paid) {
          clearInterval(timer);
          msg.innerHTML = '<div class="success">✅ Payment confirmed! +' + s.packCoins + ' coins. Your balance is now ' + s.coins + ' coins.</div>';
          loadOverview();
        } else if (s.status === 'FAILED' || s.status === 'CANCELED') {
          clearInterval(timer);
          msg.innerHTML = '<div class="error">Payment failed. ' + (s.error || 'Check your M-Pesa balance and try again.') + '</div>';
        } else if (s.status === 'PARTIAL') {
          clearInterval(timer);
          msg.innerHTML = '<div class="error">Only part of the amount was paid — coins are not credited for partial payments. Pay the full pack amount to try again.</div>';
        } else if (tries >= 24) {
          clearInterval(timer);
          msg.innerHTML = '<p class="muted">Still waiting — if you paid, your coins will appear once IntaSend confirms it. You can leave this page.</p>';
        }
      } catch (_e) { /* keep polling; the webhook may still land */ }
    }, 5000);
  } catch (e) { msg.innerHTML = '<div class="error">' + e.message + '</div>'; }
});
$('#pay-payalo-btn').addEventListener('click', async () => {
  const msg = $('#payalo-msg'); msg.innerHTML = '';
  const amount = topupAmount();
  if (!Number.isFinite(amount) || amount < 5 || amount > 100000) { msg.innerHTML = '<div class="error">Enter an amount from KSh 5 to KSh 100,000.</div>'; return; }
  const phone = $('#mpesa-phone').value.trim();
  if (!phone) { msg.innerHTML = '<div class="error">Enter your M-Pesa number above first.</div>'; return; }
  msg.innerHTML = '<p class="muted">Sending STK Push…</p>';
  try {
    const d = await api('/api/coins/purchase/payalo', { method: 'POST', body: JSON.stringify({ amountKsh: amount, phone }) });
    msg.innerHTML = '<p class="muted">📲 STK Push sent to ' + phone + ' — enter your M-Pesa PIN on your phone. Confirmation can take a couple of minutes; you can leave this page and your coins will appear once Payalo confirms it.</p>';
    // Payalo asks for at most one status check every 2 minutes, so poll
    // on a 2-minute interval for up to ~10 minutes; the Payalo callback
    // credits the coins even if the buyer closes this page.
    let tries = 0;
    const timer = setInterval(async () => {
      tries++;
      try {
        const s = await api('/api/coins/purchase/payalo/status/' + d.orderId);
        if (s.paid) {
          clearInterval(timer);
          msg.innerHTML = '<div class="success">✅ Payment confirmed! +' + s.packCoins + ' coins. Your balance is now ' + s.coins + ' coins.</div>';
          loadOverview();
        } else if (s.status === 'failed') {
          clearInterval(timer);
          msg.innerHTML = '<div class="error">Payment failed. ' + (s.error || 'Check your M-Pesa balance and try again.') + '</div>';
        } else if (tries >= 5) {
          clearInterval(timer);
          msg.innerHTML = '<p class="muted">Still waiting — if you paid, your coins will appear once Payalo confirms it. You can leave this page.</p>';
        }
      } catch (_e) { /* keep polling; the callback may still land */ }
    }, 120000);
  } catch (e) { msg.innerHTML = '<div class="error">' + e.message + '</div>'; }
});

$('#pay-jambo-btn').addEventListener('click', async () => {
  const msg = $('#jambo-msg'); msg.innerHTML = '';
  const amount = topupAmount();
  if (!Number.isFinite(amount) || amount < 5 || amount > 100000) { msg.innerHTML = '<div class="error">Enter an amount from KSh 5 to KSh 100,000.</div>'; return; }
  const phone = $('#mpesa-phone').value.trim();
  if (!phone) { msg.innerHTML = '<div class="error">Enter your M-Pesa number above first.</div>'; return; }
  msg.innerHTML = '<p class="muted">Opening JamboPay checkout…</p>';
  try {
    const d = await api('/api/coins/purchase/jambopay', { method: 'POST', body: JSON.stringify({ amountKsh: amount, phone }) });
    if (d.error && !d.orderId) { msg.innerHTML = '<div class="error">' + d.error + '</div>'; return; }
    if (d.error) { msg.innerHTML = '<div class="error">' + d.error + '</div>'; return; }
    if (!d.checkoutUrl) { msg.innerHTML = '<div class="error">JamboPay did not return a checkout link.</div>'; return; }
    // JamboPay's checkout opens in a new tab so this page can keep
    // polling for the payment while the buyer pays there.
    const win = window.open(d.checkoutUrl, '_blank');
    msg.innerHTML = '<p class="muted">💳 JamboPay checkout opened' + (win ? '' : ' — if no tab opened, allow pop-ups and try again') + '. Pay with M-Pesa, Airtel or a card there. Waiting for confirmation…</p>';
    // Poll for up to ~10 minutes; the JamboPay IPN credits the coins
    // even if the buyer closes this page, so a timeout is not a failure.
    let tries = 0;
    const timer = setInterval(async () => {
      tries++;
      try {
        const s = await api('/api/coins/purchase/jambopay/status/' + d.orderId);
        if (s.paid) {
          clearInterval(timer);
          msg.innerHTML = '<div class="success">✅ Payment confirmed! +' + s.packCoins + ' coins. Your balance is now ' + s.coins + ' coins.</div>';
          loadOverview();
        } else if (s.status === 'FAILED' || s.status === 'CANCELLED' || s.status === 'EXPIRED') {
          clearInterval(timer);
          msg.innerHTML = '<div class="error">Payment failed or was cancelled. Check your M-Pesa balance and try again.</div>';
        } else if (tries >= 120) {
          clearInterval(timer);
          msg.innerHTML = '<p class="muted">Still waiting — if you paid, your coins will appear once JamboPay confirms it. You can leave this page.</p>';
        }
      } catch (_e) { /* keep polling; the IPN may still land */ }
    }, 5000);
  } catch (e) { msg.innerHTML = '<div class="error">' + e.message + '</div>'; }
});
$('#pay-ipay-btn').addEventListener('click', async () => {
  const msg = $('#ipay-msg'); msg.innerHTML = '';
  const amount = topupAmount();
  if (!Number.isFinite(amount) || amount < 5 || amount > 100000) { msg.innerHTML = '<div class="error">Enter an amount from KSh 5 to KSh 100,000.</div>'; return; }
  const phone = $('#mpesa-phone').value.trim();
  if (!phone) { msg.innerHTML = '<div class="error">Enter your M-Pesa number above first.</div>'; return; }
  msg.innerHTML = '<p class="muted">Sending STK Push…</p>';
  try {
    const d = await api('/api/coins/purchase/ipay', { method: 'POST', body: JSON.stringify({ amountKsh: amount, phone }) });
    if (d.error && !d.orderId) { msg.innerHTML = '<div class="error">' + d.error + '</div>'; return; }
    if (d.error) { msg.innerHTML = '<div class="error">' + d.error + '</div>'; return; }
    msg.innerHTML = '<p class="muted">📲 STK Push sent to ' + phone + ' — enter your M-Pesa PIN on your phone. Waiting for confirmation…</p>';
    // Poll for up to ~2 minutes; the iPay callback credits the coins
    // even if the buyer closes this page, so a timeout is not a failure.
    let tries = 0;
    const timer = setInterval(async () => {
      tries++;
      try {
        const s = await api('/api/coins/purchase/ipay/status/' + d.orderId);
        if (s.paid) {
          clearInterval(timer);
          msg.innerHTML = '<div class="success">✅ Payment confirmed! +' + s.packCoins + ' coins. Your balance is now ' + s.coins + ' coins.</div>';
          loadOverview();
        } else if (tries >= 24) {
          clearInterval(timer);
          msg.innerHTML = '<p class="muted">Still waiting — if you paid, your coins will appear once iPay confirms it. You can leave this page.</p>';
        }
      } catch (_e) { /* keep polling; the callback may still land */ }
    }, 5000);
  } catch (e) { msg.innerHTML = '<div class="error">' + e.message + '</div>'; }
});

$('#addbot-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const msg = $('#addbot-msg'); msg.innerHTML = '';
  try {
    await api('/api/add-bot', { method: 'POST', body: JSON.stringify(Object.fromEntries(fd)) });
    msg.innerHTML = '<div class="success">Submitted. All bots are reviewed before listing.</div>';
    e.target.reset();
  } catch (err) { msg.innerHTML = '<div class="error">' + err.message + '</div>'; }
});

let minibotPoll = null;
async function loadMinibots() {
  try {
    const d = await api('/api/minibot');
    const list = $('#minibot-list');
    if (!d.minibots.length) { list.innerHTML = '<p class="muted" style="font-size:13px">No MiniBots yet. Get your first pair code above.</p>'; return; }
    const statusLabel = { waiting: '⏳ Waiting to link', connected: '✅ Connected', logged_out: '⚠️ Logged out', expired: '⌛ Code expired', failed: '❌ Failed' };
    list.innerHTML = d.minibots.map((m) => (
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 0;border-top:1px solid var(--border)">' +
      '<div><b>' + m.bot_name + '</b><br><span class="muted" style="font-size:12px">+' + m.phone + ' · ' + (statusLabel[m.status] || m.status) + '</span></div>' +
      '<button class="btn btn-ghost" data-minibot-delete="' + m.id + '" style="padding:6px 12px">Delete</button></div>'
    )).join('');
    list.querySelectorAll('[data-minibot-delete]').forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm('Delete this MiniBot? It will be logged out of WhatsApp.')) return;
        await api('/api/minibot/' + btn.getAttribute('data-minibot-delete'), { method: 'DELETE' });
        loadMinibots();
      };
    });
  } catch (e) { $('#minibot-list').innerHTML = '<div class="error">' + e.message + '</div>'; }
}

$('#minibot-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const btn = $('#minibot-submit');
  btn.disabled = true;
  btn.textContent = 'Getting your code…';
  $('#minibot-result').innerHTML = '<p class="muted" style="text-align:center;font-size:13px">Asking WhatsApp for your code — this takes a few seconds…</p>';
  try {
    const d = await api('/api/minibot', { method: 'POST', body: JSON.stringify({ botName: fd.get('botName'), phone: fd.get('phone') }) });
    $('#minibot-result').innerHTML = '<div class="pair">' + d.pairCode + '</div>' +
      '<p class="muted" style="text-align:center;font-size:12px" id="minibot-status">Enter this code in WhatsApp → Linked Devices → Link a Device. Expires ' + new Date(d.expiresAt).toLocaleTimeString() + '.</p>';
    // Poll until the MiniBot links (or the code expires).
    if (minibotPoll) clearInterval(minibotPoll);
    minibotPoll = setInterval(async () => {
      try {
        const s = await api('/api/minibot/' + d.id);
        if (s.status === 'connected') {
          clearInterval(minibotPoll);
          const el = $('#minibot-status');
          if (el) el.innerHTML = '✅ <b>Connected!</b> Your MiniBot is online — try sending it <b>.menu</b> on WhatsApp.';
          loadMinibots();
        } else if (s.status !== 'waiting') {
          clearInterval(minibotPoll);
          const el = $('#minibot-status');
          if (el) el.textContent = 'This code is no longer valid (' + s.status + '). Request a new one.';
          loadMinibots();
        }
      } catch (_) { clearInterval(minibotPoll); }
    }, 3000);
    loadMinibots();
  } catch (err) { $('#minibot-result').innerHTML = '<div class="error">' + err.message + '</div>'; }
  btn.disabled = false;
  btn.textContent = 'Get Pair Code';
});

$('#contact-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const msg = $('#contact-msg'); msg.innerHTML = '';
  try {
    await api('/api/contact', { method: 'POST', body: JSON.stringify(Object.fromEntries(fd)) });
    msg.innerHTML = '<div class="success">Message saved. We will get back to you.</div>';
    e.target.reset();
  } catch (err) { msg.innerHTML = '<div class="error">' + err.message + '</div>'; }
});

// --- Admin (visible only when the logged-in user is an admin) ---------------
let adminUsers = [];
let adminCodes = [];
let adminTab = 'bots';

function adminApi(path, opts = {}) { return api('/api/admin' + path, opts); }
function showAdminTab(tab) {
  adminTab = tab;
  ['bots', 'users', 'packs', 'codes', 'reports', 'deployments', 'workers'].forEach((t) => {
    $('#atab-' + t).classList.toggle('hidden', t !== tab);
  });
  $$('#admin-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.atab === tab));
  if (tab === 'bots') loadAdminBots();
  if (tab === 'users') { loadAdminUsers(); loadAdminTxns(); }
  if (tab === 'packs') loadAdminPacks();
  if (tab === 'codes') loadAdminCodes();
  if (tab === 'reports') loadAdminReports();
  if (tab === 'deployments') loadAdminDeployments();
  if (tab === 'workers') loadAdminWorkers();
}
$('#admin-tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  showAdminTab(b.dataset.atab);
});

async function loadAdmin() {
  try {
    const d = await adminApi('/overview');
    $('#admin-overview').innerHTML = '<div class="stats">' +
      '<div class="stat"><div class="lbl">Users</div><div class="val">' + d.users + '</div></div>' +
      '<div class="stat"><div class="lbl">Bots</div><div class="val">' + d.bots + '</div></div>' +
      '<div class="stat"><div class="lbl">Active Deployments</div><div class="val">' + d.activeDeployments + '</div></div>' +
      '<div class="stat"><div class="lbl">Coins in circulation</div><div class="val">' + d.coinsInCirculation + '</div></div></div>' +
      '<p class="muted" style="font-size:12px">Total deployments: ' + d.totalDeployments + ' · Pending bot submissions: ' + d.pendingBotSubmissions + '</p>';
  } catch (e) {
    $('#admin-overview').innerHTML = '<div class="error">' + e.message + '</div>';
  }
  showAdminTab(adminTab);
}

async function loadAdminBots() {
  try {
    const d = await adminApi('/bots');
    $('#admin-bot-list').innerHTML = d.bots.map((b) => `
      <div class="bot"><h3>${b.name}</h3><div class="ver">${b.version} · ${b.sessionPrefix || ''}</div>
      <p>${b.description}</p><p class="muted" style="font-size:12px">${(b.priceCoins != null ? b.priceCoins : 30)} coins / ${(b.durationDays != null ? b.durationDays : 30)} days · ${b.startCommand || 'node .'} · ${b.memoryMb != null ? b.memoryMb : 512} MB · ${b.engine || 'docker'}</p><p class="muted" style="font-size:12px;word-break:break-all">${b.repoUrl}</p>${b.pairSiteUrl ? `<p class="muted" style="font-size:12px;word-break:break-all">🔗 Pairing site: ${b.pairSiteUrl}</p>` : '<p class="muted" style="font-size:12px">No pairing site set — users see no "Get Session ID" button for this bot.</p>'}
      <div class="row" style="flex-wrap:wrap;gap:6px;margin-top:10px">
        <button class="btn" onclick="editAdminBot('${b.id}')">Edit</button>
        <button class="btn btn-red" onclick="deleteAdminBot('${b.id}','${b.name}')">Delete</button>
      </div></div>`).join('') || '<p class="muted">No bots yet. Add the first one above.</p>';
  } catch (e) { $('#admin-bot-list').innerHTML = '<div class="error">' + e.message + '</div>'; }
}
window.editAdminBot = async function (id) {
  try {
    const d = await adminApi('/bots');
    const b = d.bots.find((x) => x.id === id); if (!b) return;
    const f = $('#admin-bot-form');
    f.name.value = b.name; f.version.value = b.version; f.description.value = b.description;
    f.repoUrl.value = b.repoUrl; f.sessionPrefix.value = b.sessionPrefix || '';
    if (f.pairSiteUrl) f.pairSiteUrl.value = b.pairSiteUrl || '';
    f.needsOwnerNumber.checked = !!b.needsOwnerNumber; f.hasToggles.checked = !!b.hasToggles;
    if (f.platformShim) f.platformShim.checked = !!b.platformShim;
    if (f.platformLabel) f.platformLabel.value = b.platformLabel || '';
    if (f.priceCoins) f.priceCoins.value = b.priceCoins != null ? b.priceCoins : 30;
    if (f.durationDays) f.durationDays.value = b.durationDays != null ? b.durationDays : 30;
    if (f.startCommand) f.startCommand.value = b.startCommand || 'node .';
    if (f.memoryMb) f.memoryMb.value = b.memoryMb != null ? b.memoryMb : 512;
    if (f.engine) f.engine.value = b.engine || 'docker';
    if (f.runEnv) f.runEnv.value = b.runEnv && Object.keys(b.runEnv).length ? Object.entries(b.runEnv).map(([k, v]) => k + '=' + v).join('\n') : '';
    $('#admin-bot-edit-id').value = id;
    $('#admin-bot-submit').textContent = 'Save Changes';
    $('#admin-bot-cancel').classList.remove('hidden');
    f.scrollIntoView({ behavior: 'smooth' });
  } catch (e) { $('#admin-bot-msg').innerHTML = '<div class="error">' + e.message + '</div>'; }
};
$('#admin-bot-cancel').addEventListener('click', () => {
  $('#admin-bot-form').reset(); $('#admin-bot-edit-id').value = '';
  $('#admin-bot-submit').textContent = 'Add Bot'; $('#admin-bot-cancel').classList.add('hidden');
});
window.deleteAdminBot = async function (id, name) {
  if (!confirm('Delete ' + name + '? This is blocked if it has active deployments.')) return;
  try { await adminApi('/bots/' + id, { method: 'DELETE' }); loadAdminBots(); }
  catch (e) { $('#admin-bot-msg').innerHTML = '<div class="error">' + e.message + '</div>'; }
};
$('#admin-bot-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const msg = $('#admin-bot-msg'); msg.innerHTML = '';
  const editId = fd.get('editId');
  const body = {
    name: fd.get('name'), version: fd.get('version'), description: fd.get('description'),
    repoUrl: fd.get('repoUrl'), sessionPrefix: fd.get('sessionPrefix') || '',
    pairSiteUrl: fd.get('pairSiteUrl') || '',
    needsOwnerNumber: !!fd.get('needsOwnerNumber'), hasToggles: !!fd.get('hasToggles'),
    platformShim: !!fd.get('platformShim'),
    platformLabel: fd.get('platformLabel') || '',
    priceCoins: Number(fd.get('priceCoins')), durationDays: Number(fd.get('durationDays')),
    startCommand: fd.get('startCommand') || 'node .',
    memoryMb: Number(fd.get('memoryMb')), engine: fd.get('engine') || 'docker',
    runEnv: fd.get('runEnv') || '',
  };
  try {
    if (editId) {
      await adminApi('/bots/' + editId, { method: 'PUT', body: JSON.stringify(body) });
      msg.innerHTML = '<div class="success">Bot updated.</div>';
    } else {
      const d = await adminApi('/bots', { method: 'POST', body: JSON.stringify(body) });
      msg.innerHTML = '<div class="success">Bot added: ' + d.bot.name + ' — it now appears in the Deploy catalog.</div>';
    }
    e.target.reset(); $('#admin-bot-edit-id').value = '';
    $('#admin-bot-submit').textContent = 'Add Bot'; $('#admin-bot-cancel').classList.add('hidden');
    loadAdminBots();
  } catch (err) { msg.innerHTML = '<div class="error">' + err.message + '</div>'; }
});

async function loadAdminUsers() {
  const q = $('#admin-user-search').value.trim();
  try {
    const d = await adminApi('/users' + (q ? '?search=' + encodeURIComponent(q) : ''));
    adminUsers = d.users;
    $('#admin-user-list').innerHTML = adminUsers.map((u) => `
      <div class="bot"><h3>${u.email}</h3><div class="ver">${u.role}${u.activeApps ? ' · ' + u.activeApps + ' active app(s)' : ''} · joined ${new Date(u.createdAt).toLocaleDateString()}</div>
      <p><b>${u.coins} coins</b></p>
      <div class="row" style="flex-wrap:wrap;gap:6px">
        <input type="number" id="coins-amt-${u.id}" placeholder="Amount (+/-)" style="max-width:130px">
        <input type="text" id="coins-reason-${u.id}" placeholder="Reason" style="max-width:160px">
        <button class="btn btn-green" onclick="giveCoins(${u.id})">Give / Take Coins</button>
        <button class="btn" onclick="giveCodeForUser(${u.id}, '${u.email}')">Give a redeem code</button>
      </div>
      <div id="user-msg-${u.id}"></div>
      <div id="user-code-${u.id}"></div>
      </div>`).join('') || '<p class="muted">No users match that search.</p>';
  } catch (e) { $('#admin-user-list').innerHTML = '<div class="error">' + e.message + '</div>'; }
}
$('#admin-user-search').addEventListener('input', () => loadAdminUsers());
window.giveCoins = async function (userId) {
  const amount = Number(document.getElementById('coins-amt-' + userId).value);
  const reason = document.getElementById('coins-reason-' + userId).value;
  const msg = document.getElementById('user-msg-' + userId);
  try {
    const d = await adminApi('/users/' + userId + '/coins', { method: 'POST', body: JSON.stringify({ amount, reason }) });
    msg.innerHTML = '<div class="success">' + (amount > 0 ? 'Gave +' : 'Took ') + amount + ' coins. New balance: ' + d.user.coins + '</div>';
    loadAdminUsers(); loadAdminTxns();
  } catch (e) { msg.innerHTML = '<div class="error">' + e.message + '</div>'; }
};
// Give a redeem code to one user: creates a code (auto-generated, 30 coins,
// single use, note = that user) and shows it to copy/share with them.
window.giveCodeForUser = async function (userId, email) {
  const out = document.getElementById('user-code-' + userId);
  const coins = Number(prompt('How many coins should the redeem code be worth?', '30') || '30');
  if (!coins || coins <= 0) return;
  try {
    const d = await adminApi('/coins/redeem-codes/for-user', {
      method: 'POST', body: JSON.stringify({ userId, coins, maxUses: 1 }),
    });
    out.innerHTML = '<div class="success">Code for ' + email + ': <b>' + d.code + '</b> (' + d.coins + ' coins, single use). ' +
      '<button class="btn" onclick="navigator.clipboard.writeText(\'' + d.code + '\')">Copy code</button></div>';
    loadAdminCodes();
  } catch (e) { out.innerHTML = '<div class="error">' + e.message + '</div>'; }
};
async function loadAdminTxns() {
  try {
    const d = await adminApi('/coins/transactions');
    $('#admin-txns').innerHTML = d.transactions.length === 0 ? '<p class="muted">No coin transactions yet.</p>' : d.transactions.slice(0, 20).map((t) =>
      `<div class="bot" style="padding:10px 14px"><b>${t.amount > 0 ? '+' : ''}${t.amount} coins</b> → ${t.user_email} <span class="muted">by ${t.admin_email} · ${t.reason} · ${new Date(t.created_at).toLocaleString()}</span></div>`).join('');
  } catch (e) { $('#admin-txns').innerHTML = '<div class="error">' + e.message + '</div>'; }
}

// Payment reports — users paste an M-Pesa message when a payment went
// through but the coins didn't land. The admin credits or rejects them.
async function loadAdminReports() {
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  try {
    const d = await adminApi('/coins/payment-reports');
    $('#admin-reports-list').innerHTML = d.reports.map((r) => {
      const coins = r.amountKsh != null ? Math.floor(r.amountKsh * 0.6) : null;
      return `<div class="bot"><h3>${esc(r.mpesaCode || 'No code')} · KSh ${r.amountKsh != null ? r.amountKsh : '?'}${coins != null ? ' → ' + coins + ' coins' : ''} · ${r.status}</h3>
      <div class="ver">${esc(r.userEmail)}${r.userName ? ' (' + esc(r.userName) + ')' : ''} · ${new Date(r.createdAt).toLocaleString()}</div>
      <p class="muted" style="font-size:12px;white-space:pre-wrap">${esc(r.message)}</p>
      ${r.adminNote ? '<p class="muted" style="font-size:12px">Note: ' + esc(r.adminNote) + '</p>' : ''}
      ${r.status === 'pending' ? `<div class="row" style="flex-wrap:wrap;gap:6px;margin-top:10px">
        <button class="btn btn-green" onclick="creditReport(${r.id})">Credit${coins != null ? ' ' + coins + ' coins' : ''}</button>
        <button class="btn btn-red" onclick="rejectReport(${r.id})">Reject</button>
      </div>` : ''}
      </div>`;
    }).join('') || '<p class="muted">No payment reports.</p>';
  } catch (e) { $('#admin-reports-list').innerHTML = '<div class="error">' + e.message + '</div>'; }
}
window.creditReport = async function (id) {
  try { const d = await adminApi('/coins/payment-reports/' + id + '/credit', { method: 'POST' }); $('#admin-reports-msg').innerHTML = '<div class="success">Credited ' + d.coins + ' coins.</div>'; loadAdminReports(); }
  catch (e) { $('#admin-reports-msg').innerHTML = '<div class="error">' + e.message + '</div>'; }
};
window.rejectReport = async function (id) {
  if (!confirm('Reject this payment report?')) return;
  try { await adminApi('/coins/payment-reports/' + id + '/reject', { method: 'POST', body: JSON.stringify({}) }); loadAdminReports(); }
  catch (e) { $('#admin-reports-msg').innerHTML = '<div class="error">' + e.message + '</div>'; }
};

async function loadAdminCodes() {
  try {
    const d = await adminApi('/coins/redeem-codes');
    const r = await adminApi('/coins/redemptions');
    adminCodes = d.codes;
    const byCode = {};
    r.redemptions.forEach((x) => { (byCode[x.code] = byCode[x.code] || []).push(x); });
    $('#admin-code-list').innerHTML = adminCodes.map((c) => {
      const redeemed = byCode[c.code] || [];
      return `<div class="bot"><h3>${c.code} ${c.active ? '' : '· DISABLED'}</h3>
      <div class="ver">${c.coins} coins · Used ${c.uses} / ${c.unlimited ? 'Unlimited' : c.maxUses}${c.note ? ' · ' + c.note : ''}</div>
      ${redeemed.length ? '<p class="muted" style="font-size:12px">Redeemed by: ' + redeemed.map((x) => x.userEmail + ' (' + new Date(x.redeemedAt).toLocaleString() + ')').join(', ') + '</p>' : '<p class="muted" style="font-size:12px">Not redeemed yet.</p>'}
      <div class="row" style="flex-wrap:wrap;gap:6px;margin-top:10px">
        <button class="btn" onclick="navigator.clipboard.writeText('${c.code}')">Copy code</button>
        <button class="btn" onclick="toggleCode('${c.code}', ${c.active ? 0 : 1})">${c.active ? 'Disable' : 'Enable'}</button>
        <button class="btn btn-red" onclick="deleteCode('${c.code}')">Delete</button>
      </div></div>`;
    }).join('') || '<p class="muted">No redeem codes yet.</p>';
  } catch (e) { $('#admin-code-list').innerHTML = '<div class="error">' + e.message + '</div>'; }
}
window.toggleCode = async function (code, active) {
  try { await adminApi('/coins/redeem-codes/' + code, { method: 'PATCH', body: JSON.stringify({ active: !!active }) }); loadAdminCodes(); }
  catch (e) { $('#admin-code-msg').innerHTML = '<div class="error">' + e.message + '</div>'; }
};
window.deleteCode = async function (code) {
  if (!confirm('Delete redeem code ' + code + '?')) return;
  try { await adminApi('/coins/redeem-codes/' + code, { method: 'DELETE' }); loadAdminCodes(); }
  catch (e) { $('#admin-code-msg').innerHTML = '<div class="error">' + e.message + '</div>'; }
};
$('#admin-code-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const msg = $('#admin-code-msg'); msg.innerHTML = '';
  try {
    const d = await adminApi('/coins/redeem-codes', {
      method: 'POST',
      body: JSON.stringify({
        code: fd.get('code') || '',
        coins: Number(fd.get('coins')),
        maxUses: Number(fd.get('maxUses')) || 1,
        unlimited: !!fd.get('unlimited'),
        note: fd.get('note') || '',
      }),
    });
    msg.innerHTML = '<div class="success">Code created: <b>' + d.code + '</b> (' + d.coins + ' coins, ' + (d.unlimited ? 'unlimited uses' : 'max ' + d.maxUses + ' use(s)') + '). ' +
      '<button class="btn" onclick="navigator.clipboard.writeText(\'' + d.code + '\')">Copy code</button></div>';
    e.target.reset(); loadAdminCodes();
  } catch (err) { msg.innerHTML = '<div class="error">' + err.message + '</div>'; }
});

// --- Admin Top-Up Prices (coin packs) ---
let adminPacks = [];
async function loadAdminPacks() {
  try {
    const d = await adminApi('/coins/packs');
    adminPacks = d.packs;
    $('#admin-pack-list').innerHTML = adminPacks.map((p) => `
      <div class="bot"><h3>${p.coins} Coins ${p.popular ? '· POPULAR' : ''} ${p.active ? '' : '· HIDDEN'}</h3>
      <div class="ver">KSh ${p.priceKsh} · KSh ${(p.priceKsh / p.coins).toFixed(2)} per coin${p.label ? ' · ' + p.label : ''}</div>
      <div class="row" style="flex-wrap:wrap;gap:6px;margin-top:10px">
        <button class="btn" onclick="editAdminPack(${p.id})">Edit</button>
        <button class="btn" onclick="togglePack(${p.id}, ${p.active ? 0 : 1})">${p.active ? 'Hide' : 'Show'}</button>
        <button class="btn btn-red" onclick="deletePack(${p.id}, ${p.coins})">Delete</button>
      </div></div>`).join('') || '<p class="muted">No top-up packs yet.</p>';
  } catch (e) { $('#admin-pack-list').innerHTML = '<div class="error">' + e.message + '</div>'; }
}
window.editAdminPack = function (id) {
  const p = adminPacks.find((x) => x.id === id); if (!p) return;
  const f = $('#admin-pack-form');
  f.coins.value = p.coins; f.priceKsh.value = p.priceKsh; f.label.value = p.label || '';
  f.popular.checked = !!p.popular; f.active.checked = !!p.active; f.sortOrder.value = p.sortOrder != null ? p.sortOrder : 0;
  $('#admin-pack-edit-id').value = p.id;
  $('#admin-pack-submit').textContent = 'Save Changes';
  $('#admin-pack-cancel').classList.remove('hidden');
};
window.togglePack = async function (id, active) {
  const p = adminPacks.find((x) => x.id === id); if (!p) return;
  try { await adminApi('/coins/packs/' + id, { method: 'PUT', body: JSON.stringify({ ...p, active: !!active }) }); loadAdminPacks(); }
  catch (e) { $('#admin-pack-msg').innerHTML = '<div class="error">' + e.message + '</div>'; }
};
window.deletePack = async function (id, coins) {
  if (!confirm('Delete the ' + coins + ' coins pack?')) return;
  try { await adminApi('/coins/packs/' + id, { method: 'DELETE' }); loadAdminPacks(); }
  catch (e) { $('#admin-pack-msg').innerHTML = '<div class="error">' + e.message + '</div>'; }
};
$('#admin-pack-cancel').addEventListener('click', () => {
  $('#admin-pack-form').reset(); $('#admin-pack-edit-id').value = '';
  $('#admin-pack-submit').textContent = 'Add Pack'; $('#admin-pack-cancel').classList.add('hidden');
});
$('#admin-pack-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const msg = $('#admin-pack-msg'); msg.innerHTML = '';
  const body = {
    coins: Number(fd.get('coins')),
    priceKsh: Number(fd.get('priceKsh')),
    label: fd.get('label') || '',
    popular: !!fd.get('popular'),
    active: !!fd.get('active'),
    sortOrder: Number(fd.get('sortOrder')) || 0,
  };
  try {
    const editId = $('#admin-pack-edit-id').value;
    if (editId) await adminApi('/coins/packs/' + editId, { method: 'PUT', body: JSON.stringify(body) });
    else await adminApi('/coins/packs', { method: 'POST', body: JSON.stringify(body) });
    msg.innerHTML = '<div class="success">Saved — ' + body.coins + ' coins now costs KSh ' + body.priceKsh + '. Users see it on Purchase Coins straight away.</div>';
    e.target.reset(); $('#admin-pack-edit-id').value = '';
    $('#admin-pack-submit').textContent = 'Add Pack'; $('#admin-pack-cancel').classList.add('hidden');
    loadAdminPacks();
  } catch (err) { msg.innerHTML = '<div class="error">' + err.message + '</div>'; }
});

// --- Admin Workers (one website, many machines) ---
async function loadAdminWorkers() {
  try {
    const d = await adminApi('/workers');
    $('#admin-worker-list').innerHTML = d.workers.length === 0
      ? '<p class="muted">No workers yet. Deploys run on this central VPS ("local") until you add one. See docs/MULTI_WORKER.md in the project for the setup steps.</p>'
      : d.workers.map((w) => `
      <div class="bot"><h3>${w.name}</h3>
      <div class="ver">${w.type} · ${w.status} · ${w.usedRamMb} / ${w.totalRamMb} MB used · ${w.activeApps} active app(s) · free ${w.freeRamMb} MB</div>
      <p class="muted" style="font-size:12px;word-break:break-all">${w.baseUrl}</p>
      <p class="muted" style="font-size:12px">Worker secret: ${w.apiKeyMasked}${w.machineId ? ' · Machine: ' + w.machineId : ''}${w.lastSeenAt ? ' · Last seen: ' + new Date(w.lastSeenAt).toLocaleString() : ''} · ${w.enabled ? 'Enabled' : 'Disabled'}</p>
      <p class="muted" style="font-size:12px">InstaBox: ${w.instaboxApiKeySet ? 'key set (' + (w.instaboxApiKeyMasked || '••••') + ')' : 'no key'}</p>
      <div id="instabox-status-${w.id}"></div>
      <div class="row" style="flex-wrap:wrap;gap:6px;margin-top:10px">
        <button class="btn" onclick="pingAdminWorker(${w.id})">Ping</button>
        <button class="btn" onclick="checkInstaBoxWorker(${w.id})">Check InstaBox</button>
        <button class="btn" onclick="editAdminWorker(${w.id})">Edit</button>
        <button class="btn" onclick="toggleAdminWorker(${w.id}, ${w.enabled ? 0 : 1})">${w.enabled ? 'Disable' : 'Enable'}</button>
        <button class="btn btn-red" onclick="deleteAdminWorker(${w.id}, '${w.name}')">Delete</button>
      </div></div>`).join('');
  } catch (e) { $('#admin-worker-list').innerHTML = '<div class="error">' + e.message + '</div>'; }
}
window.pingAdminWorker = async function (id) {
  try { await adminApi('/workers/' + id + '/ping', { method: 'POST', body: '{}' }); loadAdminWorkers(); }
  catch (e) { $('#admin-worker-msg').innerHTML = '<div class="error">' + e.message + '</div>'; }
};
window.checkInstaBoxWorker = async function (id) {
  const box = $('#instabox-status-' + id);
  if (box) box.innerHTML = '<p class="muted" style="font-size:12px">Checking InstaBox…</p>';
  try {
    const d = await adminApi('/workers/' + id + '/instabox-status');
    const s = d.instabox || {};
    const bits = ['State: ' + (s.state || 'unknown')];
    if (s.runWindow) bits.push('Run window: ' + s.runWindow);
    if (s.cooldownUntil) bits.push('Cooldown until: ' + s.cooldownUntil);
    if (s.autoSuspendedAt) bits.push('Auto-suspended: ' + s.autoSuspendedAt);
    if (box) box.innerHTML = '<p class="muted" style="font-size:12px">InstaBox: ' + bits.join(' · ') + '</p>';
  } catch (e) {
    if (box) box.innerHTML = '<div class="error">' + e.message + '</div>';
    else $('#admin-worker-msg').innerHTML = '<div class="error">' + e.message + '</div>';
  }
};
window.editAdminWorker = async function (id) {
  try {
    const d = await adminApi('/workers');
    const w = d.workers.find((x) => x.id === id); if (!w) return;
    const f = $('#admin-worker-form');
    f.name.value = w.name; f.type.value = w.type; f.baseUrl.value = w.baseUrl;
    f.machineId.value = w.machineId || ''; f.totalRamMb.value = w.totalRamMb;
    f.apiKey.value = '';
    f.apiKey.placeholder = 'Leave blank to keep the current secret (' + w.apiKeyMasked + ')';
    f.apiKey.required = false;
    if (f.instaboxApiKey) {
      f.instaboxApiKey.value = '';
      f.instaboxApiKey.placeholder = w.instaboxApiKeySet
        ? 'Leave blank to keep the current key (' + (w.instaboxApiKeyMasked || '••••') + ')'
        : 'ibk_…';
    }
    $('#admin-worker-edit-id').value = id;
    $('#admin-worker-submit').textContent = 'Save Changes';
    $('#admin-worker-cancel').classList.remove('hidden');
    f.scrollIntoView({ behavior: 'smooth' });
  } catch (e) { $('#admin-worker-msg').innerHTML = '<div class="error">' + e.message + '</div>'; }
};
window.toggleAdminWorker = async function (id, enabled) {
  try { await adminApi('/workers/' + id, { method: 'PUT', body: JSON.stringify({ enabled: !!enabled }) }); loadAdminWorkers(); }
  catch (e) { $('#admin-worker-msg').innerHTML = '<div class="error">' + e.message + '</div>'; }
};
window.deleteAdminWorker = async function (id, name) {
  if (!confirm('Delete worker ' + name + '? This is blocked if it has active deployments.')) return;
  try { await adminApi('/workers/' + id, { method: 'DELETE' }); loadAdminWorkers(); }
  catch (e) { $('#admin-worker-msg').innerHTML = '<div class="error">' + e.message + '</div>'; }
};
$('#admin-worker-cancel').addEventListener('click', () => {
  const f = $('#admin-worker-form');
  f.reset(); $('#admin-worker-edit-id').value = '';
  f.apiKey.placeholder = 'A long random secret'; f.apiKey.required = true;
  if (f.instaboxApiKey) f.instaboxApiKey.placeholder = 'ibk_…';
  $('#admin-worker-submit').textContent = 'Add Worker'; $('#admin-worker-cancel').classList.add('hidden');
});
$('#admin-worker-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const msg = $('#admin-worker-msg'); msg.innerHTML = '';
  const editId = fd.get('editId');
  const body = {
    name: fd.get('name'), type: fd.get('type'), baseUrl: fd.get('baseUrl'),
    machineId: fd.get('machineId') || '', totalRamMb: Number(fd.get('totalRamMb')),
  };
  // On edit, a blank secret means "keep the current one"; the API keeps the
  // stored secret when no new one is sent, so only send it when filled in.
  // Same for the InstaBox API key — blank on edit keeps the current key.
  if (fd.get('apiKey')) body.apiKey = fd.get('apiKey');
  if (fd.get('instaboxApiKey')) body.instaboxApiKey = fd.get('instaboxApiKey');
  if (!editId && !body.apiKey) { msg.innerHTML = '<div class="error">Worker secret is required.</div>'; return; }
  try {
    if (editId) {
      await adminApi('/workers/' + editId, { method: 'PUT', body: JSON.stringify(body) });
      msg.innerHTML = '<div class="success">Worker updated.</div>';
    } else {
      const d = await adminApi('/workers', { method: 'POST', body: JSON.stringify(body) });
      msg.innerHTML = '<div class="success">Worker added: ' + d.worker.name + '. Ping it to check it answers.</div>';
    }
    const f = e.target; f.reset(); $('#admin-worker-edit-id').value = '';
    f.apiKey.placeholder = 'A long random secret'; f.apiKey.required = true;
    if (f.instaboxApiKey) f.instaboxApiKey.placeholder = 'ibk_…';
    $('#admin-worker-submit').textContent = 'Add Worker'; $('#admin-worker-cancel').classList.add('hidden');
    loadAdminWorkers();
  } catch (err) { msg.innerHTML = '<div class="error">' + err.message + '</div>'; }
});

async function loadAdminDeployments() {
  try {
    const d = await adminApi('/deployments');
    $('#admin-deployment-list').innerHTML = d.deployments.map((x) => `
      <div class="bot"><h3>${x.appName}</h3><div class="ver">${x.botName} · ${x.userEmail} · ${x.status} · worker: ${x.workerName || 'local'} · ${x.pricePaidCoins != null ? x.pricePaidCoins : 30} coins paid / ${x.durationDays != null ? x.durationDays : 30} days · expires ${new Date(x.expiresAt).toLocaleDateString()}</div>
      <div class="row" style="flex-wrap:wrap;gap:6px;margin-top:10px">
        <button class="btn" onclick="adminStopDeployment(${x.id})">Stop</button>
        <button class="btn btn-red" onclick="adminDeleteDeployment(${x.id})">Delete</button>
      </div></div>`).join('') || '<p class="muted">No deployments yet.</p>';
  } catch (e) { $('#admin-deployment-list').innerHTML = '<div class="error">' + e.message + '</div>'; }
}
window.adminStopDeployment = async function (id) {
  try { await adminApi('/deployments/' + id + '/stop', { method: 'POST', body: '{}' }); loadAdminDeployments(); }
  catch (e) { alert(e.message); }
};
window.adminDeleteDeployment = async function (id) {
  if (!confirm('Delete this deployment? The bot will be stopped and removed.')) return;
  try { await adminApi('/deployments/' + id, { method: 'DELETE' }); loadAdminDeployments(); }
  catch (e) { alert(e.message); }
};

// Boot: if a token is saved, go straight to the dashboard; otherwise landing.
// Also handles the OAuth return: ?oauth_token= (logged in), ?oauth_pending=
// (new user — pick a username), ?oauth_error= (show the reason on the login view).
(async () => {
  // Which OAuth providers are actually configured on this backend.
  try { oauthConfigured = await api('/api/auth/oauth/config'); } catch (_e) { /* backend down — login form will surface it */ }
  const params = new URLSearchParams(window.location.search);
  const oauthToken = params.get('oauth_token');
  const oauthPending = params.get('oauth_pending');
  const oauthErrorMsg = params.get('oauth_error');
  // Clean the OAuth query out of the address bar (tokens must not linger in history).
  if (oauthToken || oauthPending || oauthErrorMsg) {
    window.history.replaceState({}, '', window.location.pathname);
  }
  if (oauthToken) {
    token = oauthToken;
    localStorage.setItem('varnox_token', token);
    try { await api('/api/me'); enterDashboard(); return; }
    catch (_e) { token = null; localStorage.removeItem('varnox_token'); }
  }
  if (oauthPending) {
    pendingOAuthToken = oauthPending;
    pendingProvider = params.get('oauth_provider') || null;
    const email = params.get('oauth_email') || '';
    $('#username-subtitle').textContent = 'You signed in with ' +
      (pendingProvider ? providerLabel(pendingProvider) : 'Google/GitHub') +
      (email ? ' as ' + email : '') + ' — now pick a username to finish.';
    show('login'); showAuthView('username');
    return;
  }
  if (oauthErrorMsg) { oauthError(oauthErrorMsg); return; }
  loadLandingPacks();
  if (token) {
    try { await api('/api/me'); enterDashboard(); return; }
    catch (_e) { token = null; localStorage.removeItem('varnox_token'); }
  }
  show('landing');
})();
