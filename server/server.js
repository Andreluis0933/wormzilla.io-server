'use strict';

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');

const cfg = require('./config');
const db = require('./database');
const { encodeResponse } = require('./protocol');
const { verifyGoogleJWT, verifyTurnstile, validateUsername,
        discordAuthorizeUrl, exchangeDiscordCode, fetchDiscordUser,
        discordRateLimitRemainingMs } = require('./auth');
const { startGameServer, createSession, getPlayerCount } = require('./gameServer');

// ─── Init (async startup) ──────────────────────────────────────────────────
// db.init() is called in startServer() below

const app = express();
// Render terminates TLS in front of the app; trust the proxy so req.protocol
// (used to build the Discord redirect URI) is https.
app.set('trust proxy', true);
const upload = multer({ storage: multer.memoryStorage() });

// Serve client files from the repository root. The server sources, the
// SQLite database and the .git directory live under this same root, so they
// are blocked before static serving (they were downloadable at
// /server/db/game.db.bin and /.git/config before this guard).
const CLIENT_ROOT = path.join(__dirname, '..');
const INDEX_TEMPLATE = fs.readFileSync(path.join(CLIENT_ROOT, 'index.html'), 'utf8');

function publicBaseUrl(req) {
  return `${req.protocol}://${req.get('host')}`;
}

function discordRedirectUri(req) {
  const fixed = (cfg.DISCORD_REDIRECT_URI || '').trim();
  if (fixed) return fixed;
  // Prefer Render's canonical URL over the request Host header: the Host can
  // differ between the authorize click and the callback (custom domain, www,
  // mobile in-app browser), and Discord rejects the code exchange unless the
  // redirect_uri is byte-for-byte the one used to authorize.
  const render = (process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  if (render) return `${render.startsWith('http') ? render : `https://${render}`}/api/auth/discord/callback`;
  return `${publicBaseUrl(req)}/api/auth/discord/callback`;
}

// Basic hardening headers. No CSP: the page intentionally loads Google Ads,
// Fonts, Paddle and Turnstile and uses inline scripts.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  next();
});

app.use((req, res, next) => {
  let decoded;
  try { decoded = decodeURIComponent(req.path); } catch { return res.status(400).type('text').send('Bad request'); }
  const norm = path.posix.normalize(decoded).toLowerCase();
  const segments = norm.split('/');
  // Any dotfile segment is private, except .well-known (SEO/ACME files).
  const hasDotfile = segments.some((s) => s.startsWith('.') && s !== '.' && s !== '..' && s !== '.well-known');
  if (hasDotfile || norm === '/server' || norm.startsWith('/server/')) {
    return res.status(404).type('text').send('Not found');
  }
  next();
});

// index.html and the legal pages are served through a tiny template so the
// canonical/og:url tags match the host that is actually serving the site (no
// claiming wormzilla.io from an onrender.com URL, which reads as
// impersonation).
const PUBLIC_PAGES = {
  '/index.html': INDEX_TEMPLATE,
  '/about.html': fs.readFileSync(path.join(CLIENT_ROOT, 'about.html'), 'utf8'),
  '/privacy.html': fs.readFileSync(path.join(CLIENT_ROOT, 'privacy.html'), 'utf8'),
  '/terms.html': fs.readFileSync(path.join(CLIENT_ROOT, 'terms.html'), 'utf8'),
};
const pageCache = new Map();
function sendPage(req, res, pagePath) {
  const template = PUBLIC_PAGES[pagePath] || INDEX_TEMPLATE;
  const base = publicBaseUrl(req);
  const cacheKey = `${base}|${pagePath}`;
  let html = pageCache.get(cacheKey);
  if (!html) {
    html = template.split('__BASE_URL__').join(base);
    if (pageCache.size > 64) pageCache.clear();
    pageCache.set(cacheKey, html);
  }
  res.set('Cache-Control', 'no-cache');
  res.type('html').send(html);
}

