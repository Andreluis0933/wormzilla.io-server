'use strict';

const initSqlJs = require('sql.js');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const cfg = require('./config');

// The database is a single SQLite image that is dumped to disk between saves.
// On a container host that disk is the image layer, which every deploy throws
// away -> accounts and points are gone. A durable target therefore has to be
// configured in production: a mounted volume (DB_PATH/DATA_DIR outside the app
// directory) or the Postgres mirror (DATABASE_URL).
const DEFAULT_DB_PATH = path.join(__dirname, 'db', 'game.db.bin');
const APP_DIR = __dirname + path.sep;

function resolveDbPath() {
  if (process.env.DB_PATH) return path.resolve(process.env.DB_PATH);
  if (process.env.DATA_DIR) {
    return path.join(path.resolve(process.env.DATA_DIR), 'game.db.bin');
  }
  return DEFAULT_DB_PATH;
}

const DB_PATH = resolveDbPath();

let db = null;
let SQL = null;

function getDb() {
  if (!db) throw new Error('Database not initialized');
  return db;
}

function persistence() {
  if (pgEnabled()) {
    // The mirror only counts as storage when the driver is actually loadable.
    const driver = getPgPool();
    return {
      durable: !!driver,
      mode: driver ? 'postgres' : 'postgres (driver missing)',
      target: String(process.env.DATABASE_URL).replace(/\/\/[^@/]*@/, '//***@'),
    };
  }
  const durable = !path.resolve(DB_PATH).startsWith(APP_DIR);
  return { durable, mode: durable ? 'volume' : 'image', target: DB_PATH };
}

// Starting with a DB inside the image is a silent data-loss trap: the game
// happily writes users there and the next deploy resets everything. Refuse to
// boot when the host asks for persistence (REQUIRE_DB_PERSISTENCE=1) and only
// warn locally.
function assertPersistence() {
  const info = persistence();
  if (info.durable) return info;
  const why = pgEnabled()
    ? 'DATABASE_URL is set but the "pg" driver is not available'
    : `the database at ${DB_PATH} lives inside the app image and is wiped on every deploy; ` +
      'point DB_PATH/DATA_DIR at a mounted volume or set DATABASE_URL';
  if (process.env.REQUIRE_DB_PERSISTENCE === '1') {
    throw new Error('[DB] refusing to start without durable storage: ' + why);
  }
  console.warn('[DB] WARNING no durable storage: ' + why);
  return info;
}

// ─── Durable backing store (PostgreSQL) ────────────────────────────────────
// The game DB is a single in-memory SQLite image. When DATABASE_URL is set we
// persist that whole image to Postgres so data survives Render redeploys
// (Render's local disk is ephemeral). Without DATABASE_URL it stays file-only.
let pgPool = null;
let pgSaveTimer = null;
let pgSaving = false;

function pgEnabled() {
  return !!process.env.DATABASE_URL;
}

function getPgPool() {
  if (!pgEnabled()) return null;
  if (!pgPool) {
    try {
      const { Pool } = require('pg');
      pgPool = new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false },
        max: 3,
        connectionTimeoutMillis: 8000,
      });
      pgPool.on('error', (e) => console.error('[DB][pg] pool error:', e.message));
    } catch (e) {
      console.error('[DB][pg] driver not available:', e.message);
      return null;
    }
  }
  return pgPool;
}

async function pgLoadImage() {
  const pool = getPgPool();
  if (!pool) return null;
  await pool.query(
    'CREATE TABLE IF NOT EXISTS game_db (id INTEGER PRIMARY KEY, data BYTEA NOT NULL, updated_at TIMESTAMPTZ DEFAULT now())'
  );
  const res = await pool.query('SELECT data FROM game_db WHERE id = 1');
  return res.rows.length ? Buffer.from(res.rows[0].data) : null;
}

async function pgFlush() {
  const pool = getPgPool();
  if (!pool || !db || pgSaving) return;
  pgSaving = true;
  try {
    const data = Buffer.from(db.export());
    await pool.query(
      'INSERT INTO game_db (id, data, updated_at) VALUES (1, $1, now()) ' +
      'ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()',
      [data]
    );
  } catch (e) {
    console.error('[DB][pg] save error:', e.message);
  } finally {
    pgSaving = false;
  }
}

