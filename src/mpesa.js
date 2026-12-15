// M-Pesa (Safaricom Daraja) — CONFIGURABLE PLACEHOLDER.
// ---------------------------------------------------------------------------
// This file documents how STK Push works and provides the shape of the
// integration. It does NOT charge anyone and does NOT contain credentials.
// To go live:
//   1. Create a Daraja app at https://developer.safaricom.co.ke
//      (Lipa Na M-Pesa Online, sandbox first, then production).
//   2. Fill MPESA_CONSUMER_KEY / MPESA_CONSUMER_SECRET / MPESA_SHORTCODE /
//      MPESA_PASSKEY / MPESA_CALLBACK_URL in .env.
//   3. Replace initiateStkPush() below with the real calls:
//        a. GET https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials
//           with Basic auth (consumer key:secret) -> access_token.
//        b. POST https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest
//           with Bearer access_token and body:
//             {
//               BusinessShortCode, Password: base64(shortcode + passkey + timestamp),
//               Timestamp: YYYYMMDDHHMMSS, TransactionType: "CustomerPayBillOnline",
//               Amount, PartyA: phone (2547XXXXXXXX), PartyB: shortcode,
//               PhoneNumber: phone, CallBackURL, AccountReference: "VARNOX-<orderId>",
//               TransactionDesc: "Varnox Host coins"
//             }
//        c. Safaricom calls MPESA_CALLBACK_URL with the result; the callback
//           handler in src/server.js (POST /api/coins/mpesa/callback) marks
//           the order paid and credits the coins — ONLY when the callback
//           reports ResultCode 0. Until then, orders stay "pending".
//   4. Test in sandbox with the Daraja test numbers before production.
// ---------------------------------------------------------------------------

function mpesaConfigured() {
  return Boolean(
    process.env.MPESA_CONSUMER_KEY &&
    process.env.MPESA_CONSUMER_SECRET &&
    process.env.MPESA_SHORTCODE &&
    process.env.MPESA_PASSKEY
  );
}

// Placeholder: never charges. Returns instructions the frontend shows.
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
  // Daraja is configured in env but the live call is intentionally not
  // implemented here — see the steps above. Replace this throw with the
  // real token + STK Push calls when you are ready to test in sandbox.
  throw new Error(
    'MPESA_NOT_IMPLEMENTED: Daraja credentials are present but the live STK Push call is not wired up yet. Follow src/mpesa.js steps 3a-3c.'
  );
}

module.exports = { mpesaConfigured, initiateStkPush };
