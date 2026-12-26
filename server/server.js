'use strict';

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');

const cfg = require('./config');
const db = require('./database');
const catalog = require('./catalog');
const { encodeResponse } = require('./protocol');
const { verifyGoogleJWT, verifyTurnstile, validateUsername,
        googleAuthorizeUrl, exchangeGoogleCode, fetchGoogleUser } = require('./auth');
const { startGameServer, createSession, getPlayerCount } = require('./gameServer');

// ─── Init (async startup) ──────────────────────────────────────────────────
// db.init() is called in startServer() below

const app = express();
// Render terminates TLS in front of the app; trust the proxy so req.protocol
// (used to build the OAuth redirect URI) is https.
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

function googleRedirectUri(req) {
  const fixed = (cfg.GOOGLE_REDIRECT_URI || '').trim();
  if (fixed) return fixed;
  // Prefer Render's canonical URL over the request Host header: the Host can
  // differ between the authorize click and the callback (www vs apex, mobile
  // in-app browser), and Google rejects the code exchange with
  // redirect_uri_mismatch unless the redirect_uri is byte-for-byte the one
  // used to authorize.
  const render = (process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  if (render) return `${render.startsWith('http') ? render : `https://${render}`}/api/auth/google/callback`;
  return `${publicBaseUrl(req)}/api/auth/google/callback`;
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
// canonical/og:url tags match the host actually serving the site, avoiding
// references to a domain the application does not control.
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
app.use(express.static(CLIENT_ROOT, {
  index: false,
  maxAge: '1h',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  },
}));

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

// Serve registry file directly (already XOR-encoded).
// Revalidated on every load: a client holding an old copy reads stale texture
// ids (the candy/loot portion ids grew), and a food texture it does not know is
// a client side crash, so this file must never be served from a blind cache.
app.get('/media/registry.wormzilla', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(CLIENT_ROOT, 'media', 'registry.wormzilla'));
});

// Also serve the one in /js/
app.get('/js/registry.wormzilla', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(CLIENT_ROOT, 'js', 'registry.wormzilla'));
});

// ─── GET /api/login/:token ─────────────────────────────────────────────────

app.get('/api/login/:token', rateLimit, (req, res) => {
  res.set('Cache-Control', 'no-store');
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
    if (!user || user.is_banned || db.tokenExpired(user)) {
      return encodedResponse(res, { code: 202 });
    }
    const data = db.formatUserResponse(user, getActiveServers());
    return encodedResponse(res, { code: 200, data });
  } catch (err) {
    console.error('[/api/key_login]', err);
    res.status(500).send('Internal error');
  }
});
app.post('/api/guest_login/', rateLimit, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.status(410).json({ code: 410, a: 'Guest login is disabled. Sign in with Google to play.' });
});

// ─── Google OAuth2 login ───────────────────────────────────────────────────

// Short-lived CSRF state tokens (single-instance server).
// The redirect_uri used in the authorize request is stored with the state so
// the token exchange sends back byte-for-byte the same value: Google answers
// redirect_uri_mismatch whenever the two differ, which is what happens when the
// callback arrives on a different host/proto than the one that started the
// flow (proxy, www vs apex, mobile in-app browser, etc.).
const oauthStates = new Map();
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
// A state can be presented more than once for a short grace window: mobile
// browsers/WebViews and custom tabs frequently request the callback URL twice
// (prefetch/speculative load, intent hand-off). Replaying the state within
// this window is idempotent because the code itself is redeemed only once.
const OAUTH_STATE_REPLAY_MS = 60 * 1000;
// code -> { issuedAt, promise } so a duplicate callback reuses the same result
// instead of redeeming an already-used code (Google answers invalid_grant).
const oauthCodeExchanges = new Map();
const OAUTH_CODE_TTL_MS = 5 * 60 * 1000;

// Non-secret diagnostic shown on the error page and in the logs, so the real
// Google failure (invalid_client, redirect_uri_mismatch, ...) is visible
// without exposing the client secret, the code, or the tokens.
function googleFailureReason(t) {
  if (t.reason === 'network') return 'network';
  if (t.error) {
    return String(t.error).toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 40) || 'unknown_error';
  }
  return `http_${t.status || 0}`;
}