app.get('/', (req, res) => sendPage(req, res, '/index.html'));
app.get('/index.html', (req, res) => sendPage(req, res, '/index.html'));
app.get('/about.html', (req, res) => sendPage(req, res, '/about.html'));
app.get('/privacy.html', (req, res) => sendPage(req, res, '/privacy.html'));
app.get('/terms.html', (req, res) => sendPage(req, res, '/terms.html'));
app.use(express.static(CLIENT_ROOT, { index: false }));

// ─── Helpers ───────────────────────────────────────────────────────────────

function getActiveServers() {
  // Primary server shown in the client's server list (Americas tab). It is
  // also servers[0], which /api/start_game hands to the client when it joins.
  // The host is the Render deployment; only the label/flag are localised.
  const port = process.env.PORT || cfg.HTTP_PORT;
  return [
    {
      a: 'Brazil — São Paulo',
      b: process.env.RENDER_EXTERNAL_URL
        ? process.env.RENDER_EXTERNAL_URL.replace('https://', 'wss://')
        : `ws://localhost:${port}`,
      c: getPlayerCount(),
      d: 'br',
      e: 'sa',
    },
  ];
}

function encodedResponse(res, obj) {
  res.type('text/plain').send(encodeResponse(JSON.stringify(obj)));
}

function getIP(req) {
  return (req.headers['cf-connecting-ip'] ||
    req.headers['x-forwarded-for'] ||
    req.socket.remoteAddress || '').split(',')[0].trim();
}

// ─── Rate limiting (simple in-memory) ─────────────────────────────────────

const ipRequestLog = new Map();
function rateLimit(req, res, next) {
  const ip = getIP(req);
  const now = Date.now();
  const log = ipRequestLog.get(ip) || [];
  const recent = log.filter(t => now - t < 1000);
  recent.push(now);
  ipRequestLog.set(ip, recent);
  if (recent.length > 10) return res.status(429).send('Too Many Requests');
  next();
}

// Tighter bucket for the unauthenticated VIP lookup: 5 requests/minute per IP.
const vipStatusLog = new Map();
function vipStatusRateLimit(req, res, next) {
  const ip = getIP(req);
  const now = Date.now();
  const cutoff = now - 60000;
  const recent = (vipStatusLog.get(ip) || []).filter(t => t > cutoff);
  recent.push(now);
  vipStatusLog.set(ip, recent);
  // Drop IPs that have gone quiet so the map cannot grow without bound.
  if (vipStatusLog.size > 5000) {
    for (const [key, times] of vipStatusLog) {
      if (!times.some(t => t > cutoff)) vipStatusLog.delete(key);
    }
  }
  if (recent.length > 5) return res.status(429).send('Too Many Requests');
  next();
}

// ─── Routes ────────────────────────────────────────────────────────────────

// Serve registry file directly (already XOR-encoded)
app.get('/media/registry.wormzilla', (req, res) => {
  res.sendFile(path.join(CLIENT_ROOT, 'media', 'registry.wormzilla'));
});

// Also serve the one in /js/
app.get('/js/registry.wormzilla', (req, res) => {
  res.sendFile(path.join(CLIENT_ROOT, 'js', 'registry.wormzilla'));
});

// ─── GET /api/login/:token ─────────────────────────────────────────────────

app.get('/api/login/:token', rateLimit, (req, res) => {
  try {
    const user = db.findByToken(req.params.token);
    if (!user) {
      return encodedResponse(res, { code: 404, a: 'Token not found.' });
    }
    if (user.is_banned) {
      return encodedResponse(res, { code: 201, a: user.ban_reason || 'You are banned.' });
    }
    const data = db.formatUserResponse(user, getActiveServers());
    return encodedResponse(res, { code: 200, data });
  } catch (err) {
    console.error('[/api/login]', err);
    res.status(500).send('Internal error');
  }
});

// ─── POST /api/google_login/:google_jwt ────────────────────────────────────