function schedulePgSave() {
  if (!pgEnabled() || pgSaveTimer) return;
  pgSaveTimer = setTimeout(() => { pgSaveTimer = null; pgFlush(); }, 1000);
  if (pgSaveTimer.unref) pgSaveTimer.unref();
}

function saveDb() {
  try {
    const data = Buffer.from(db.export());
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    // Write then rename: a crash mid-write must not leave a truncated image
    // behind, since that image is the whole database.
    const tmp = DB_PATH + '.tmp';
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, DB_PATH);
  } catch (e) {
    console.error('[DB] save error:', e.message);
  }
  schedulePgSave();
}

// Run before shutdown so a rolling deploy does not drop the last second of
// writes that the debounced Postgres flush is still holding.
async function flush() {
  if (pgSaveTimer) {
    clearTimeout(pgSaveTimer);
    pgSaveTimer = null;
  }
  if (!db) return;
  if (pgEnabled()) await pgFlush();
  else saveDb();
}

async function init() {
  if (db) return db;
  SQL = await initSqlJs();

  const store = assertPersistence();

  let pgImage = null;
  if (pgEnabled()) {
    try {
      pgImage = await pgLoadImage();
    } catch (e) {
      // Falling back to the local file would fork the data: the next flush
      // overwrites the authoritative copy with this stale one.
      if (process.env.DB_ALLOW_FILE_FALLBACK !== '1') {
        throw new Error('[DB][pg] cannot load the database image: ' + e.message);
      }
      console.error('[DB][pg] load error, using the local file:', e.message);
    }
  }

  if (pgImage) {
    db = new SQL.Database(pgImage);
  } else if (fs.existsSync(DB_PATH)) {
    const data = fs.readFileSync(DB_PATH);
    db = new SQL.Database(data);
  } else if (fs.existsSync(DEFAULT_DB_PATH)) {
    // First boot on an empty volume: start from the snapshot shipped in the
    // image instead of an empty database, otherwise the mount would look like
    // a fresh install and every account would be missing.
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    fs.copyFileSync(DEFAULT_DB_PATH, DB_PATH);
    db = new SQL.Database(fs.readFileSync(DB_PATH));
    console.log('[DB] Seeded ' + DB_PATH + ' from the shipped snapshot');
  } else {
    db = new SQL.Database();
  }

  console.log(`[DB] Store: ${store.mode} -> ${store.target}`);

  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT UNIQUE NOT NULL,
      token TEXT UNIQUE NOT NULL,
      google_id TEXT UNIQUE,
      discord_id TEXT UNIQUE,
      username TEXT UNIQUE NOT NULL,
      mail TEXT,
      google_name TEXT,
      google_picture TEXT,
      level INTEGER DEFAULT 1,
      kills INTEGER DEFAULT 0,
      headshots INTEGER DEFAULT 0,
      max_score REAL DEFAULT 0,
      points INTEGER DEFAULT 0,
      coins INTEGER DEFAULT 0,
      skin_id INTEGER DEFAULT 1,
      eyes_id INTEGER DEFAULT 0,
      mouth_id INTEGER DEFAULT 0,
      glasses_id INTEGER DEFAULT 0,
      hat_id INTEGER DEFAULT 0,
      best_survival REAL DEFAULT 0,
      name_cards INTEGER DEFAULT 0,
      vip_expires TEXT,
      zoom_expires TEXT,
      role INTEGER DEFAULT 0,
      is_banned INTEGER DEFAULT 0,
      ban_reason TEXT,
      owned_skins TEXT DEFAULT '["1"]',
      owned_hats TEXT DEFAULT '[]',
      owned_eyes TEXT DEFAULT '[]',
      owned_mouths TEXT DEFAULT '[]',
      owned_glasses TEXT DEFAULT '[]',
      created_at TEXT DEFAULT (datetime('now')),
      token_expires TEXT,
      texp TEXT
    );
  `);
  saveDb();

  // Migration: add discord_id to databases created before Discord login.
  // The committed seed predates this column; it is added on the first boot and
  // must be persisted and verified so findByDiscordId() cannot fail at runtime.
  let addedDiscordId = false;
  try {
    db.run('ALTER TABLE users ADD COLUMN discord_id TEXT');
    addedDiscordId = true;
  } catch (e) {
    if (!/duplicate column|already exists/i.test(e.message || '')) {
      console.error('[DB] discord_id migration failed:', e.message);
    }
  }
  try {
    db.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_discord ON users(discord_id)');
  } catch (e) {
    console.error('[DB] discord_id index failed:', e.message);
  }
  saveDb();
  try {
    const info = db.exec('PRAGMA table_info(users)');
    const cols = info && info[0] ? info[0].values.map((r) => r[1]) : [];
    if (cols.includes('discord_id')) {
      console.log(`[DB] discord_id column ready${addedDiscordId ? ' (added)' : ''}`);
    } else {
      console.error('[DB] discord_id column MISSING after migration');
    }
  } catch (e) {
    console.error('[DB] discord_id verification failed:', e.message);
  }

  // Migration: Google profile fields (display name + photo URL). Added on the
  // first boot of a DB created before Google sign-in; both are optional, so
  // guests and pre-existing accounts simply keep NULL.
  for (const col of ['google_name', 'google_picture']) {
    try {
      db.run(`ALTER TABLE users ADD COLUMN ${col} TEXT`);
    } catch (e) {
      if (!/duplicate column|already exists/i.test(e.message || '')) {
        console.error(`[DB] ${col} migration failed:`, e.message);
      }
    }
  }
  saveDb();
  try {
    const info = db.exec('PRAGMA table_info(users)');
    const cols = info && info[0] ? info[0].values.map((r) => r[1]) : [];
    const missing = ['google_name', 'google_picture'].filter((c) => !cols.includes(c));
    if (missing.length) console.error('[DB] Google profile columns MISSING after migration:', missing.join(','));
    else console.log('[DB] google_name/google_picture columns ready');
  } catch (e) {
    console.error('[DB] Google profile column verification failed:', e.message);
  }

  // Idempotent: only rows still on the old UUID format are rewritten, so an
  // account's public id is stable across restarts.
  migrateUserIds();

  // Owner-only permanent VIP (see ensureOwnerVip).
  ensureOwnerVip();

  // Auto-save every 30s
  setInterval(saveDb, 30000).unref();

  // First boot with Postgres but no stored image: seed it from the local DB
  // so the current users (including discord_id) are migrated immediately.
  if (pgEnabled() && !pgImage) {
    await pgFlush();
  }

  // Save on exit
  process.on('exit', saveDb);

  // Render sends SIGTERM on redeploy; flush to Postgres before exiting.
  const flushAndExit = async () => { try { await pgFlush(); } catch { /* ignore */ } process.exit(0); };
  process.once('SIGTERM', flushAndExit);
  process.once('SIGINT', flushAndExit);

  return db;
}

// ─── Query helpers ─────────────────────────────────────────────────────────

function rowsToObjects(results) {
  if (!results || results.length === 0) return [];
  const { columns, values } = results[0];
  return values.map(row => {
    const obj = {};
    columns.forEach((col, i) => obj[col] = row[i]);
    return obj;
  });
}

function queryAll(sql, params = []) {
  const results = db.exec(sql, params);
  return rowsToObjects(results);
}

function queryOne(sql, params = []) {
  const rows = queryAll(sql, params);
  return rows.length > 0 ? rows[0] : null;
}

function run(sql, params = []) {
  db.run(sql, params);
  saveDb();
}

// Tokens carry texp/token_expires; the client refuses to start a match once
// they lapse, so the server must agree or the login looks fine and the game
// silently refuses to start.
function tokenExpired(user) {
  if (!user) return true;
  const raw = user.texp || user.token_expires;
  if (!raw) return false;
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? ts < Date.now() : false;
}

// ─── User finders ──────────────────────────────────────────────────────────

function findByToken(token) {
  return queryOne('SELECT * FROM users WHERE token = ?', [token]);
}

function findByGoogleId(gid) {
  return queryOne('SELECT * FROM users WHERE google_id = ?', [gid]);
}

function findByDiscordId(did) {
  return queryOne('SELECT * FROM users WHERE discord_id = ?', [did]);
}

function findByUsername(name) {
  return queryOne('SELECT * FROM users WHERE username = ?', [name]);
}

function findByUserId(uid) {
  return queryOne('SELECT * FROM users WHERE user_id = ?', [uid]);
}

// ─── Public player id ──────────────────────────────────────────────────────
// Every account is identified by "gg_" + 20 digits (e.g. gg_12345678901234567890).
// This id is what the player sees in Settings, copies, and types to receive a
// gifted VIP, so it is generated once, stored in users.user_id, and never
// rewritten afterwards except by the one-time format migration below.
const PUBLIC_ID_LENGTH = 20;
const PUBLIC_ID_RE = new RegExp(`^gg_\\d{${PUBLIC_ID_LENGTH}}$`);

// Code-only permanent VIP grants. This does not write vip_expires or role to
// the database; effective VIP state is calculated whenever the account is read.
const CODE_PERMANENT_VIP_IDS = new Set([
  'gg_35282278045290336961',
]);
const CODE_PERMANENT_VIP_EXPIRES = '9999-12-31T23:59:59.000Z';

function hasCodePermanentVip(userId) {
  return CODE_PERMANENT_VIP_IDS.has(userId);
}

function getEffectiveVipState(user) {
  if (hasCodePermanentVip(user && user.user_id)) {
    return {
      vip_expires: CODE_PERMANENT_VIP_EXPIRES,
      role: Math.max(1, Number(user.role) || 0),
    };
  }
  return {
    vip_expires: user && user.vip_expires ? user.vip_expires : null,
    role: user && user.role ? user.role : 0,
  };
}

function generateUserId() {
  for (;;) {
    let digits = '';
    for (let i = 0; i < PUBLIC_ID_LENGTH; i++) digits += crypto.randomInt(0, 10);
    const id = `gg_${digits}`;
    if (!queryOne('SELECT 1 AS taken FROM users WHERE user_id = ?', [id])) return id;
  }
}

// Rewrites accounts created before this id format (they used a UUID) so that
// every row matches gg_<20 digits>. The Discord/Google link lives in its own
// column, so the account itself -- stats, coins, VIP, token -- is untouched.
function migrateUserIds() {
  const rows = queryAll('SELECT rowid AS rid, user_id FROM users');
  let changed = 0;
  for (const row of rows) {
    if (PUBLIC_ID_RE.test(row.user_id || '')) continue;
    // Raw handle instead of run(): one bulk save at the end beats rewriting
    // the whole DB image (file + Postgres) once per row.
    db.run('UPDATE users SET user_id = ? WHERE rowid = ?', [generateUserId(), row.rid]);
    changed++;
  }
  if (changed > 0) {
    saveDb();
    console.log(`[DB] migrated ${changed} account id(s) to gg_<20 digits>`);
  }
}

// ─── Owner permanent VIP ───────────────────────────────────────────────────
// One account gets VIP forever so the owner can test VIP features without
// paying. This is intentionally a hard-coded, idempotent DB update and NOT an
// endpoint/button: no player can trigger it, and it only ever touches this one
// user_id. "Permanent" is a far-future vip_expires so every existing
// premium check (formatUserResponse, the client's M["premium"]) sees it as
// active. role is raised to at least 1 as well.
const OWNER_USER_ID = 'gg_82360287812923998093';
const OWNER_VIP_EXPIRES = '9999-12-31T23:59:59.000Z';
const OWNER_VIP_MIN_EXPIRES = new Date('9000-01-01T00:00:00.000Z');

function ensureOwnerVip() {
  const user = queryOne('SELECT vip_expires, role FROM users WHERE user_id = ?', [OWNER_USER_ID]);
  if (!user) return;
  const alreadyPermanent =
    user.vip_expires && new Date(user.vip_expires) > OWNER_VIP_MIN_EXPIRES && (user.role || 0) >= 1;
  if (alreadyPermanent) return;
  db.run('UPDATE users SET vip_expires=?, role=MAX(role,1) WHERE user_id=?', [OWNER_VIP_EXPIRES, OWNER_USER_ID]);
  saveDb();
  console.log(`[DB] permanent VIP ensured for owner account ${OWNER_USER_ID}`);
}

// ─── User creation ─────────────────────────────────────────────────────────

function createUser({ google_id, discord_id, username, mail, google_name, google_picture }) {
  const user_id = generateUserId();
  const token = uuidv4();
  const now = new Date();
  const expires = new Date(now.getTime() + cfg.TOKEN_EXPIRE_DAYS * 86400000);
  const texp = expires.toISOString();

  run(`
    INSERT INTO users (user_id, token, google_id, discord_id, username, mail,
                       google_name, google_picture, token_expires, texp, owned_skins)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [user_id, token, google_id || null, discord_id || null, username, mail || null,
      google_name || null, google_picture || null, expires.toISOString(), texp, JSON.stringify(['1'])]);

  return findByToken(token);
}

