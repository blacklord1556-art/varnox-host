// Flutterwave (v3 Standard Checkout) — M-Pesa + cards, no Till needed.
// ---------------------------------------------------------------------------
// How it works:
//   1. POST /api/coins/purchase/flutterwave (logged in) creates a
//      purchase_orders row (method 'flutterwave') and calls
//      POST https://api.flutterwave.com/v3/payments with a unique tx_ref.
//      Flutterwave returns a hosted checkout link; the user is sent there
//      and pays with M-Pesa or a card on Flutterwave's page.
//   2. After payment Flutterwave redirects back to FRONTEND_URL with
//      ?status=&tx_ref=&transaction_id=. The frontend then calls
//      GET /api/coins/purchase/flutterwave/verify, which re-checks the
//      transaction with Flutterwave's API — the redirect's status is
//      never trusted on its own (it comes from the browser and can be
//      forged). Coins are credited ONLY when Flutterwave reports the
//      payment as successful, for the same tx_ref, amount and currency.
//   3. Optionally, Flutterwave also POSTs a webhook to
//      POST /api/coins/flutterwave/webhook. The webhook is treated as a
//      hint only: the verif-hash header is checked against
//      FLW_SECRET_HASH, then the transaction is verified with the API
//      before any coins move.
// To go live:
//   1. Create an account at https://flutterwave.com and finish verification.
//      Test keys work first — use them until a real payment succeeds.
//   2. In the dashboard go to Settings > API Keys and copy the PUBLIC key
//      and SECRET key. In Settings > Webhooks, set the webhook URL to
//      https://api.varnoxhost.cv/api/coins/flutterwave/webhook and copy
//      the secret hash shown there.
//   3. Put all three in the backend .env (never in chat or the repo):
//        FLW_PUBLIC_KEY=FLWPUBK_TEST-... (or FLWPUBK-... for live)
//        FLW_SECRET_KEY=FLWSECK_TEST-... (or FLWSECK-... for live)
//        FLW_SECRET_HASH=<the webhook secret hash>
//      Then restart the backend. Until the keys are set, the Flutterwave
//      button stays hidden and the endpoint answers 501 — nothing charges.
//   4. Test with a small real payment in test mode, then swap in the
//      live keys (FLWSECK-... / FLWPUBK-...) and test again.
// Fees (Dec 2026, check flutterwave.com/pricing before relying on them):
// M-Pesa/mobile money 2.9%, local cards 3.2%, international cards 4.8%.
// ---------------------------------------------------------------------------

const crypto = require('crypto');

const FLW_BASE = (process.env.FLW_BASE_URL || 'https://api.flutterwave.com/v3').replace(/\/$/, '');
const FRONTEND_URL = (process.env.FRONTEND_URL || process.env.BACKEND_URL || 'https://www.varnoxhost.cv').replace(/\/$/, '');

function flutterwaveConfigured() {
  return Boolean(process.env.FLW_SECRET_KEY);
}

function flutterwaveSecretHash() {
  return process.env.FLW_SECRET_HASH || '';
}

// Unique reference for one payment attempt. Stored on the order before the
// Flutterwave call, so a retry creates a new reference, never a duplicate.
function makeTxRef(orderId) {
  return `VARNOX-${orderId}-${crypto.randomBytes(4).toString('hex')}`;
}

async function flwFetch(path, { method = 'GET', body } = {}) {
  const res = await fetch(FLW_BASE + path, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.FLW_SECRET_KEY}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.status !== 'success') {
    throw new Error(data.message || `Flutterwave ${method} ${path} failed (${res.status})`);
  }
  return data.data;
}

// Step 1: create the hosted checkout. Returns the link to send the user to.
async function createPayment({ txRef, amountKsh, email, name }) {
  if (!flutterwaveConfigured()) {
    throw new Error(
      'FLUTTERWAVE_NOT_CONFIGURED: set FLW_SECRET_KEY (and FLW_PUBLIC_KEY) in .env — see src/flutterwave.js.'
    );
  }
  const data = await flwFetch('/payments', {
    method: 'POST',
    body: {
      tx_ref: txRef,
      amount: amountKsh,
      currency: 'KES',
      redirect_url: `${FRONTEND_URL}/?page=purchase`,
      customer: { email, name: name || email.split('@')[0] },
      customizations: {
        title: 'Varnox Host',
        description: 'Varnox Host coins',
      },
    },
  });
  if (!data || !data.link) throw new Error('Flutterwave did not return a payment link.');
  return { link: data.link, txRef };
}

// Step 2: server-side verification. Never trust the redirect query alone.
async function verifyTransaction(transactionId) {
  if (!flutterwaveConfigured()) {
    throw new Error('FLUTTERWAVE_NOT_CONFIGURED: set FLW_SECRET_KEY in .env — see src/flutterwave.js.');
  }
  if (!transactionId) throw new Error('Missing transaction id.');
  return flwFetch(`/transactions/${encodeURIComponent(String(transactionId))}/verify`);
}

module.exports = {
  flutterwaveConfigured,
  flutterwaveSecretHash,
  makeTxRef,
  createPayment,
  verifyTransaction,
  FRONTEND_URL,
};
