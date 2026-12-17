// Payalo — M-Pesa STK Push (Kenya) via the Merchant API V2, direct pay-in.
// ---------------------------------------------------------------------------
// How it works:
//   1. POST /api/coins/purchase/payalo (logged in) creates a
//      purchase_orders row (method 'payalo') and calls Payalo's Direct
//      Pay-In: POST {base}/direct/payin/mpesa-ke with the amount, the
//      payer (phone in international format), country KE, the callback
//      URL and a unique merchantReference VARNOX-<orderId>-<hex>. The
//      buyer gets the M-Pesa PIN prompt on their phone — no checkout
//      page, no redirect. HTTP 200 with status "new" means Payalo
//      REGISTERED the payment, NOT that the customer paid.
//   2. The frontend polls GET /api/coins/purchase/payalo/status/:id,
//      which re-checks the transaction with Payalo (GET
//      /status/{gatewayReference}) and credits coins ONLY when the
//      status is "success", for the same merchantReference, KES amount
//      and currency. Payalo asks for at most one status poll every 2
//      minutes, so the frontend polls on a 2-minute interval. A
//      "failed" with errorCode transaction_placement_expired and no
//      completedAt is NOT final yet — it stays pending.
//   3. Payalo POSTs the result to the resultUrl sent in step 1:
//      POST /api/coins/payalo/callback. The callback is a hint only:
//      its X-API-KEY header must match PAYALO_API_KEY (there is no
//      signature or body hash — the header is the only proof of
//      origin), and the transaction is still re-fetched from the API
//      before any coins move. Payalo makes ONE callback attempt with
//      no retry and a 15-second timeout, so the status poll is the
//      backstop — never rely on the callback alone.
// Auth: static API key per brand (merchant account), sent as the
// X-Api-Key header on every request. The same key is used on both
// channels (mobile money and card) and in both environments, but
// sandbox and production have SEPARATE keys.
//   Sandbox:    https://stg-api-internal.payalo.com/gateway/mmo/v2
//   Production: https://api.payalo.com/gateway/mmo/v2
// To go live:
//   1. Sign up at https://payalo.com — the site advertises "instant
//      onboarding", no setup fees and a free sandbox, but there is NO
//      published fee and NO self-serve signup form found: API keys are
//      issued by an account manager ("Contact your account manager to
//      obtain, rotate, or revoke API keys"). Ask for the fee, the
//      signup documents, and whether a Kenyan individual (not yet a
//      registered business) can get an account.
//   2. Get a SANDBOX key first and test against the stub connector
//      (a simulator that lets you choose the transaction outcome).
//   3. Put the key in the backend .env (never in chat or the repo):
//        PAYALO_API_KEY=<sandbox key first, production key later>
//        PAYALO_BASE_URL=https://stg-api-internal.payalo.com/gateway/mmo/v2
//      Then restart the backend. Until the key is set, the Payalo
//      button stays hidden and the endpoint answers 501 — nothing charges.
//   4. Test in sandbox, then switch PAYALO_BASE_URL to
//      https://api.payalo.com/gateway/mmo/v2 with the production key.
// Fees (Dec 2026): NOT PUBLISHED anywhere — no fee percentage, no
// payout fee and no settlement terms were found on payalo.com or in
// the docs. Do not assume a rate; get it in writing from the account
// manager before going live.
// Docs: https://docs.payalo.com/api-reference/mobile-money/
// ---------------------------------------------------------------------------

const crypto = require('crypto');

const PAYALO_BASE = (process.env.PAYALO_BASE_URL || 'https://stg-api-internal.payalo.com/gateway/mmo/v2').replace(/\/$/, '');
const PAYALO_CALLBACK_URL = 'https://api.varnoxhost.cv/api/coins/payalo/callback';

function payaloConfigured() {
  return Boolean(process.env.PAYALO_API_KEY);
}

function payaloApiKey() {
  return process.env.PAYALO_API_KEY || '';
}

