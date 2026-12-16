// Real Google + GitHub OAuth login (no extra npm dependencies).
// Uses Node's built-in fetch + crypto, and jsonwebtoken (already a dep)
// for the short-lived state / pending tokens.
//
// Flow:
//   1. User taps "Sign in with Google/GitHub" on the LOGIN view:
//        GET /api/auth/google  (or /github)
//        -> 302 to Google/GitHub with a signed state token (10 min).
//      On the CREATE-ACCOUNT view the button first asks for a username
//      (the existing Choose a Username step); the chosen username is
//      carried in the state token, so the account can be created at once.
//   2. Provider redirects back to:
//        GET /api/auth/google/callback?code=...&state=...
//      The backend exchanges the code, fetches the verified email,
//      and either:
//        a) finds an existing account with that Gmail -> logs them in
//           (issues a normal 7-day JWT, redirects to the frontend
//           with ?oauth_token=<jwt>), or
//        b) is a new user WITH a username in state -> creates the
//           account (3 coins, provider set, no password — a random
//           unusable bcrypt hash is stored) and logs them in, or
//        c) is a new user WITHOUT a username -> redirects to the
//           frontend with ?oauth_pending=<jwt> ; the frontend shows
//           Choose a Username, then POST /api/auth/oauth/complete
//           {pendingToken, username} creates the account.
//   3. Errors redirect to the frontend with ?oauth_error=<message>.
//
// Gmail-only rule is kept: the OAuth email must end @gmail.com, matching
// the email/password register rule. GitHub often hides the primary
// email, so /user/emails is fetched to find the primary verified one.
//
// Secrets: GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET and
// GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET live in .env on the backend
// host only — never in the repo, never in the frontend, never logged.
// Redirect URIs registered in Google Cloud / GitHub MUST be exactly:
//   <BACKEND_URL>/api/auth/google/callback
//   <BACKEND_URL>/api/auth/github/callback
// BACKEND_URL defaults to http://localhost:3000; set it to the real
// backend address (e.g. https://api.varnox.blacklord.tech) in .env.
// FRONTEND_URL is where users are sent back to after OAuth; it defaults
// to BACKEND_URL (same-origin, when the backend serves public/).
// When the frontend is hosted separately (e.g. Vercel), set FRONTEND_URL
// to that site (e.g. https://varnox.blacklord.tech) and set
// window.VARNOX_API_BASE in public/index.html to the backend URL.
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const db = require('./db');
const { signToken, isGmail, syncAdminRole, JWT_SECRET } = require('./auth');

const BACKEND_URL = (process.env.BACKEND_URL || process.env.PUBLIC_URL || 'http://localhost:3000').replace(/\/$/, '');
const FRONTEND_URL = (process.env.FRONTEND_URL || BACKEND_URL).replace(/\/$/, '');

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || '';
const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || '';

const USERNAME_RE = /^[A-Za-z0-9_-]{3,30}$/;
const NEW_USER_COINS = 3;

function isConfigured(provider) {
  if (provider === 'google') return !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET);
  if (provider === 'github') return !!(GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET);
  return false;
}
function redirectUri(provider) {
  return `${BACKEND_URL}/api/auth/${provider}/callback`;
}
function authUrl(provider, state) {
  if (provider === 'google') {
    const p = new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      redirect_uri: redirectUri('google'),
      response_type: 'code',
      scope: 'openid email profile',
      state,
      prompt: 'select_account',
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${p.toString()}`;
  }
  const p = new URLSearchParams({
    client_id: GITHUB_CLIENT_ID,
    redirect_uri: redirectUri('github'),
    scope: 'read:user user:email',
    state,
  });
  return `https://github.com/login/oauth/authorize?${p.toString()}`;
}
function makeState(provider, username) {
  return jwt.sign(
    { type: 'oauth_state', provider, username: username || null, nonce: crypto.randomBytes(12).toString('hex') },
    JWT_SECRET,
    { expiresIn: '10m' }
  );
}
function verifyState(state) {
  let d;
  try { d = jwt.verify(state, JWT_SECRET); }
  catch (_e) { throw new Error('That sign-in link expired or is invalid. Please try signing in again.'); }
  if (!d || d.type !== 'oauth_state' || !['google', 'github'].includes(d.provider)) {
    throw new Error('Invalid OAuth state. Please try signing in again.');
  }
  return d;
}
function makePending(provider, email, sub, name) {
  return jwt.sign(
    { type: 'oauth_pending', provider, email, sub, name: name || null },
    JWT_SECRET,
    { expiresIn: '10m' }
  );
}
function verifyPending(token) {
  let d;
  try { d = jwt.verify(token, JWT_SECRET); }
  catch (_e) { throw new Error('That sign-in link expired. Please sign in with Google/GitHub again.'); }
  if (!d || d.type !== 'oauth_pending' || !['google', 'github'].includes(d.provider) || !d.email) {
    throw new Error('That sign-in link expired. Please sign in with Google/GitHub again.');
  }
  return d;
}

async function postForm(url, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error_description || data.error || `OAuth token exchange failed (${res.status}).`);
  return data;
}
async function getJson(url, accessToken) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json', 'User-Agent': 'Varnox-Host' } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `Failed to read your ${url.includes('github') ? 'GitHub' : 'Google'} profile (${res.status}).`);
  return data;
}