app.post('/api/google_login/:google_jwt', rateLimit, async (req, res) => {
  try {
    const payload = await verifyGoogleJWT(req.params.google_jwt);
    if (!payload) {
      return encodedResponse(res, { code: 400, a: 'Invalid Google token.' });
    }

    const user = db.findByGoogleId(payload.sub);
    if (!user) {
      return encodedResponse(res, { code: 202 }); // not registered
    }
    if (user.is_banned) {
      return encodedResponse(res, { code: 201, a: user.ban_reason || 'You are banned.' });
    }
    const data = db.formatUserResponse(user, getActiveServers());
    return encodedResponse(res, { code: 200, data });
  } catch (err) {
    console.error('[/api/google_login]', err);
    res.status(500).send('Internal error');
  }
});

// ─── POST /api/register/:google_jwt ───────────────────────────────────────

app.post('/api/register/:google_jwt', rateLimit, upload.none(), async (req, res) => {
  try {
    const { username, cf_turn } = req.body;

    const turnstileOk = await verifyTurnstile(cf_turn, getIP(req));
    if (!turnstileOk) {
      return encodedResponse(res, { code: 400, a: 'Captcha failed.' });
    }

    const validation = validateUsername(username);
    if (validation === 'flagged') return encodedResponse(res, { code: 203 });
    if (validation !== 'ok') return encodedResponse(res, { code: 400, a: 'Invalid username.' });

    const payload = await verifyGoogleJWT(req.params.google_jwt);
    if (!payload) return encodedResponse(res, { code: 400, a: 'Invalid Google token.' });

    const existing = db.findByUsername(username.trim());
    if (existing) return encodedResponse(res, { code: 201 });

    const user = db.createUser({
      google_id: payload.sub,
      username: username.trim(),
      mail: payload.email,
    });

    const data = db.formatUserResponse(user, getActiveServers());
    return encodedResponse(res, { code: 200, data });
  } catch (err) {
    if (err.message && err.message.includes('UNIQUE')) {
      return encodedResponse(res, { code: 201 }); // username taken
    }
    console.error('[/api/register]', err);
    res.status(500).send('Internal error');
  }
});

// ─── POST /api/key_login/ ──────────────────────────────────────────────────

app.post('/api/key_login/', rateLimit, upload.none(), (req, res) => {
  try {
    const key = (req.body.key || '').trim();
    if (!key) return encodedResponse(res, { code: 202 });

    const user = db.findByToken(key);
    if (!user || user.is_banned) {
      return encodedResponse(res, { code: 202 });
    }
    const data = db.formatUserResponse(user, getActiveServers());
    return encodedResponse(res, { code: 200, data });
  } catch (err) {
    console.error('[/api/key_login]', err);
    res.status(500).send('Internal error');
  }
});
app.post('/api/guest_login/', rateLimit, upload.none(), (req, res) => {
  try {
    let user = null;
    for (let attempt = 0; attempt < 5 && !user; attempt++) {
      const username = 'Guest-' + Math.random().toString(36).slice(2, 8);
      try {
        user = db.createUser({ google_id: null, username, mail: null });
      } catch (e) {
        if (!(e.message && e.message.includes('UNIQUE'))) throw e;
      }
    }
    if (!user) return encodedResponse(res, { code: 500, a: 'Could not create guest.' });
 
    const data = db.formatUserResponse(user, getActiveServers());
    return encodedResponse(res, { code: 200, data });
  } catch (err) {
    console.error('[/api/guest_login]', err);
    res.status(500).send('Internal error');
  }
});

// ─── Discord OAuth2 login ──────────────────────────────────────────────────

// Short-lived CSRF state tokens (single-instance server).
// The redirect_uri used in the authorize request is stored with the state so
// the token exchange sends back byte-for-byte the same value: Discord rejects
// the exchange with invalid_grant ("Invalid OAuth2 redirect_uri") whenever the
// two differ, which is what happens when the callback arrives on a different
// host/proto than the one that started the flow (proxy, www vs apex, mobile
// in-app browser, etc.).
const discordStates = new Map();
const DISCORD_STATE_TTL_MS = 10 * 60 * 1000;
// A state can be presented more than once for a short grace window: mobile
// browsers/WebViews and custom tabs frequently request the callback URL twice
// (prefetch/speculative load, intent hand-off). Replaying the state within
// this window is idempotent because the code itself is redeemed only once.
const DISCORD_STATE_REPLAY_MS = 60 * 1000;
// code -> { issuedAt, promise } so a duplicate callback reuses the same token
// instead of redeeming an already-used code (Discord answers invalid_grant).
const discordCodeExchanges = new Map();
const DISCORD_CODE_TTL_MS = 5 * 60 * 1000;