// The callback carries your brand API key in the X-API-KEY header —
// that is the only proof it came from Payalo (no signature, no hash).
// Constant-time compare so a wrong key cannot be probed by timing.
function callbackKeyValid(sent) {
  const key = payaloApiKey();
  if (!key) return false;
  const a = Buffer.from(String(sent || ''));
  const b = Buffer.from(key);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Payalo wants the phone in international format: +2547XXXXXXXX.
function normalisePhone(phone) {
  const p = String(phone || '').trim().replace(/[\s-]/g, '');
  if (/^\+254[17]\d{8}$/.test(p)) return p;
  if (/^254[17]\d{8}$/.test(p)) return '+' + p;
  if (/^0[17]\d{8}$/.test(p)) return '+254' + p.slice(1);
  throw new Error('Enter a valid M-Pesa number, e.g. 07XXXXXXXX.');
}

// merchantReference is the idempotency key: unique per brand, forever.
// A failed payment does NOT free its reference, so every attempt gets
// a fresh one (order id + random hex).
function makeMerchantRef(orderId) {
  return `VARNOX-${orderId}-${crypto.randomBytes(4).toString('hex')}`;
}

function payaloErrorMessage(data, res) {
  if (!res) return 'Payalo request failed.';
  if (res.status === 401) return 'Payalo rejected the API key (401). Check PAYALO_API_KEY and that it matches the environment (sandbox vs production).';
  if (data) {
    if (data.detail) return String(data.detail);
    if (data.errorCode) return String(data.errorCode);
    if (data.title) return String(data.title);
  }
  return `Payalo request failed (${res.status})`;
}

async function payaloFetch(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${PAYALO_BASE}${path}`, {
    method,
    headers: {
      'X-Api-Key': process.env.PAYALO_API_KEY,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  // A 401 carries no body at all; a 404 with no body means no such route.
  const data = res.status === 401 ? {} : await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(payaloErrorMessage(data, res));
  return data;
}

// Step 1: send the STK Push. Returns the gateway reference (Payalo's id
// for the payment) and our merchant reference. A 200 with status "new"
// means registered — NOT paid.
async function initiateStkPush({ orderId, userId, pack, phone, firstName, lastName, email }) {
  if (!payaloConfigured()) {
    throw new Error(
      'PAYALO_NOT_CONFIGURED: set PAYALO_API_KEY in .env — see src/payalo.js.'
    );
  }
  const msisdn = normalisePhone(phone);
  const merchantReference = makeMerchantRef(orderId);
  const data = await payaloFetch('/direct/payin/mpesa-ke', {
    method: 'POST',
    body: {
      amount: { value: pack.priceKsh, currency: 'KES' },
      payer: {
        id: `user-${userId}`,
        msisdn,
        firstName: firstName || undefined,
        lastName: lastName || undefined,
        email: email || undefined,
      },
      country: 'KE',
      resultUrl: PAYALO_CALLBACK_URL,
      merchantReference,
    },
  });
  if (!data || !data.gatewayReference) throw new Error('Payalo did not return a gateway reference.');
  return { gatewayReference: data.gatewayReference, merchantReference, status: data.status || 'new' };
}

// Re-fetch a transaction from Payalo — the only source of truth for
// crediting. By Payalo's reference (returned at creation) or by our own
// merchant reference. A 404 means no such payment: returns null.
async function getTransactionByGatewayRef(gatewayReference) {
  if (!payaloConfigured()) {
    throw new Error('PAYALO_NOT_CONFIGURED: set PAYALO_API_KEY in .env — see src/payalo.js.');
  }
  if (!gatewayReference) throw new Error('Missing gateway reference.');
  try {
    return await payaloFetch(`/status/${encodeURIComponent(String(gatewayReference))}`);
  } catch (e) {
    if (/404/.test(e.message)) return null;
    throw e;
  }
}

async function getTransactionByMerchantRef(merchantReference) {
  if (!payaloConfigured()) {
    throw new Error('PAYALO_NOT_CONFIGURED: set PAYALO_API_KEY in .env — see src/payalo.js.');
  }
  if (!merchantReference) throw new Error('Missing merchant reference.');
  try {
    return await payaloFetch(`/status/mref/${encodeURIComponent(String(merchantReference))}`);
  } catch (e) {
    if (/404/.test(e.message)) return null;
    throw e;
  }
}

module.exports = {
  payaloConfigured,
  payaloApiKey,
  callbackKeyValid,
  initiateStkPush,
  getTransactionByGatewayRef,
  getTransactionByMerchantRef,
  normalisePhone,
  makeMerchantRef,
  PAYALO_CALLBACK_URL,
};