// Exchange the code for the provider's verified Gmail + provider user id.
async function fetchProfile(provider, code) {
  if (provider === 'google') {
    const tok = await postForm('https://oauth2.googleapis.com/token', {
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri('google'),
    });
    if (!tok.access_token) throw new Error('Google did not return an access token.');
    const me = await getJson('https://openidconnect.googleapis.com/v1/userinfo', tok.access_token);
    if (!me.email_verified) throw new Error('Your Google email is not verified.');
    return { email: String(me.email || '').trim().toLowerCase(), sub: String(me.sub || ''), name: me.name || null };
  }
  const tok = await postForm('https://github.com/login/oauth/access_token', {
    client_id: GITHUB_CLIENT_ID,
    client_secret: GITHUB_CLIENT_SECRET,
    code,
    redirect_uri: redirectUri('github'),
  });
  if (!tok.access_token) throw new Error('GitHub did not return an access token.');
  const me = await getJson('https://api.github.com/user', tok.access_token);
  let email = me.email ? String(me.email).trim().toLowerCase() : '';
  if (!email) {
    // GitHub hides the primary email on /user — fetch the email list.
    const emails = await getJson('https://api.github.com/user/emails', tok.access_token);
    const primary = Array.isArray(emails)
      ? emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified)
      : null;
    email = primary ? String(primary.email).trim().toLowerCase() : '';
  }
  if (!email) throw new Error('GitHub did not share an email address. Make sure your GitHub email is public or verified, then try again.');
  return { email, sub: String(me.id || ''), name: me.name || me.login || null };
}

function findUserByEmail(email) {
  return db.prepare('SELECT * FROM users WHERE email = ?').get(email);
}
function usernameTaken(username) {
  return !!db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(username);
}

// Create an OAuth account. password_hash is a random unusable bcrypt hash:
// the account can only be signed into via OAuth (or by the admin resetting
// it later) — there is no password to guess.
async function createOAuthUser({ email, provider, sub, username, name }) {
  const unusable = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
  const cleanUsername = username && USERNAME_RE.test(username) && !usernameTaken(username) ? username : null;
  const info = db.prepare(
    'INSERT INTO users (email, password_hash, coins, username, provider, oauth_sub) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(email, unusable, NEW_USER_COINS, cleanUsername, provider, sub || null);
  const user = syncAdminRole(db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid));
  return user;
}

// Returns { user, token } when the user can be logged in now, or
// { pendingToken, email, provider } when a new user still needs a username.
async function handleCallback(provider, code, state) {
  const st = verifyState(state);
  if (st.provider !== provider) throw new Error('OAuth state does not match this provider.');
  const profile = await fetchProfile(provider, code);
  if (!isGmail(profile.email)) {
    throw new Error('That account does not use a @gmail.com address. Varnox Host accounts must use a Gmail address.');
  }
  const existing = findUserByEmail(profile.email);
  if (existing) {
    // Link the OAuth id if this account was created another way.
    if (!existing.oauth_sub && profile.sub) {
      db.prepare('UPDATE users SET oauth_sub = ? WHERE id = ?').run(profile.sub, existing.id);
    }
    const user = syncAdminRole(existing);
    return { user, token: signToken(user) };
  }
  if (st.username) {
    if (!USERNAME_RE.test(st.username)) throw new Error('Username must be 3-30 characters (letters, numbers, _ or -).');
    if (usernameTaken(st.username)) {
      // Username was taken between picking it and finishing OAuth —
      // ask them to pick another one instead of failing outright.
      return { pendingToken: makePending(provider, profile.email, profile.sub, profile.name), email: profile.email, provider };
    }
    const user = await createOAuthUser({ email: profile.email, provider, sub: profile.sub, username: st.username, name: profile.name });
    return { user, token: signToken(user) };
  }
  return { pendingToken: makePending(provider, profile.email, profile.sub, profile.name), email: profile.email, provider };
}

async function completePending(pendingToken, username) {
  const p = verifyPending(pendingToken);
  if (!USERNAME_RE.test(String(username || '').trim())) {
    throw new Error('Username must be 3-30 characters (letters, numbers, _ or -).');
  }
  const clean = String(username).trim();
  if (usernameTaken(clean)) throw new Error('That username is already taken. Pick another one.');
  const existing = findUserByEmail(p.email);
  if (existing) {
    const user = syncAdminRole(existing);
    return { user, token: signToken(user) };
  }
  const user = await createOAuthUser({ email: p.email, provider: p.provider, sub: p.sub, username: clean, name: p.name });
  return { user, token: signToken(user) };
}

module.exports = {
  BACKEND_URL, FRONTEND_URL,
  isConfigured, authUrl, makeState, verifyState, makePending, verifyPending,
  handleCallback, completePending,
};
