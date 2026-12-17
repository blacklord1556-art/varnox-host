// iPay Africa — M-Pesa STK Push (Kenya) via the C2B REST API v2.
// ---------------------------------------------------------------------------
// How it works (official docs: https://dev.ipayafrica.com/C2B.html):
//   1. POST /api/coins/purchase/ipay (logged in) creates a
//      purchase_orders row (method 'ipay') and runs iPay's two-step
//      flow. First the INITIATOR: POST {base}/transact (form-encoded)
//      with live, oid, inv, amount, tel, eml, vid, curr, p1-p4, cst,
//      cbk, crl, autopay and an HMAC-SHA256 hash. It registers the
//      transaction and returns a sid. Then the STK PUSH: POST
//      {base}/transact/push/mpesa with phone, sid, vid and hash —
//      the buyer gets the M-Pesa PIN prompt on their phone, no
//      checkout page, no redirect.
//   2. The frontend polls GET /api/coins/purchase/ipay/status/:id,
//      which re-checks the payment with iPay (POST
//      /transaction/search { vid, hash, oid }) and credits coins
//      ONLY when the search returns status 1 with reasonCode SUCCESS,
//      for the same oid, a KES amount at least the pack price, and
//      payment_mode MPESA. A "no record found" answer stays pending
//      — the record only appears once the customer has paid.
//   3. iPay GETs the callback URL with the result:
//      GET /api/coins/ipay/callback?id=<oid>&status=<code>&mc=<amount>
//      &txncd=<mpesa code>&... The callback is a hint only: a
//      success code is re-verified with /transaction/search before
//      any coins move. Callback status codes: aei7p7yrx4ae34 success,
//      bdi6p2yy76etrs pending, fe2707etr5s4wq failed, cr5i3pgy9867e1
//      used, dtfi4p7yty45wq less, eq3i7p5yt7645e more.
// Hashes (all HMAC-SHA256 with the secret key, fields concatenated
// with NO spaces, in this exact order):
//   initiator:  live+oid+inv+amount+tel+eml+vid+curr+p1+p2+p3+p4+cst+cbk
//   STK push:   phone+vid+sid
//   search:     oid+vid
//   search-response check (best-effort, see verifySearchHash):
//               oid+vid+transaction_code+firstname+lastname+paid_at
//               +payment_mode+sid (sid = data.session_id)
// Auth: Vendor ID (vid, lowercase) + secret key, generated in the
//   iPay back office. Demo credentials are vid "demo" with key
//   "demoCHANGED" (live=0). Live: https://apis.ipayafrica.com
//   Staging: https://apis.staging.ipayafrica.com (base /payments/v2).
// To go live:
//   1. Sign up at https://ipayafrica.com (dashboard:
//      https://dashboard.ipayafrica.com). KYC is required before
//      live payments — business registration, KRA PIN and director
//      IDs under CBK anti-money-laundering rules. An unregistered
//      individual is unlikely to get live keys; test with the demo
//      credentials first.
//   2. In the back office copy your Vendor ID (vid) and generate
//      the secret key.
//   3. Put them in the backend .env (never in chat or the repo):
//        IPAY_VID=<vendor id, lowercase>
//        IPAY_SECRET_KEY=<secret key>
//        IPAY_BASE_URL=https://apis.staging.ipayafrica.com/payments/v2
//        IPAY_LIVE=0
//      Then restart the backend. Until the keys are set, the iPay
//      button stays hidden and the endpoint answers 501 — nothing charges.
//   4. Test in staging (live=0), then switch IPAY_BASE_URL to
//      https://apis.ipayafrica.com/payments/v2 and IPAY_LIVE=1.
// Fees (Dec 2026 — quote-based, not a fixed public schedule):
//   comparison guides quote ~2.5% flat per transaction (some say
//   2.5-3.5% for M-Pesa); iPay's own site publishes no fixed rate.
//   Settlement is 24-48h. Confirm the rate in writing before going live.
// Docs: https://dev.ipayafrica.com/C2B.html
// ---------------------------------------------------------------------------

const crypto = require('crypto');

const IPAY_BASE = (process.env.IPAY_BASE_URL || 'https://apis.ipayafrica.com/payments/v2').replace(/\/$/, '');
const IPAY_CALLBACK_URL = 'https://api.varnoxhost.cv/api/coins/ipay/callback';

// iPay callback status codes (section 2.3 of the C2B docs).
const IPAY_STATUS = {
  SUCCESS: 'aei7p7yrx4ae34',
  PENDING: 'bdi6p2yy76etrs',
  FAILED: 'fe2707etr5s4wq',
  USED: 'cr5i3pgy9867e1',
  LESS: 'dtfi4p7yty45wq',
  MORE: 'eq3i7p5yt7645e',
};

function ipayConfigured() {
  return Boolean(process.env.IPAY_VID && process.env.IPAY_SECRET_KEY);
}

function requireConfigured() {
  if (!ipayConfigured()) {
    throw new Error('IPAY_NOT_CONFIGURED: set IPAY_VID and IPAY_SECRET_KEY in .env — see src/ipay.js.');
  }
}

function vid() {
  return String(process.env.IPAY_VID || '').toLowerCase();
}

function liveFlag() {
  return process.env.IPAY_LIVE === '0' ? '0' : '1';
}

// iPay wants the phone as digits with the country code: 2547XXXXXXXX.
// (STK push replies "A Payment request has been sent to the MPESA
// number 2547XXXXXXXX".)
function normalisePhone(phone) {
  const p = String(phone || '').trim().replace(/[\s-]/g, '').replace(/^\+/, '');
  if (/^254[17]\d{8}$/.test(p)) return p;
  if (/^0[17]\d{8}$/.test(p)) return '254' + p.slice(1);
  throw new Error('Enter a valid M-Pesa number, e.g. 07XXXXXXXX.');
}