// Refreshes the stored Google profile (display name, photo URL, e-mail) without
// touching the in-game username or any progression field.
function updateGoogleProfile(user_id, { name, picture, mail } = {}) {
  const sets = [];
  const params = [];
  if (name) { sets.push('google_name = ?'); params.push(String(name).slice(0, 100)); }
  if (picture) { sets.push('google_picture = ?'); params.push(String(picture).slice(0, 500)); }
  if (mail) { sets.push('mail = ?'); params.push(String(mail).slice(0, 200)); }
  if (!sets.length) return;
  params.push(user_id);
  run(`UPDATE users SET ${sets.join(', ')} WHERE user_id = ?`, params);
  saveDb();
}

// ─── Stats update ──────────────────────────────────────────────────────────

function updateStats(user_id, { kills, headshots, max_score, points }) {
  const user = findByUserId(user_id);
  if (!user) return;
  const newPoints = (user.points || 0) + points;
  const level = calculateLevel(newPoints);
  run(`
    UPDATE users SET
      kills = kills + ?,
      headshots = headshots + ?,
      max_score = MAX(max_score, ?),
      points = points + ?,
      level = ?
    WHERE user_id = ?
  `, [kills, headshots, max_score, points, level, user_id]);
}

// ─── Leaderboard ───────────────────────────────────────────────────────────