// Non-secret diagnostic shown on the error page and in the logs, so the real
// Discord failure (invalid_client, invalid_grant, ...) is visible without
// exposing the client secret, the code, or the token.
function discordFailureReason(t) {
  if (t.status === 429 || t.reason === 'rate_limited') return 'rate_limited';
  if (t.reason === 'network') return 'network';
  if (t.error && t.error !== 'unknown_error') {
    return String(t.error).toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 40) || 'unknown_error';
  }
  const m = String(t.message || '').toLowerCase();
  const fields = Array.isArray(t.fields) ? t.fields : [];
  if (fields.includes('client_id') || /snowflake|client_id/.test(m)) return 'client_id_invalid';
  if (fields.includes('client_secret') || /client_secret/.test(m)) return 'client_secret_invalid';
  if (fields.includes('redirect_uri') || /redirect_uri|well formed url/.test(m)) return 'redirect_uri_invalid';
  if (fields.includes('code') || /\bcode\b/.test(m)) return 'code_invalid';
  return `http_${t.status || 0}`;
}

function discordFailureHint(t, redirectUri) {
  if (t.status === 429 || t.reason === 'rate_limited') {
    const sec = Math.ceil((t.retryAfterMs || 0) / 1000);
    const wait = !sec ? 'Wait a few minutes'
      : sec >= 120 ? `Wait about ${Math.ceil(sec / 60)} minutes`
      : `Wait about ${sec}s`;
    return `Discord is rate-limiting sign-in (HTTP 429). ${wait} before trying again; the server will not call Discord again until then.`;
  }
  if (t.reason === 'network') return 'The host could not reach discord.com (DNS/firewall/outage).';
  const m = String(t.message || '').toLowerCase();
  const fields = Array.isArray(t.fields) ? t.fields : [];
  if (fields.includes('client_id') || /snowflake/.test(m)) {
    return 'DISCORD_CLIENT_ID is not a valid Discord Application ID. Copy the numeric Application ID from the Developer Portal; the secret belongs in DISCORD_CLIENT_SECRET, not in the ID field.';
  }
  if (fields.includes('client_secret') || /client_secret/.test(m)) {
    return 'DISCORD_CLIENT_SECRET is wrong or was reset. Copy the current secret from the Discord Developer Portal into the Render env var.';
  }
  if (fields.includes('redirect_uri') || /redirect_uri|well formed url/.test(m)) {
    return `The redirect_uri is malformed or not registered. Add exactly "${redirectUri}" (full https URL, no quotes/spaces) under OAuth2 > Redirects in the Discord Developer Portal.`;
  }
  if (fields.includes('code') || /\bcode\b/.test(m)) {
    return 'Discord rejected the authorization code (already used/expired, or the callback arrived twice with the same code). Start the login again from the site and check callback_seq/code_type above.';
  }
  if (t.error === 'invalid_client') return 'DISCORD_CLIENT_ID or DISCORD_CLIENT_SECRET is wrong/rotated. Copy both from the Discord Developer Portal into Render env vars.';
  if (t.error === 'invalid_grant' && /redirect/i.test(t.description || t.message || '')) return `The redirect_uri is not registered for this app. Add exactly "${redirectUri}" under OAuth2 > Redirects in the Discord Developer Portal.`;
  if (t.error === 'invalid_grant') return 'The authorization code was already redeemed or expired, or the redirect_uri differs from the authorize call.';
  if (t.error === 'invalid_request') return 'A required OAuth2 parameter is missing or malformed.';
  return 'See https://discord.com/developers/docs/topics/oauth2#authorization-code-grant.';
}