function googleFailureHint(t, redirectUri) {
  if (t.reason === 'network') {
    return 'The host could not reach accounts.google.com / oauth2.googleapis.com (DNS/firewall/outage).';
  }
  if (t.error === 'redirect_uri_mismatch') {
    return `The redirect_uri is not registered for this OAuth client. Add exactly "${redirectUri}" under Authorized redirect URIs in Google Cloud Console > APIs & Services > Credentials.`;
  }
  if (t.error === 'invalid_client') {
    return 'GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET is wrong or was reset. Copy both from Google Cloud Console > Credentials into the Render env vars.';
  }
  if (t.error === 'invalid_grant') {
    return 'Google rejected the authorization code (already used or expired, or the redirect_uri differs from the authorize call). Start the sign-in again from the site.';
  }
  if (t.error === 'access_denied') return 'The Google account did not grant access.';
  return 'See https://developers.google.com/identity/protocols/oauth2/web-server#exchange-authorization-code.';
}

// Shown when the two env vars are missing, so the owner sees exactly what to
// paste where instead of a blank 503.
function notConfiguredPage(redirectUri) {
  return `<!doctype html><meta charset="utf-8"><title>Google sign-in not configured</title>
<body style="font-family:system-ui,sans-serif;background:#160b26;color:#eee;padding:32px;line-height:1.6">
<h2 style="margin-top:0">Google sign-in is not configured yet</h2>
<p>Set these environment variables on the host and redeploy:</p>
<ul><li><code>GOOGLE_CLIENT_ID</code></li><li><code>GOOGLE_CLIENT_SECRET</code></li></ul>
<p>In Google Cloud Console &rarr; APIs &amp; Services &rarr; Credentials &rarr; your OAuth client,
register this exact redirect URI:</p>
<p><code style="background:#2b1742;padding:6px 10px;border-radius:6px;word-break:break-all">${redirectUri}</code></p>
<p>Once configured, return to the game and sign in with Google.</p>`;
}

app.get('/api/auth/google/status', rateLimit, (req, res) => {
  // Booleans only for the secret: this endpoint is public and is the quickest
  // way to tell "the host lost the variables" apart from "the variables are
  // there but Google rejects the redirect_uri". The client id is public (it
  // travels in every authorize URL), so it is echoed in full to compare with
  // Google Cloud Console > Credentials.
  res.json({
    configured: !!(cfg.GOOGLE_CLIENT_ID && cfg.GOOGLE_CLIENT_SECRET),
    redirect_uri: googleRedirectUri(req),
    redirect_source: cfg.GOOGLE_REDIRECT_URI
      ? 'GOOGLE_REDIRECT_URI'
      : (process.env.RENDER_EXTERNAL_URL ? 'RENDER_EXTERNAL_URL' : 'request_host'),
    client_id: cfg.GOOGLE_CLIENT_ID || null,
    env: {
      GOOGLE_CLIENT_ID: !!process.env.GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET: !!process.env.GOOGLE_CLIENT_SECRET,
      GOOGLE_REDIRECT_URI: !!process.env.GOOGLE_REDIRECT_URI,
      RENDER_EXTERNAL_URL: process.env.RENDER_EXTERNAL_URL || null,
    },
  });
});

app.get('/api/auth/google', (req, res) => {
  if (!cfg.GOOGLE_CLIENT_ID || !cfg.GOOGLE_CLIENT_SECRET) {
    return res.status(503).type('html').send(notConfiguredPage(googleRedirectUri(req)));
  }
  const now = Date.now();
  for (const [s, entry] of oauthStates) {
    if (now - entry.issuedAt > OAUTH_STATE_TTL_MS) oauthStates.delete(s);
  }
  const state = crypto.randomBytes(16).toString('hex');
  const redirectUri = googleRedirectUri(req);
  oauthStates.set(state, { issuedAt: now, redirectUri, usedAt: null });

  return res.redirect(googleAuthorizeUrl({
    clientId: cfg.GOOGLE_CLIENT_ID,
    redirectUri,
    state,
  }));
});

// Redeem an authorization code at most once per code; concurrent or repeated
// callbacks for the same code share the first exchange's result.
function redeemGoogleCode(code, redirectUri) {
  const now = Date.now();
  for (const [c, entry] of oauthCodeExchanges) {
    if (now - entry.issuedAt > OAUTH_CODE_TTL_MS) oauthCodeExchanges.delete(c);
  }

  const existing = oauthCodeExchanges.get(code);
  if (existing) {
    existing.hits = (existing.hits || 0) + 1;
    return existing.promise;
  }

  const promise = exchangeGoogleCode({
    code,
    clientId: cfg.GOOGLE_CLIENT_ID,
    clientSecret: cfg.GOOGLE_CLIENT_SECRET,
    redirectUri,
  });

  // Keep the result (success or failure) for the whole TTL. Deleting a failed
  // entry made a duplicate callback send the same already-used code to Google
  // again; Google then answered "invalid_grant", hiding the first real error.
  oauthCodeExchanges.set(code, { issuedAt: now, promise, hits: 0 });
  return promise;
}