function getLeaderboard(type) {
  const orderMap = {
    kills:     'kills',
    score:     'max_score',
    headshots: 'headshots',
    level:     'level',
  };
  const col = orderMap[type] || 'max_score';
  return queryAll(
    `SELECT user_id, username, kills, headshots, max_score, level FROM users WHERE is_banned=0 ORDER BY ${col} DESC LIMIT 100`
  );
}

// ─── Username update ───────────────────────────────────────────────────────

function updateUsername(user_id, username) {
  const user = findByUserId(user_id);
  if (!user || user.name_cards <= 0) return false;
  run('UPDATE users SET username=?, name_cards=name_cards-1 WHERE user_id=?', [username, user_id]);
  return true;
}

// ─── VIP grant ─────────────────────────────────────────────────────────────

function grantVip(user_id, months = 1) {
  const user = findByUserId(user_id);
  if (!user) return false;
  const now = new Date();
  const base = (user.vip_expires && new Date(user.vip_expires) > now)
    ? new Date(user.vip_expires) : now;
  base.setMonth(base.getMonth() + months);
  run('UPDATE users SET vip_expires=?, role=MAX(role,1) WHERE user_id=?', [base.toISOString(), user_id]);
  return true;
}

// ─── Helpers ───────────────────────────────────────────────────────────────