function hmac(datastring) {
  return crypto.createHmac('sha256', process.env.IPAY_SECRET_KEY).update(datastring).digest('hex');
}

function ipayErrorMessage(data, res) {
  if (data) {
    if (data.message) return String(data.message);
    if (data.text) return String(data.text);
  }
  return `iPay request failed (${res ? res.status : '?'})`;
}

// All C2B REST calls are form-encoded (Content-Type:
// application/x-www-form-urlencoded), not JSON.
async function ipayFetch(path, params) {
  const res = await fetch(`${IPAY_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(ipayErrorMessage(data, res));
  return data;
}

// Order id sent to iPay. Hyphens and other punctuation are NOT allowed
// in iPay parameters, so the id is alphanumeric only: VARNOX<orderId>.
function orderRef(orderId) {
  return `VARNOX${orderId}`;
}

// Step 1: register the transaction with iPay. Returns the sid the STK
// push and the search need. Throws when iPay refuses (status != 1).
async function initiateTransaction({ orderId, pack, phone, email }) {
  requireConfigured();
  const live = liveFlag();
  const oid = orderRef(orderId);
  const inv = String(orderId);
  const amount = String(pack.priceKsh);
  const tel = normalisePhone(phone);
  // eml is capped at 30 characters by iPay; truncate before hashing so
  // the signed value is exactly the value sent.
  const eml = String(email || 'customer@varnoxhost.cv').slice(0, 30);
  const curr = 'KES';
  const p1 = String(orderId);
  const p2 = '';
  const p3 = '';
  const p4 = '';
  const cst = '1';
  const cbk = IPAY_CALLBACK_URL;
  // crl=0: iPay calls cbk back over HTTP(S) with a GET. autopay=1: iPay
  // triggers the callback silently once paid (no Confirm button — there
  // is no checkout page in the STK flow). Neither is in the hash.
  const crl = '0';
  const autopay = '1';
  const datastring = live + oid + inv + amount + tel + eml + vid() + curr + p1 + p2 + p3 + p4 + cst + cbk;
  const data = await ipayFetch('/transact', {
    live, oid, inv, amount, tel, eml, vid: vid(), curr,
    p1, p2, p3, p4, cst, cbk, crl, autopay,
    hash: hmac(datastring),
  });
  if (Number(data.status) !== 1 || !data.data || !data.data.sid) {
    throw new Error(`iPay did not register the transaction: ${data.text || data.message || 'no sid returned'}`);
  }
  return { sid: data.data.sid, oid, account: data.data.account || null };
}

// Step 2: send the STK Push to the buyer's phone. A success reply means
// the prompt was sent — NOT that the customer paid.
async function triggerStkPush({ phone, sid }) {
  requireConfigured();
  const tel = normalisePhone(phone);
  const datastring = tel + vid() + sid;
  const data = await ipayFetch('/transact/push/mpesa', {
    phone: tel, sid, vid: vid(), hash: hmac(datastring),
  });
  if (Number(data.status) !== 1) {
    throw new Error(`iPay did not send the STK Push: ${data.text || data.message || 'unknown error'}`);
  }
  return data;
}

// Both steps in one call: register, then push. Returns the sid and oid.
async function initiateStkPush({ orderId, pack, phone, email }) {
  const { sid, oid } = await initiateTransaction({ orderId, pack, phone, email });
  await triggerStkPush({ phone, sid });
  return { sid, oid };
}

// Re-fetch a transaction from iPay — the only source of truth for
// crediting. Returns the parsed body, or null when iPay has no record
// yet (status 0 / "no record found"): the record only appears once the
// customer has paid, so "no record" stays pending, never failed.
async function searchTransaction(orderId) {
  requireConfigured();
  if (!orderId) throw new Error('Missing order id.');
  const oid = orderRef(orderId);
  const datastring = oid + vid();
  const data = await ipayFetch('/transaction/search', {
    vid: vid(), hash: hmac(datastring), oid,
  });
  if (Number(data.status) !== 1 || !data.data) return null;
  return data;
}

// Best-effort check of the hash iPay returns with a search result.
// The docs give the formula as
//   oid+vid+transaction_code+firstname+lastname+paid_at+payment_mode+sid
// (sid = data.session_id), but the accompanying comment lists the fields
// differently, so a mismatch here is treated as a WARNING, not a reason
// to refuse credit: the search itself is a server-to-server call signed
// with our own secret over TLS, and the credit checks below (oid, amount,
// payment mode, reasonCode) are what actually decide. Callers should log
// a mismatch and still rely on those checks.
function verifySearchHash(data) {
  try {
    const d = data.data || {};
    const datastring = String(d.oid || '') + vid() + String(d.transaction_code || '')
      + String(d.firstname || '') + String(d.lastname || '') + String(d.paid_at || '')
      + String(d.payment_mode || '') + String(d.session_id || '');
    const expected = crypto.createHmac('sha256', process.env.IPAY_SECRET_KEY).update(datastring).digest('hex');
    return expected === String(data.hash || '');
  } catch (_e) {
    return false;
  }
}

module.exports = {
  ipayConfigured,
  initiateStkPush,
  initiateTransaction,
  triggerStkPush,
  searchTransaction,
  verifySearchHash,
  normalisePhone,
  orderRef,
  IPAY_STATUS,
  IPAY_CALLBACK_URL,
};