function discordRateLimitRedirect(res) {
  const sec = Math.max(1, Math.ceil(discordRateLimitRemainingMs() / 1000));
  res.set('Retry-After', String(sec));
  return res.redirect(`/?discord_error=token&discord_reason=rate_limited&retry_after=${sec}`);
}

app.get('/api/auth/discord/status', rateLimit, (req, res) => {
  const redirectUri = discordRedirectUri(req);
  res.json({
    configured: !!(cfg.DISCORD_CLIENT_ID && cfg.DISCORD_CLIENT_SECRET),
    redirect_uri: redirectUri,
    redirect_source: cfg.DISCORD_REDIRECT_URI
      ? 'DISCORD_REDIRECT_URI'
      : (process.env.RENDER_EXTERNAL_URL ? 'RENDER_EXTERNAL_URL' : 'request_host'),
  });
});

app.get('/api/auth/discord', (req, res) => {
  if (!cfg.DISCORD_CLIENT_ID || !cfg.DISCORD_CLIENT_SECRET) {
    return res.status(503).send('Discord login is not configured.');
  }
  if (discordRateLimitRemainingMs() > 0) return discordRateLimitRedirect(res);
  const now = Date.now();
  for (const [s, entry] of discordStates) {
    if (now - entry.issuedAt > DISCORD_STATE_TTL_MS) discordStates.delete(s);
  }
  const state = crypto.randomBytes(16).toString('hex');
  const redirectUri = discordRedirectUri(req);
  discordStates.set(state, { issuedAt: now, redirectUri, usedAt: null });

  return res.redirect(discordAuthorizeUrl({
    clientId: cfg.DISCORD_CLIENT_ID,
    redirectUri,
    state,
  }));
});

// Redeem an authorization code at most once per code; concurrent or repeated
// callbacks for the same code share the first exchange's result.
function redeemDiscordCode(code, redirectUri) {
  const now = Date.now();
  for (const [c, entry] of discordCodeExchanges) {
    if (now - entry.issuedAt > DISCORD_CODE_TTL_MS) discordCodeExchanges.delete(c);
  }

  const existing = discordCodeExchanges.get(code);
  if (existing) {
    existing.hits = (existing.hits || 0) + 1;
    return existing.promise;
  }

  const promise = exchangeDiscordCode({
    code,
    clientId: cfg.DISCORD_CLIENT_ID,
    clientSecret: cfg.DISCORD_CLIENT_SECRET,
    redirectUri,
  });

  // Keep the result (success or failure) for the whole TTL. Deleting a failed
  // entry made a duplicate callback send the same already-used code to Discord
  // again; Discord then answered "Invalid code", hiding the first real error.
  discordCodeExchanges.set(code, { issuedAt: now, promise, hits: 0 });
  return promise;
}

