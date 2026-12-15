// JWT auth helpers. Real accounts only — no demo login in the real version.
const jwt = require('jsonwebtoken');
const db = require('./db');

const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-change-me-in-env';
if (!process.env.JWT_SECRET) {
  console.warn('[auth] WARNING: JWT_SECRET is not set — using a dev default. Set a long random JWT_SECRET in .env before going live.');
}

const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
function isAdminEmail(email) {
  return !!ADMIN_EMAIL && typeof email === 'string' && email.trim().toLowerCase() === ADMIN_EMAIL;
}
// If ADMIN_EMAIL is set and matches this user, make sure the DB row is admin.
// This is how the owner becomes admin without any hardcoded password:
// set ADMIN_EMAIL in .env, or run `npm run make-admin -- <gmail>`.
function syncAdminRole(user) {
  if (!user) return user;
  if (isAdminEmail(user.email) && user.role !== 'admin') {
    db.prepare("UPDATE users SET role = 'admin', is_admin = 1 WHERE id = ?").run(user.id);
    return { ...user, role: 'admin', is_admin: 1 };
  }
  return user;
}

function signToken(user) {
  return jwt.sign(
    { id: user.id, email: user.email, role: user.role || 'user' },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not logged in. Please log in.' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (_e) {
    return res.status(401).json({ error: 'Session expired. Please log in again.' });
  }
}

// Admin only. Re-checks the role in the DB (not just the token) so a role
// change takes effect even on tokens issued before it.
function requireAdmin(req, res, next) {
  const row = db.prepare('SELECT id, email, role FROM users WHERE id = ?').get(req.user && req.user.id);
  if (!row || row.role !== 'admin') {
    return res.status(403).json({ error: 'Admin only. This account does not have admin access.' });
  }
  req.user = { ...req.user, role: row.role, email: row.email };
  next();
}

function isGmail(email) {
  return typeof email === 'string' && email.trim().toLowerCase().endsWith('@gmail.com');
}

module.exports = { signToken, authMiddleware, requireAdmin, isGmail, JWT_SECRET, isAdminEmail, syncAdminRole };
