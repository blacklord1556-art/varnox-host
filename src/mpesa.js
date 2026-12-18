// M-Pesa (Safaricom Daraja) — LIVE STK Push (production).
// ---------------------------------------------------------------------------
// Credentials come from .env (never in code):
//   MPESA_CONSUMER_KEY / MPESA_CONSUMER_SECRET / MPESA_SHORTCODE /
//   MPESA_PASSKEY / MPESA_CALLBACK_URL
//   MPESA_BASE_URL (optional, defaults to production
//   https://api.safaricom.co.ke; set to https://sandbox.safaricom.co.ke
//   for a sandbox app).
// Flow:
//   a. GET <base>/oauth/v1/generate?grant_type=client_credentials
//      with Basic auth (consumer key:secret) -> access_token.
//   b. POST <base>/mpesa/stkpush/v1/processrequest with Bearer token:
//        { BusinessShortCode, Password: base64(shortcode + passkey + timestamp),
//          Timestamp: YYYYMMDDHHMMSS (EAT), TransactionType:
//          "CustomerBuyGoodsOnline", Amount, PartyA, PartyB, PhoneNumber,
//          CallBackURL, AccountReference: "VARNOX-<orderId>",
//          TransactionDesc: "Varnox Host coins" }
//   c. Safaricom calls MPESA_CALLBACK_URL with the result; the callback
//      handler in src/server.js (POST /api/coins/mpesa/callback) marks the
//      order paid and credits the coins — ONLY when ResultCode is 0.
// ---------------------------------------------------------------------------

const DARAJA_BASE = (process.env.MPESA_BASE_URL || 'https://api.safaricom.co.ke').replace(/\/$/, '');

function mpesaConfigured() {
  return Boolean(
    process.env.MPESA_CONSUMER_KEY &&
    process.env.MPESA_CONSUMER_SECRET &&
    process.env.MPESA_SHORTCODE &&
    process.env.MPESA_PASSKEY
  );
}

// Daraja timestamps are wall-clock time in Kenya (EAT, UTC+3, no DST).
function darajaTimestamp() {
  const eat = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${eat.getUTCFullYear()}${p(eat.getUTCMonth() + 1)}${p(eat.getUTCDate())}${p(eat.getUTCHours())}${p(eat.getUTCMinutes())}${p(eat.getUTCSeconds())}`;
}

function normalisePhone(phone) {
  let p = String(phone).trim().replace(/[\s-]/g, '');
  if (p.startsWith('+')) p = p.slice(1);
  if (p.startsWith('0')) p = '254' + p.slice(1);
  return p;
}

async function getAccessToken() {
  const auth = Buffer.from(`${process.env.MPESA_CONSUMER_KEY}:${process.env.MPESA_CONSUMER_SECRET}`).toString('base64');
  const res = await fetch(`${DARAJA_BASE}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${auth}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    console.log(`[MPESA] TOKEN FAIL status=${res.status} body=${JSON.stringify(body)}`);
    throw new Error(`MPESA_TOKEN_FAILED: ${body.errorMessage || body.error || 'HTTP ' + res.status}`);
  }
  return body.access_token;
}

async function initiateStkPush({ orderId, phone, amountKsh }) {
  if (!mpesaConfigured()) {
    return {
      ok: false,
      live: false,
      message:
        'M-Pesa is not configured yet. The order was saved as pending — ' +
        'the admin must set MPESA_* in .env and wire up Daraja STK Push ' +
        '(see src/mpesa.js and README.md). No payment was taken.',
    };
  }
  const shortcode = String(process.env.MPESA_SHORTCODE).trim();
  const passkey = String(process.env.MPESA_PASSKEY).trim();
  const till = (process.env.MPESA_TILL_NUMBER || '').trim() || shortcode;
  const timestamp = darajaTimestamp();
  const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');
  const callbackUrl =
    (process.env.MPESA_CALLBACK_URL || '').trim() ||
    `${(process.env.BACKEND_URL || '').replace(/\/$/, '')}/api/coins/mpesa/callback`;
  const msisdn = normalisePhone(phone);
  const token = await getAccessToken();
  const res = await fetch(`${DARAJA_BASE}/mpesa/stkpush/v1/processrequest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: 'CustomerBuyGoodsOnline',
      Amount: Math.round(Number(amountKsh)),
      PartyA: msisdn,
      PartyB: till,
      PhoneNumber: msisdn,
      CallBackURL: callbackUrl,
      AccountReference: `VARNOX-${orderId}`,
      TransactionDesc: 'Varnox Host coins',
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ResponseCode !== '0') {
    console.log(`[MPESA] STK FAIL order=${orderId} phone=${msisdn} status=${res.status} body=${JSON.stringify(body)}`);
    throw new Error(`MPESA_STK_FAILED: ${body.errorMessage || body.ResponseDescription || 'HTTP ' + res.status}`);
  }
  console.log(`[MPESA] STK OK order=${orderId} checkout=${body.CheckoutRequestID} merchant=${body.MerchantRequestID} phone=${msisdn} amount=${amountKsh}`);
  return {
    ok: true,
    live: true,
    checkoutRequestId: body.CheckoutRequestID,
    merchantRequestId: body.MerchantRequestID,
    responseDescription: body.ResponseDescription,
    message: 'STK Push sent — check your phone and enter your M-Pesa PIN.',
  };
}

// STK Push Query — asks Safaricom for the final result of a push that was
// already sent (by CheckoutRequestID). Used by the "payment went through
// but coins didn't come" report flow to verify a payment before crediting.
async function queryStkPush(checkoutRequestId) {
  if (!mpesaConfigured()) throw new Error('MPESA_NOT_CONFIGURED');
  const shortcode = String(process.env.MPESA_SHORTCODE).trim();
  const passkey = String(process.env.MPESA_PASSKEY).trim();
  const timestamp = darajaTimestamp();
  const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');
  const token = await getAccessToken();
  const res = await fetch(`${DARAJA_BASE}/mpesa/stkpushquery/v1/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      CheckoutRequestID: checkoutRequestId,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.log(`[MPESA] QUERY FAIL checkout=${checkoutRequestId} status=${res.status} body=${JSON.stringify(body)}`);
    throw new Error(`MPESA_QUERY_FAILED: ${body.errorMessage || body.ResponseDescription || 'HTTP ' + res.status}`);
  }
  return body; // { ResponseCode, ResultCode, ResultDesc, ... }
}

module.exports = { mpesaConfigured, initiateStkPush, queryStkPush, getAccessToken };
