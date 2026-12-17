// IntaSend — M-Pesa STK Push (Kenya), direct prompt to the buyer's phone.
// ---------------------------------------------------------------------------
// How it works:
//   1. POST /api/coins/purchase/intasend (logged in) creates a
//      purchase_orders row (method 'intasend') and calls IntaSend's STK
//      Push: POST {base}/api/v1/payment/mpesa-stk-push/ with the buyer's
//      phone, amount and api_ref VARNOX-<orderId>. The buyer gets the
//      M-Pesa PIN prompt on their phone — no checkout page, no redirect.
//      HTTP 200 means the prompt is on its way, NOT that the customer
//      paid. The customer has about a minute to enter their PIN.
//   2. The frontend polls GET /api/coins/purchase/intasend/status/:id,
//      which re-checks the invoice with IntaSend (POST
//      /api/v1/payment/status/ { invoice_id }) and credits coins ONLY
//      when the invoice state is COMPLETE, for the same api_ref, KES
//      amount and currency. States PENDING / PROCESSING / RETRY /
//      ON-HOLD stay pending; PARTIAL is never fulfilled (less paid than
//      asked); FAILED / CANCELED mark the order failed.
//   3. Optionally, IntaSend POSTs a `collection_event` webhook to
//      POST /api/coins/intasend/webhook whenever the invoice changes
//      state. The webhook is a hint only: the `challenge` in its body
//      must match INTA_WEBHOOK_CHALLENGE (webhooks are NOT signed —
//      the challenge is the only proof of origin), and the invoice is
//      still re-fetched from the API before any coins move.
// Auth: Bearer secret key — ISSecretKey_test_... (sandbox) or
// ISSecretKey_live_... (production). One base URL works for both
// environments; the key decides which one you are in:
//   https://api.intasend.com/api/v1/
// (sandbox https://sandbox.intasend.com/api/v1 and live
// https://payment.intasend.com/api/v1 also exist.)
// To go live:
//   1. Sign up at https://intasend.com — sandbox account + test keys
//      straight away. LIVE keys only come after business verification
//      (KYC + KYB: business registration, tax registration, national
//      ID — verification can happen the same day). An unregistered
//      individual cannot get live keys yet.
//   2. In the dashboard go to Settings → API Keys and copy the SECRET
//      key. In Settings → Webhooks → New, set the endpoint to
//      https://api.varnoxhost.cv/api/coins/intasend/webhook, pick a long
//      random challenge string, and subscribe to `collection_event`.
//   3. Put them in the backend .env (never in chat or the repo):
//        INTA_SECRET_KEY=ISSecretKey_test_... (or ISSecretKey_live_...)
//        INTA_WEBHOOK_CHALLENGE=<the long random challenge>
//        INTA_BASE_URL=https://api.intasend.com/api/v1 (optional)
//      Then restart the backend. Until the key is set, the IntaSend
//      button stays hidden and the endpoint answers 501 — nothing charges.
//   4. Test in sandbox, then swap in the live key and test again.
// Fees (Dec 2026 — CONFLICT, read both before relying on either):
//   * IntaSend's pricing page (intasend.com/pricing/) says 3% on local
//     mobile money collections (M-Pesa), flat KES 100 per M-Pesa payout,
//     no setup or monthly fee, fees exclusive of VAT, plus a 5% rolling
//     reserve held for 30 days. IntaSend was not on the Central Bank of
//     Kenya's authorised PSP directory (Aug 2026).
//   * IntaSend's own support page (support.intasend.com) still says
//     M-Pesa payments (STK Push and Paybill) are 1%, mobile payouts
//     KSh 10–50. That article is older; the pricing page is the newer
//     source, but confirm the rate in writing before going live.
// Docs: https://developers.intasend.com/guides/collections/mpesa-stk-push/
// ---------------------------------------------------------------------------

const INTA_BASE = (process.env.INTA_BASE_URL || 'https://api.intasend.com/api/v1').replace(/\/$/, '');
const INTA_CALLBACK_URL = 'https://api.varnoxhost.cv/api/coins/intasend/webhook';

function intasendConfigured() {
  return Boolean(process.env.INTA_SECRET_KEY);
}

function intasendWebhookChallenge() {
  return process.env.INTA_WEBHOOK_CHALLENGE || '';
}

// IntaSend wants digits only, no '+': 2547XXXXXXXX, 2541XXXXXXXX,
// 07XXXXXXXX or 01XXXXXXXX. Local formats are converted to 254....
function normalisePhone(phone) {
  const p = String(phone || '').trim().replace(/[\s-]/g, '').replace(/^\+/, '');
  if (/^254[17]\d{8}$/.test(p)) return p;
  if (/^0[17]\d{8}$/.test(p)) return '254' + p.slice(1);
  throw new Error('Enter a valid M-Pesa number, e.g. 07XXXXXXXX.');
}

function intaErrorMessage(data, res) {
  if (data) {
    const errs = Array.isArray(data.errors) ? data.errors : [];
    const first = errs[0] && (errs[0].detail || errs[0].code);
    if (first) return String(first);
    if (data.detail) return String(data.detail);
    if (data.message) return String(data.message);
  }
  return `IntaSend request failed (${res ? res.status : '?'})`;
}

async function intaFetch(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${INTA_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.INTA_SECRET_KEY}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(intaErrorMessage(data, res));
  return data;
}

// Step 1: send the STK Push. Returns the invoice id and its state.
// HTTP 200 means the prompt is on its way — NOT that the customer paid.
async function initiateStkPush({ orderId, pack, phone }) {
  if (!intasendConfigured()) {
    throw new Error(
      'INTA_NOT_CONFIGURED: set INTA_SECRET_KEY in .env — see src/intasend.js.'
    );
  }
  const phoneNumber = normalisePhone(phone);
  const data = await intaFetch('/payment/mpesa-stk-push/', {
    method: 'POST',
    body: {
      amount: pack.priceKsh,
      phone_number: phoneNumber,
      api_ref: `VARNOX-${orderId}`,
    },
  });
  const invoice = (data && data.invoice) || {};
  if (!invoice.invoice_id) throw new Error('IntaSend did not return an invoice id.');
  return { invoiceId: invoice.invoice_id, state: invoice.state || 'PENDING' };
}

// Re-fetch an invoice from IntaSend — the only source of truth for
// crediting. Returns the invoice object, or null when IntaSend says the
// invoice does not exist (HTTP 200 with {"detail": ...}, no invoice key).
async function getInvoice(invoiceId) {
  if (!intasendConfigured()) {
    throw new Error('INTA_NOT_CONFIGURED: set INTA_SECRET_KEY in .env — see src/intasend.js.');
  }
  if (!invoiceId) throw new Error('Missing invoice id.');
  const data = await intaFetch('/payment/status/', {
    method: 'POST',
    body: { invoice_id: String(invoiceId) },
  });
  return (data && data.invoice) || null;
}

module.exports = {
  intasendConfigured,
  intasendWebhookChallenge,
  initiateStkPush,
  getInvoice,
  normalisePhone,
  INTA_CALLBACK_URL,
};