app.get('/api/auth/google/callback', async (req, res) => {
  try {
    if (!cfg.GOOGLE_CLIENT_ID || !cfg.GOOGLE_CLIENT_SECRET) {
      return res.status(503).type('html').send(notConfiguredPage(googleRedirectUri(req)));
    }
    const { code, state, error, error_description: errorDescription } = req.query;

    if (error) {
      // Google itself refused the authorization (user cancelled, etc.).
      console.warn('[Google] authorization denied:', { error, error_description: errorDescription });
      return res.redirect('/?google_error=denied');
    }

    const entry = typeof state === 'string' ? oauthStates.get(state) : null;
    const now = Date.now();
    if (!code || typeof code !== 'string' || !entry || now - entry.issuedAt > OAUTH_STATE_TTL_MS) {
      console.warn('[Google] callback rejected: unknown/expired state or invalid code', {
        has_code: !!code,
        code_type: Array.isArray(code) ? 'array' : typeof code,
        has_state: !!state,
      });
      return res.redirect('/?google_error=state');
    }
    if (entry.usedAt && now - entry.usedAt > OAUTH_STATE_REPLAY_MS) {
      console.warn('[Google] callback rejected: state replayed after grace window');
      return res.redirect('/?google_error=state');
    }
    const replayed = !!entry.usedAt;
    entry.usedAt = entry.usedAt || now;
    entry.callbacks = (entry.callbacks || 0) + 1;

    const tokenData = await redeemGoogleCode(code, entry.redirectUri);
    if (!tokenData.ok) {
      const reason = googleFailureReason(tokenData);
      const exchange = oauthCodeExchanges.get(code);
      console.error('[Google] token exchange failed', {
        reason,
        http_status: tokenData.status,
        error: tokenData.error,
        error_description: tokenData.description,
        redirect_uri: entry.redirectUri,
        callback_seq: entry.callbacks,
        cached_hits: exchange ? exchange.hits : 0,
        hint: googleFailureHint(tokenData, entry.redirectUri),
      });
      return res.redirect(`/?google_error=token&google_reason=${encodeURIComponent(reason)}`);
    }

    const profile = await fetchGoogleUser(tokenData.token.access_token);
    if (!profile) return res.redirect('/?google_error=user');

    let user = db.findByGoogleId(profile.id);
    if (!user) {
      let base = String(profile.name || 'Player').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 16);
      if (base.length < 3) base = (base + 'Player').slice(0, 16);
      let username = base;
      let n = 1;
      while (db.findByUsername(username)) {
        username = `${base.slice(0, 12)}_${n++}`;
      }
      user = db.createUser({
        google_id: profile.id,
        username,
        mail: profile.email,
        google_name: profile.name || null,
        google_picture: profile.picture || null,
      });
    } else {
      // Name and photo live in the Google account and can change there; keep
      // the stored copy fresh on every sign-in. The in-game username is NOT
      // touched: players may have customised it.
      db.updateGoogleProfile(user.user_id, {
        name: profile.name,
        picture: profile.picture,
        mail: profile.email,
      });
      user = db.findByUserId(user.user_id) || user;
    }

    if (user.is_banned) {
      return res.redirect('/?google_error=banned');
    }

    // Hand the session token to the client; it finishes login through the
    // existing key-login flow (the token is the same one /api/key_login/ uses).
    // The same value also goes into a short-lived cookie as a fallback: some
    // in-app browsers drop query parameters on redirect, and the cookie lets
    // the page still recover the key in that case.
    const token = user.token;
    try {
      res.cookie('wz_gk', token, {
        maxAge: 2 * 60 * 1000,
        path: '/',
        sameSite: 'lax',
        secure: req.protocol === 'https',
        httpOnly: false,
      });
    } catch { /* cookies blocked: the fragment still works */ }
    // The session token goes in the URL fragment, not the query string: a
    // fragment is never sent to the server, so the token stays out of access
    // logs and Referer headers. The short-lived cookie is the fallback for
    // browsers/WebViews that drop fragments.
    console.log('[Google] sign-in ok', { user_id: user.user_id, replayed, callbacks: entry.callbacks });
    return res.redirect(`/#google_key=${encodeURIComponent(token)}`);
  } catch (err) {
    console.error('[/api/auth/google/callback]', err);
    return res.redirect('/?google_error=server');
  }
});

