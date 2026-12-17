// Kopo Kopo (K2 Connect) — M-Pesa STK Push, cheapest M-Pesa route.
// ---------------------------------------------------------------------------
// How it works:
//   1. POST /api/coins/purchase/kopokopo (logged in) creates a
//      purchase_orders row (method 'kopokopo') and calls Kopo Kopo's
//      STK Push: POST {base}/api/v2/incoming_payments with the buyer's
//      phone, name, amount and the till number. The buyer gets the
//      M-Pesa PIN prompt on their phone — no checkout page, no redirect.
//   2. Kopo Kopo POSTs the result to the callback_url sent in the STK
//      request: POST /api/coins/kopokopo/callback. The callback is
//      NEVER trusted on its own: the handler re-fetches the payment
//      request from Kopo Kopo (GET the location URL) and credits coins
//      ONLY when Kopo Kopo reports status "Success", the amount and
//      currency match the order, and the metadata reference matches.
//   3. The frontend also polls GET /api/coins/purchase/kopokopo/status/:id
//      after the STK push, so the buyer sees the result even if they
//      close the page before the callback lands (the callback still
//      credits the coins — the status check is idempotent, so no
//      double credit).
// Auth: OAuth2 client credentials — POST {base}/oauth/token with
// grant_type=client_credentials, client_id, client_secret (form encoded).
// The access token is cached in memory until shortly before it expires.
// To go live:
//   1. Sign up at https://www.kopokopo.co.ke — Kopo Kopo ALSO gives you
//      the Lipa na M-Pesa Till number (free, ready in 2–4 working days;
//      a Business Relationship Manager visits your business and delivers
//      the till SIM + stickers). You do not need a Till before signing up.
//   2. In the Kopo Kopo dashboard (developers section) create an app and
//      copy the CLIENT ID and CLIENT SECRET. Note your till number — the
//      K-prefixed Online Payments account number, or the Buy Goods till.
//   3. Put them in the backend .env (never in chat or the repo):
//        KOPO_CLIENT_ID=...
//        KOPO_CLIENT_SECRET=...
//        KOPO_TILL_NUMBER=K123456 (or your Buy Goods till number)
//        KOPO_BASE_URL=https://sandbox.kopokopo.com (test first!)
//      Then restart the backend. Until the keys are set, the Kopo Kopo
//      button stays hidden and the endpoint answers 501 — nothing charges.
//   4. Test in sandbox with a small payment, then switch KOPO_BASE_URL to
//      https://api.kopokopo.com (production) and test again with live keys.
// Fees (Dec 2026, check kopokopo.co.ke before relying on them): applying
// for the account and till is free, no monthly fee; the till tariff is
// Safaricom's — free up to KSh 500, then 0.55% capped at KSh 200.
// Docs: https://developers.kopokopo.com/guides/receive-money/mpesa-stk.html
// ---------------------------------------------------------------------------

const KOPO_BASE = (process.env.KOPO_BASE_URL || 'https://api.kopokopo.com').replace(/\/$/, '');
const KOPO_CALLBACK_URL = 'https://api.varnoxhost.cv/api/coins/kopokopo/callback';

function kopokopoConfigured() {
  return Boolean(
    process.env.KOPO_CLIENT_ID && process.env.KOPO_CLIENT_SECRET && process.env.KOPO_TILL_NUMBER
  );
}

// Cached access token (in memory only — never written to disk).
let cachedToken = null; // { token, expiresAt }

async function getAccessToken() {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.token;
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: process.env.KOPO_CLIENT_ID,
    client_secret: process.env.KOPO_CLIENT_SECRET,
  });
  const res = await fetch(`${KOPO_BASE}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || `Kopo Kopo token request failed (${res.status})`);
  }
  // Tokens last about an hour; refresh 5 minutes early.
  const expiresInMs = Math.max(60_000, (Number(data.expires_in) || 3600) * 1000 - 5 * 60_000);
  cachedToken = { token: data.access_token, expiresAt: Date.now() + expiresInMs };
  return cachedToken.token;
}

async function kopoFetch(path, { method = 'GET', body, token } = {}) {
  const res = await fetch(`${KOPO_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data && (data.message || data.error)) || `Kopo Kopo ${method} ${path} failed (${res.status})`;
    throw new Error(String(msg));
  }
  return { data, res };
}

function normalisePhone(phone) {
  const p = String(phone || '').trim().replace(/[\s-]/g, '');
  if (/^\+254[17]\d{8}$/.test(p)) return p;
  if (/^254[17]\d{8}$/.test(p)) return '+' + p;
  if (/^0[17]\d{8}$/.test(p)) return '+254' + p.slice(1);
  throw new Error('Enter a valid M-Pesa number, e.g. 07XXXXXXXX.');
}

// Step 2: send the STK Push. Returns the payment-request location URL
// (GET it to check the status) and its id.
async function initiateStkPush({ orderId, userId, pack, phone, firstName, lastName, email }) {
  if (!kopokopoConfigured()) {
    throw new Error(
      'KOPO_NOT_CONFIGURED: set KOPO_CLIENT_ID, KOPO_CLIENT_SECRET and KOPO_TILL_NUMBER in .env — see src/kopokopo.js.'
    );
  }
  const token = await getAccessToken();
  const phoneNumber = normalisePhone(phone);
  const { data, res } = await kopoFetch('/api/v2/incoming_payments', {
    method: 'POST',
    token,
    body: {
      payment_channel: 'M-PESA STK Push',
      till_number: String(process.env.KOPO_TILL_NUMBER).trim(),
      subscriber: {
        first_name: firstName,
        last_name: lastName,
        phone_number: phoneNumber,
        email: email || undefined,
      },
      amount: { currency: 'KES', value: pack.priceKsh },
      metadata: {
        customer_id: String(userId),
        reference: `VARNOX-${orderId}`,
        notes: `${pack.coins} coins — Varnox Host`,
      },
      _links: { callback_url: KOPO_CALLBACK_URL },
    },
  });
  const location = res.headers.get('location') || (data && data.location) || '';
  const id = location ? String(location).split('/').filter(Boolean).pop() : '';
  if (!location) throw new Error('Kopo Kopo did not return a payment request location.');
  return { location, id };
}

// Re-fetch a payment request from Kopo Kopo (by its location URL or id)
// and return its attributes — the only source of truth for crediting.
async function getPaymentRequest(locationOrId) {
  if (!kopokopoConfigured()) {
    throw new Error('KOPO_NOT_CONFIGURED: set KOPO_* in .env — see src/kopokopo.js.');
  }
  const token = await getAccessToken();
  let path = String(locationOrId);
  if (path.startsWith('http')) {
    const u = new URL(path);
    path = u.pathname + u.search;
  }
  if (!path.startsWith('/api/')) path = `/api/v2/incoming_payments/${encodeURIComponent(path)}`;
  const { data } = await kopoFetch(path, { token });
  return (data && data.data && data.data.attributes) || data;
}

module.exports = {
  kopokopoConfigured,
  getAccessToken,
  initiateStkPush,
  getPaymentRequest,
  normalisePhone,
  KOPO_CALLBACK_URL,
};
