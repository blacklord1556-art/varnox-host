// Tiny .env loader — no dependency. Node does NOT read .env by itself,
// so without this, JWT_SECRET / BACKEND_URL / GOOGLE_* set in .env are
// silently ignored and the server falls back to the dev JWT secret.
// Load it FIRST, before any other src/ module (db.js reads DATABASE_PATH,
// auth.js reads JWT_SECRET at require time).
// Existing environment variables win over .env values.
const fs = require('fs');
const path = require('path');

function loadEnv() {
  const file = path.join(__dirname, '..', '.env');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (_e) { return; }
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 1) continue;
    const key = t.slice(0, eq).trim();
    let val = t.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = val;
  }
}
loadEnv();
module.exports = { loadEnv };