app.get('/api/auth/discord/callback', async (req, res) => {
  try {
    if (!cfg.DISCORD_CLIENT_ID || !cfg.DISCORD_CLIENT_SECRET) {
      return res.status(503).send('Discord login is not configured.');
    }
    const { code, state, error, error_description: errorDescription } = req.query;
    const codeType = Array.isArray(code) ? 'array' : typeof code;
    const codeLen = typeof code === 'string' ? code.length : 0;

    if (error) {
      // Discord itself refused the authorization (user cancelled, etc.).
      console.warn('[Discord] authorization denied:', { error, error_description: errorDescription });
      return res.redirect('/?discord_error=denied');
    }

    const entry = typeof state === 'string' ? discordStates.get(state) : null;
    const now = Date.now();
    if (!code || typeof code !== 'string' || !entry || now - entry.issuedAt > DISCORD_STATE_TTL_MS) {
      console.warn('[Discord] callback rejected: unknown/expired state or invalid code', {
        has_code: !!code,
        code_type: codeType,
        code_len: codeLen,
        has_state: !!state,
        state_type: Array.isArray(state) ? 'array' : typeof state,
      });
      return res.redirect('/?discord_error=state');
    }
    if (entry.usedAt && now - entry.usedAt > DISCORD_STATE_REPLAY_MS) {
      console.warn('[Discord] callback rejected: state replayed after grace window');
      return res.redirect('/?discord_error=state');
    }
    if (discordRateLimitRemainingMs() > 0) return discordRateLimitRedirect(res);
    const replayed = !!entry.usedAt;
    entry.usedAt = entry.usedAt || now;
    entry.callbacks = (entry.callbacks || 0) + 1;
    console.warn('[Discord] callback accepted', {
      seq: entry.callbacks,
      code_type: codeType,
      code_len: codeLen,
      state_age_ms: now - entry.issuedAt,
      replayed,
    });

    const tokenData = await redeemDiscordCode(code, entry.redirectUri);
    if (!tokenData.ok) {
      const reason = discordFailureReason(tokenData);
      const exchange = discordCodeExchanges.get(code);
      console.error('[Discord] token exchange failed', {
        reason,
        http_status: tokenData.status,
        error: tokenData.error,
        error_description: tokenData.description,
        message: tokenData.message,
        fields: tokenData.fields,
        retry_after_ms: tokenData.retryAfterMs || 0,
        global: !!tokenData.global,
        redirect_uri: entry.redirectUri,
        callback_seq: entry.callbacks,
        code_len: codeLen,
        cached_hits: exchange ? exchange.hits : 0,
        hint: discordFailureHint(tokenData, entry.redirectUri),
      });
      if (reason === 'rate_limited') return discordRateLimitRedirect(res);
      return res.redirect(`/?discord_error=token&discord_reason=${encodeURIComponent(reason)}`);
    }

    const du = await fetchDiscordUser(tokenData.token.access_token);
    if (!du || !du.id) {
      if (discordRateLimitRemainingMs() > 0) return discordRateLimitRedirect(res);
      return res.redirect('/?discord_error=user');
    }

    let user = db.findByDiscordId(String(du.id));
    if (!user) {
      let base = (du.global_name || du.username || 'Player')
        .replace(/[^a-zA-Z0-9_]/g, '').slice(0, 16);
      if (base.length < 3) base = (base + 'Player').slice(0, 16);
      let username = base;
      let n = 1;
      while (db.findByUsername(username)) {
        username = `${base.slice(0, 12)}_${n++}`;
      }
      user = db.createUser({
        discord_id: String(du.id),
        username,
        mail: du.email || null,
      });
    }

    if (user.is_banned) {
      return res.redirect('/?discord_error=banned');
    }

    // Hand the session token to the client; it finishes login through the
    // existing key-login flow (the token is the same one /api/key_login/ uses).
    // The same value also goes into a short-lived cookie as a fallback: some
    // in-app browsers drop query parameters on redirect, and the cookie lets
    // the page still recover the key in that case.
    const token = user.token;
    try {
      res.cookie('wz_dk', token, {
        maxAge: 2 * 60 * 1000,
        path: '/',
        sameSite: 'lax',
        secure: req.protocol === 'https',
        httpOnly: false,
      });
    } catch { /* cookies blocked: the query parameter still works */ }
    // The session token goes in the URL fragment, not the query string: a
    // fragment is never sent to the server, so the token stays out of access
    // logs and Referer headers. The short-lived cookie is the fallback for
    // browsers/WebViews that drop fragments.
    return res.redirect(`/#discord_key=${encodeURIComponent(token)}`);
  } catch (err) {
    console.error('[/api/auth/discord/callback]', err);
    return res.redirect('/?discord_error=server');
  }
});

// ─── POST /api/start_game/ ────────────────────────────────────────────────

