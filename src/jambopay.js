// JamboPay — hosted checkout (M-Pesa, Airtel, cards, PesaLink).
// ---------------------------------------------------------------------------
// How it works:
//   1. POST /api/coins/purchase/jambopay (logged in) creates a
//      purchase_orders row (method 'jambopay') and calls JamboPay's
//      Checkout API: POST {base}/payment/request with the pack amount,
//      the buyer's phone and email. JamboPay returns a checkoutUrl and
//      a merchantReference. The frontend opens the checkoutUrl in a
//      new tab — the buyer picks M-Pesa there and gets the STK prompt
//      on their phone. This is a HOSTED checkout, not a direct STK
//      push from our server: JamboPay has no documented direct-STK
//      endpoint in its Checkout API.
//   2. The frontend polls GET /api/coins/purchase/jambopay/status/:id,
//      which re-checks the payment with JamboPay (GET
//      /payment/query/{merchantReference}) and credits coins ONLY
//      when the status is COMPLETED, for the same merchantReference
//      and orderId, KES amount and currency.
//   3. JamboPay POSTs an IPN to POST /api/coins/jambopay/ipn whenever
//      a payment changes state. The IPN is a hint only: no signature
//      construction is published for it (jambopay.com says "verify
//      each callback with a SHA-256 checksum" but does not publish how
//      the checksum is built), so the payment is still re-fetched
//      from the API before any coins move.
// Auth: bearer token — POST {base}/Token { username, password } ->
//   { access_token, expires_in: 3600 }. The token is cached in
//   memory and refreshed a minute before expiry (and once on 401).
//   Production: https://api.checkoutv3.jambopay.com/
//   Sandbox:    https://checkout-test.jambopay.co.ke/
// To go live:
//   1. Create an account at https://jambopay.com — the site says
//      "Live test keys in minutes. No card required." Production
//      onboarding runs KYC/KYB verification (IDs, selfie liveness,
//      CRB lookup). Ask JamboPay whether an unregistered individual
//      can take live payments — that is not stated on the site.
//   2. In the merchant dashboard (client.jambopay.com) get your
//      ClientKey, your registered business email, and the username /
//      password used for the Token endpoint. Set the callback URL to
//      https://api.varnoxhost.cv/api/coins/jambopay/ipn in
//      Settings/Integrations.
//   3. Put them in the backend .env (never in chat or the repo):
//        JAMBO_CLIENT_KEY=<client key>
//        JAMBO_BUSINESS_EMAIL=<registered business email>
//        JAMBO_USERNAME=<token username>
//        JAMBO_PASSWORD=<token password>
//        JAMBO_BASE_URL=https://checkout-test.jambopay.co.ke (sandbox first)
//      Then restart the backend. Until the keys are set, the JamboPay
//      button stays hidden and the endpoint answers 501 — nothing charges.
//   4. Test in sandbox, then switch JAMBO_BASE_URL to
//      https://api.checkoutv3.jambopay.com with the live credentials.
// Fees (Dec 2026): NOT PUBLISHED — no fee is listed on jambopay.com.
//   An old article (2016, government collections) says 2-4%, but that
//   is not a current merchant rate. Get the rate in writing before
//   going live.
// Docs: JamboPay's official developer reference
//   (backoffice.jambopay.com/developer.aspx, apidocs.jambopay.co.ke)
//   is NOT fully public — it needs a merchant account. The endpoints
//   below follow the best available public documentation (JamboPay's
//   own site plus community integration guides). Treat them as
//   verified-against-public-docs, not against the official reference:
//   confirm them with JamboPay's integration team (support@jambopay.com)
//   once the merchant account exists, before taking live payments.
// ---------------------------------------------------------------------------

const JAMBO_BASE = (process.env.JAMBO_BASE_URL || 'https://api.checkoutv3.jambopay.com').replace(/\/$/, '');
const JAMBO_IPN_URL = 'https://api.varnoxhost.cv/api/coins/jambopay/ipn';
const JAMBO_CANCEL_URL = 'https://www.varnoxhost.cv/?page=purchase';

function jambopayConfigured() {
  return Boolean(
    process.env.JAMBO_CLIENT_KEY &&
    process.env.JAMBO_BUSINESS_EMAIL &&
    process.env.JAMBO_USERNAME &&
    process.env.JAMBO_PASSWORD
  );
}

