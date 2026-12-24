'use strict';

// One-time session-token rotation after the game.db.bin exposure.
// This invalidates every existing token: users must sign in again with
// Google/Discord. Accounts with no linked provider cannot be recovered.
//
// Take a backup first. Usage:
//   CONFIRM_ROTATE=YES DATABASE_URL=... node server/scripts/rotate-tokens.js
// For a local file-only DB (no DATABASE_URL), add ALLOW_FILE_DB=YES.

const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const db = require('../database');

const DB_PATH = path.join(__dirname, '..', 'db', 'game.db.bin');

if (process.env.CONFIRM_ROTATE !== 'YES') {
  console.error('Refusing to run: set CONFIRM_ROTATE=YES after taking a backup.');
  process.exit(1);
}
if (!process.env.DATABASE_URL && process.env.ALLOW_FILE_DB !== 'YES') {
  console.error('Refusing to run without DATABASE_URL. For a local file DB, set ALLOW_FILE_DB=YES.');
  process.exit(1);
}

(async () => {
  if (fs.existsSync(DB_PATH)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = `${DB_PATH}.bak-${stamp}`;
    fs.copyFileSync(DB_PATH, backup);
    console.log(`backup: ${backup}`);
  }

  await db.init();
  const users = db.queryAll('SELECT user_id FROM users');
  const expires = new Date(Date.now() + 30 * 86400000).toISOString();

  for (const user of users) {
    db.run(
      'UPDATE users SET token = ?, token_expires = ? WHERE user_id = ?',
      [uuidv4(), expires, user.user_id],
    );
  }

  console.log(`rotated ${users.length} token(s); all existing sessions are invalid`);
  await new Promise((resolve) => setTimeout(resolve, 2000));
})().catch((err) => {
  console.error('rotation failed:', err.message);
  process.exit(1);
});
