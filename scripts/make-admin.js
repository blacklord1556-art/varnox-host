// Make a user an admin:  npm run make-admin -- <gmail>
// Usage: node scripts/make-admin.js blacklorddev@gmail.com
// The user must already have an account (register on the site first).
// No password is set or changed here — this only flips the role.
const db = require('../src/db');

const email = (process.argv[2] || '').trim().toLowerCase();
if (!email || !email.endsWith('@gmail.com')) {
  console.error('Usage: npm run make-admin -- <gmail>\nExample: npm run make-admin -- blacklorddev@gmail.com');
  process.exit(1);
}
const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
if (!user) {
  console.error(`No account found for ${email}. Register on the site first, then run this again.`);
  process.exit(1);
}
if (user.role === 'admin') {
  console.log(`${email} is already an admin.`);
  process.exit(0);
}
db.prepare("UPDATE users SET role = 'admin', is_admin = 1 WHERE id = ?").run(user.id);
console.log(`${email} is now an admin. Log out and log back in to get an admin token.`);