function calculateLevel(totalPoints) {
  return Math.max(1, Math.floor(1 + Math.sqrt(totalPoints / 1000)));
}

function safeJson(str, def) {
  try { return JSON.parse(str); } catch { return def; }
}

// The client compares owned ids against numbers (`Kn(id, type)` does
// `this.M[type].includes(id)` with an int from the registry), so an owned list
// stored/returned as strings never matches and every skin/accessory shows up
// as locked. Normalise on the way out.
function ownedIds(str, def = []) {
  const arr = safeJson(str, def);
  return Array.isArray(arr)
    ? arr.map(v => parseInt(v, 10)).filter(Number.isFinite)
    : def;
}

// Equipped-item columns, keyed by the same type string the client sends.
const PROPERTY_COLUMNS = {
  skin: 'skin_id',
  skins: 'skin_id',
  eye: 'eyes_id',
  eyes: 'eyes_id',
  mouth: 'mouth_id',
  mouths: 'mouth_id',
  glasses: 'glasses_id',
  glasse: 'glasses_id',
  hat: 'hat_id',
  hats: 'hat_id',
};

function setProperty(userId, type, itemId) {
  const column = PROPERTY_COLUMNS[String(type || '').toLowerCase()];
  if (!column) return false;
  run(`UPDATE users SET ${column}=? WHERE user_id=?`, [itemId, userId]);
  return true;
}