app.post('/api/start_game/', upload.none(), (req, res) => {
  try {
    const token = req.body.token || '';
    if (!token) return res.json({ code: 401 });

    const user = db.findByToken(token);
    if (!user || user.is_banned) {
      return res.json({ code: 401 });
    }

    // Create a session so game server knows this user
    createSession(token, user.user_id);

    const servers = getActiveServers();
    return res.json({
      code: 200,
      url: servers[0].b,
      v: 4,
      // The client keeps this string as the label shown in the in-game HUD
      // header (`k.je` in 0tEwHoKWpm.js) and only ever displays it -- it is
      // not used as a clock. Sending Date.now() here printed a raw 13-digit
      // epoch timestamp in the HUD. The server's display name is what the
      // HUD header expects (it is the same value the server-list click path
      // passes as k.je).
      t: servers[0].a,
    });
  } catch (err) {
    console.error('[/api/start_game]', err);
    res.status(500).send('Internal error');
  }
});

// ─── POST /api/get_leaderboard/ ───────────────────────────────────────────

app.post('/api/get_leaderboard/', upload.none(), (req, res) => {
  try {
    const token = req.body.a || '';
    const type = req.body.b || 'score';

    const user = db.findByToken(token);
    const list = db.getLeaderboard(type);

    return res.json({
      list: list.map(u => ({
        id: u.user_id,
        username: u.username,
        kills: u.kills,
        headshots: u.headshots,
        max_score: Math.floor(u.max_score * 50),
        level: u.level,
      })),
      me: user ? user.user_id : null,
    });
  } catch (err) {
    console.error('[/api/get_leaderboard]', err);
    res.status(500).send('Internal error');
  }
});

// ─── POST /api/nick-change/ ───────────────────────────────────────────────

app.post('/api/nick-change/', upload.none(), async (req, res) => {
  try {
    const { token, username, cf_turn } = req.body;

    const turnstileOk = await verifyTurnstile(cf_turn, getIP(req));
    if (!turnstileOk) return res.json({ code: 400 });

    const user = db.findByToken(token || '');
    if (!user) return res.json({ code: 201 });
    if (user.name_cards <= 0) return res.json({ code: 202 });

    const validation = validateUsername(username);
    if (validation === 'flagged') return res.json({ code: 203 });
    if (validation !== 'ok') return res.json({ code: 400 });

    const existing = db.findByUsername(username.trim());
    if (existing && existing.user_id !== user.user_id) return res.json({ code: 201 });

    const ok = db.updateUsername(user.user_id, username.trim());
    return res.json({ code: ok ? 200 : 202 });
  } catch (err) {
    console.error('[/api/nick-change]', err);
    res.status(500).send('Internal error');
  }
});

// ─── GET /api/vip-status/:id ──────────────────────────────────────────
// Read-only lookup: does the account behind a public gg_<20 digits> id have an
// active VIP, and when does it expire? Returns nothing else -- no username,
// mail, token, role or stats -- and never writes. The id space is 10^20, so
// the route cannot be used to walk the user table.

app.get('/api/vip-status/:id', vipStatusRateLimit, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const id = String(req.params.id || '').trim();
  if (!/^gg_\d{20}$/.test(id)) {
    return res.status(400).json({ code: 400, a: 'Invalid player id.' });
  }

  const user = db.findByUserId(id);
  if (!user) return res.status(404).json({ code: 404, a: 'Player not found.' });

  // Same rule formatUserResponse() uses for "premium": vip_expires in the
  // future means active. Stored values are ISO strings; guard against junk.
  const expiresAt = user.vip_expires ? new Date(user.vip_expires) : null;
  const hasExpiry = !!expiresAt && !Number.isNaN(expiresAt.getTime());

  return res.json({
    code: 200,
    data: {
      vip: hasExpiry && expiresAt > new Date(),
      expires: hasExpiry ? expiresAt.toISOString() : null,
    },
  });
});

// ─── POST /api/gift_vip/ ──────────────────────────────────────────────────

app.post('/api/gift_vip/', upload.none(), (req, res) => {
  try {
    const tokenA = req.body.a || '';
    const playerId = (req.body.b || '').trim();

    const giver = db.findByToken(tokenA);
    if (!giver) return res.json({ code: 201 });

    // The client asks for the receiver's player id (the gg_<20 digits> shown in
    // Settings) and then reuses that same string as gift_id on
    // /api/verify_purchase/. Accepting the username too keeps the older gift
    // flow working.
    const receiver = db.findByUserId(playerId) || db.findByUsername(playerId);
    if (!receiver) return res.json({ code: 202 });

    return res.json({ code: 200, receiver_id: receiver.user_id });
  } catch (err) {
    console.error('[/api/gift_vip]', err);
    res.status(500).send('Internal error');
  }
});