// ─── POST /api/start_game/ ────────────────────────────────────────────────

app.post('/api/start_game/', upload.none(), (req, res) => {
  try {
    const token = req.body.token || '';
    if (!token) return res.json({ code: 401 });

    const user = db.findByToken(token);
    if (!user || user.is_banned || db.tokenExpired(user)) {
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

  // Read-only effective VIP state, including code-only permanent grants.
  const vipState = db.getEffectiveVipState(user);
  const expiresAt = vipState.vip_expires ? new Date(vipState.vip_expires) : null;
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

    // Price and availability come from the registry the client itself uses,
    // so the two sides can never disagree about what an item costs.
    const info = catalog.itemInfo(itemType === 'skin' ? 'skins' : `${itemType}s`, itemId);
    if (!info) return res.status(400).send('Unknown item');
    const price = info.price;

    const owned = db.ownedIds(user[ownedKey], []);
    if (!owned.includes(itemId)) owned.push(itemId);

    db.run(`UPDATE users SET ${ownedKey}=?, coins=coins-? WHERE user_id=? AND coins>=?`,
      [JSON.stringify(owned), price, user.user_id, price]);

    res.status(200).send('ok');
  } catch (err) {
    console.error('[/api/buy-property]', err);
    res.status(500).send('Internal error');
  }
});

// ─── POST /api/select-property/:token ─────────────────────────────────────
//
// The client's store only ever equipped items in memory: `Pa(id, type)` set
// the local choice, the sprite updated, and nothing was sent anywhere, so the
// next page load (or the server's own login payload) reset the worm to the
// skin stored in the DB. There was no endpoint to write that choice, so this
// one closes the loop: the store calls it whenever the previewed item changes.
//
// Free catalogue items (registry kind 0) are equipable by everyone; anything
// else has to be owned already.

app.post('/api/select-property/:token', upload.none(), (req, res) => {
  try {
    const user = db.findByToken(req.params.token);
    if (!user) return res.json({ code: 401 });

    const itemId = parseInt(req.query.id ?? req.body.id, 10);
    const rawType = String(req.query.type ?? req.body.type ?? '').toLowerCase();
    const itemType = rawType.endsWith('s') ? rawType.slice(0, -1) : rawType;

    const info = catalog.itemInfo(itemType === 'skin' ? 'skins' : `${itemType}s`, itemId);
    if (!info) return res.json({ code: 400 });

    if (info.kind !== 0) {
      const ownedKey = db.OWNED_COLUMNS[itemType];
      if (!ownedKey) return res.json({ code: 400 });
      if (!db.ownedIds(user[ownedKey], []).includes(itemId)) {
        return res.json({ code: 403 });
      }
    }

    db.setProperty(user.user_id, itemType, itemId);
    if (info.kind === 0) db.grantOwned(user.user_id, itemType, itemId);
    const fresh = db.findByUserId(user.user_id) || user;
    res.json({ code: 200, data: db.formatUserResponse(fresh), id: itemId, type: itemType });
  } catch (err) {
    console.error('[/api/select-property]', err);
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

  // The shipped skin catalogue replaced the upstream one (different id space),
  // so any skin a stored profile owns or wears may no longer exist.
  db.normalizeSkinCatalog(catalog.skinIds());

  // WebSocket shares the HTTP server/port so the game works behind a single
  // exposed port (Render terminates TLS and routes wss:// to this server).
  const server = app.listen(HTTP_PORT, () => {
    console.log(`[HTTP] Server listening on http://localhost:${HTTP_PORT}`);
  });

  startGameServer(server);

  // Every deploy stops the machine with SIGTERM. Flush before leaving so the
  // debounced Postgres save cannot swallow the last writes.
  ['SIGTERM', 'SIGINT'].forEach((sig) => {
    process.on(sig, () => {
      console.log(`[DB] ${sig}: flushing before shutdown`);
      Promise.resolve()
        .then(() => db.flush())
        .catch((e) => console.error('[DB] flush failed:', e.message))
        .finally(() => process.exit(0));
    });
  });
}

startServer().catch(err => {
  console.error('[FATAL]', err);
  process.exit(1);
});