const OWNED_COLUMNS = {
  skin: 'owned_skins',
  hat: 'owned_hats',
  eye: 'owned_eyes',
  mouth: 'owned_mouths',
  glasses: 'owned_glasses',
  glasse: 'owned_glasses',
};

/** Adds an id to a user's owned list (free items are granted on equip). */
function grantOwned(userId, type, itemId) {
  const column = OWNED_COLUMNS[String(type || '').toLowerCase()];
  if (!column) return false;
  const row = queryOne(`SELECT ${column} AS owned FROM users WHERE user_id=?`, [userId]);
  if (!row) return false;
  const owned = ownedIds(row.owned, []);
  if (owned.includes(itemId)) return true;
  owned.push(itemId);
  run(`UPDATE users SET ${column}=? WHERE user_id=?`, [JSON.stringify(owned), userId]);
  return true;
}

// Drop owned skins that no longer exist in the shipped catalogue (the id space
// changed when Worm Doce replaced the upstream catalogue) and keep the
// equipped skin valid. Idempotent: runs on every boot.
function normalizeSkinCatalog(validIds, fallback = 1) {
  const valid = new Set(validIds);
  const rows = queryAll('SELECT user_id, skin_id, owned_skins FROM users');
  for (const row of rows) {
    const owned = ownedIds(row.owned_skins, []).filter(id => valid.has(id));
    let skin = valid.has(row.skin_id) ? row.skin_id : (owned[0] || fallback);
    if (!owned.includes(skin)) owned.push(skin);
    if (row.skin_id !== skin || String(row.owned_skins) !== JSON.stringify(owned)) {
      run('UPDATE users SET skin_id=?, owned_skins=? WHERE user_id=?',
        [skin, JSON.stringify(owned), row.user_id]);
    }
  }
}

function formatUserResponse(user, servers = []) {
  const now = new Date();
  const vipState = getEffectiveVipState(user);
  const premium = (vipState.vip_expires && new Date(vipState.vip_expires) > now)
    ? new Date(vipState.vip_expires).toISOString() : null;
  const zoom = (user.zoom_expires && new Date(user.zoom_expires) > now)
    ? new Date(user.zoom_expires).toISOString() : null;

  return {
    user_id: user.user_id,
    token: user.token,
    mail: user.mail,
    username: user.username,
    google_name: user.google_name || null,
    google_picture: user.google_picture || null,
    level: user.level,
    kills: user.kills,
    headshots: user.headshots,
    max_score: user.max_score,
    points: user.points,
    coins: user.coins,
    skin_id: user.skin_id,
    eyes_id: user.eyes_id,
    mouth_id: user.mouth_id,
    glasses_id: user.glasses_id,
    hat_id: user.hat_id,
    best_survival: user.best_survival,
    name_cards: user.name_cards,
    premium,
    zoom,
    role: vipState.role,
    isConsentGiven: true,
    texp: user.texp,
    servers,
    skins: ownedIds(user.owned_skins, [1]),
    hats: ownedIds(user.owned_hats, []),
    eyes: ownedIds(user.owned_eyes, []),
    mouths: ownedIds(user.owned_mouths, []),
    glasses: ownedIds(user.owned_glasses, []),
  };
}

module.exports = {
  init,
  flush,
  persistence,
  dbPath: () => DB_PATH,
  getDb,
  run,
  queryAll,
  queryOne,
  findByToken,
  tokenExpired,
  findByGoogleId,
  findByDiscordId,
  findByUsername,
  findByUserId,
  createUser,
  updateGoogleProfile,
  generateUserId,
  migrateUserIds,
  updateStats,
  getLeaderboard,
  updateUsername,
  grantVip,
  calculateLevel,
  formatUserResponse,
  getEffectiveVipState,
  hasCodePermanentVip,
  safeJson,
  ownedIds,
  grantOwned,
  OWNED_COLUMNS,
  setProperty,
  normalizeSkinCatalog,
};