function requireConfigured() {
  if (!jambopayConfigured()) {
    throw new Error(
      'JAMBO_NOT_CONFIGURED: set JAMBO_CLIENT_KEY, JAMBO_BUSINESS_EMAIL, JAMBO_USERNAME and JAMBO_PASSWORD in .env — see src/jambopay.js.'
    );
  }
}

// JamboPay rejects local formats — the phone must carry the country code.
function normalisePhone(phone) {
  const p = String(phone || '').trim().replace(/[\s-]/g, '');
  if (/^\+254[17]\d{8}$/.test(p)) return p;
  if (/^254[17]\d{8}$/.test(p)) return '+' + p;
  if (/^0[17]\d{8}$/.test(p)) return '+254' + p.slice(1);
  throw new Error('Enter a valid M-Pesa number, e.g. 07XXXXXXXX.');
}

// Bearer token, cached in memory. Tokens live ~1 hour; refresh a minute
// early, and once more on a 401.
let tokenCache = { token: null, expiresAt: 0 };

async function getToken() {
  requireConfigured();
  if (tokenCache.token && Date.now() < tokenCache.expiresAt - 60000) return tokenCache.token;
  const res = await fetch(`${JAMBO_BASE}/Token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: process.env.JAMBO_USERNAME,
      password: process.env.JAMBO_PASSWORD,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`JamboPay token failed (${res.status}): ${data.message || data.error || 'no access token returned'}`);
  }
  tokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
  };
  return tokenCache.token;
}

function jamboErrorMessage(data, res) {
  if (data) {
    if (data.message) return String(data.message);
    if (data.error) return String(data.error);
  }
  return `JamboPay request failed (${res ? res.status : '?'})`;
}

async function jamboFetch(path, { method = 'GET', body, retryAuth = true } = {}) {
  const token = await getToken();
  const res = await fetch(`${JAMBO_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && retryAuth) {
    tokenCache = { token: null, expiresAt: 0 };
    return jamboFetch(path, { method, body, retryAuth: false });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(jamboErrorMessage(data, res));
  return data;
}

// Step 1: create the checkout. Returns the URL the buyer pays on and the
// merchant reference used to track the payment. A 200 means the checkout
// was created — NOT that the customer paid.
async function createPayment({ orderId, pack, phone, email }) {
  requireConfigured();
  const customerPhone = normalisePhone(phone);
  const data = await jamboFetch('/payment/request', {
    method: 'POST',
    body: {
      orderId: `VARNOX-${orderId}`,
      customerEmail: email,
      customerPhone,
      currency: 'KES',
      orderAmount: Number(pack.priceKsh),
      businessEmail: process.env.JAMBO_BUSINESS_EMAIL,
      clientKey: process.env.JAMBO_CLIENT_KEY,
      callbackUrl: JAMBO_IPN_URL,
      cancelledUrl: JAMBO_CANCEL_URL,
      description: `Varnox Host — ${pack.coins} coins`,
      storeName: 'Varnox Host',
      supportEmail: process.env.JAMBO_BUSINESS_EMAIL,
      supportPhone: customerPhone,
      useJPLogo: true,
    },
  });
  if (!data || !data.checkoutUrl || !data.merchantReference) {
    throw new Error('JamboPay did not return a checkout URL.');
  }
  return {
    checkoutUrl: data.checkoutUrl,
    merchantReference: data.merchantReference,
    status: data.status || 'PENDING',
  };
}

// Re-fetch a payment from JamboPay — the only source of truth for
// crediting. A 404 means no such payment: returns null.
async function getPayment(merchantReference) {
  requireConfigured();
  if (!merchantReference) throw new Error('Missing merchant reference.');
  try {
    return await jamboFetch(`/payment/query/${encodeURIComponent(String(merchantReference))}`);
  } catch (e) {
    if (/404/.test(e.message) || /ORDER_NOT_FOUND/.test(e.message)) return null;
    throw e;
  }
}

module.exports = {
  jambopayConfigured,
  createPayment,
  getPayment,
  normalisePhone,
  JAMBO_IPN_URL,
  JAMBO_CANCEL_URL,
};