// ─── POST /api/verify_purchase/ ───────────────────────────────────────────

app.post('/api/verify_purchase/', upload.none(), (req, res) => {
  try {
    const { token, product_token, product_id, gift_id } = req.body;
    const user = db.findByToken(token || '');
    if (!user) return res.json({ code: 201 });

    // Grant VIP based on product. gift_id is the receiver's player id
    // (gg_<20 digits>); username is accepted as a fallback.
    const giftId = (gift_id || '').trim();
    const targetUser = giftId
      ? (db.findByUserId(giftId) || db.findByUsername(giftId))
      : user;
    if (!targetUser) return res.json({ code: 202 });

    if (product_id && product_id.includes('vip')) {
      db.grantVip(targetUser.user_id, 1);
    }

    return res.json({ code: 200 });
  } catch (err) {
    console.error('[/api/verify_purchase]', err);
    res.status(500).send('Internal error');
  }
});

// ─── POST /api/buy-property/:token ────────────────────────────────────────

app.post('/api/buy-property/:token', upload.none(), (req, res) => {
  try {
    const user = db.findByToken(req.params.token);
    if (!user) return res.status(401).send('Unauthorized');

    const itemId = parseInt(req.query.id, 10);
    const itemType = String(req.query.type || '').toLowerCase();

    // itemType used to be interpolated straight into the column name
    // (`owned_${itemType}s`), which is SQL injection through an authenticated
    // endpoint. Map it to the real columns instead.
    const OWNED_COLUMNS = {
      skin: 'owned_skins',
      hat: 'owned_hats',
      eye: 'owned_eyes',
      mouth: 'owned_mouths',
      glasses: 'owned_glasses',
      glasse: 'owned_glasses',
    };
    const ownedKey = OWNED_COLUMNS[itemType];
    if (!ownedKey || !Number.isInteger(itemId)) {
      return res.status(400).send('Unknown item');
    }

    // Simplified: allow purchase if coins >= price
    // In production, look up price from registry
    const price = 0; // TODO: parse from registry

    const owned = db.safeJson(user[ownedKey] || '[]', []);
    if (!owned.includes(String(itemId))) owned.push(String(itemId));

    db.run(`UPDATE users SET ${ownedKey}=?, coins=coins-? WHERE user_id=? AND coins>=?`,
      [JSON.stringify(owned), price, user.user_id, price]);

    res.status(200).send('ok');
  } catch (err) {
    console.error('[/api/buy-property]', err);
    res.status(500).send('Internal error');
  }
});

// ─── GET /ads (anti-adblock) ──────────────────────────────────────────────

app.get('/ads', (req, res) => {
  res.status(200).send('');
});

// ─── Catch-all: 404 for anything not explicitly served ────────────────────
// The game is a single page at "/" with no client-side routes. Returning the
// game page for arbitrary paths (soft 404s, e.g. /wp-login.php, /admin) makes
// the site look like it serves content at every URL, which is both an SEO
// problem and a phishing smell. Unknown paths, including /api/*, are 404s.

app.get('*', (req, res) => {
  res.status(404).type('text').send('Not found');
});

// ─── Start ────────────────────────────────────────────────────────────────

async function startServer() {
  const HTTP_PORT = process.env.PORT || cfg.HTTP_PORT;

  await db.init();
  console.log('[DB] Database initialized');

  // WebSocket shares the HTTP server/port so the game works behind a single
  // exposed port (Render terminates TLS and routes wss:// to this server).
  const server = app.listen(HTTP_PORT, () => {
    console.log(`[HTTP] Server listening on http://localhost:${HTTP_PORT}`);
  });

  startGameServer(server);
}

startServer().catch(err => {
  console.error('[FATAL]', err);
  process.exit(1);
});
