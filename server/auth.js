'use strict';

const { OAuth2Client } = require('google-auth-library');
const cfg = require('./config');

const DISCORD_API = 'https://discord.com/api';
const DISCORD_HTTP_TIMEOUT_MS = 10000;

// Discord global rate limit (HTTP 429) cooldown. After a 429 we stop calling
// the API until retry_after elapses, so duplicate callbacks or a page refresh
// cannot keep hammering Discord.
let discordRateLimitedUntil = 0;
const DISCORD_RATE_LIMIT_MAX_MS = 60 * 60 * 1000;

function discordRateLimitRemainingMs() {
  return Math.max(0, discordRateLimitedUntil - Date.now());
}

function noteDiscordRateLimit(retryAfterMs) {
  const ms = Math.min(Math.max(0, retryAfterMs) + 1000, DISCORD_RATE_LIMIT_MAX_MS);
  discordRateLimitedUntil = Math.max(discordRateLimitedUntil, Date.now() + ms);
}

// Discord reports a 429 delay twice: the standard Retry-After header (seconds,
// fixed by the HTTP spec) and a "retry_after" field in the JSON body, whose
// unit is the ambiguous one. The two were previously combined with Math.max(),
// so a body value in milliseconds beat a correct seconds header and multiplied
// the cooldown by 1000 (a 3.5s limit became ~58 minutes). Now the header wins
// whenever it is present, the body is only a fallback and is read as seconds
// (what Discord documents), and every raw value is logged so the unit is
// verifiable from the next 429 instead of guessed. Never guess ms here: an
// over-long cooldown only delays sign-in, while a too-short one hammers
// Discord for the whole ban.
function discordRetryAfterMs(res, data, context) {
  const headerRaw = res.headers && res.headers.get ? res.headers.get('retry-after') : null;
  const resetRaw = res.headers && res.headers.get ? res.headers.get('x-ratelimit-reset-after') : null;
  const bodyRaw = data && data.retry_after !== undefined && data.retry_after !== null
    ? data.retry_after : null;

  let headerMs = 0;
  if (headerRaw !== null) {
    const sec = Number(headerRaw);
    if (Number.isFinite(sec)) headerMs = Math.max(0, sec * 1000);
    else {
      const at = Date.parse(headerRaw);
      if (Number.isFinite(at)) headerMs = Math.max(0, at - Date.now());
    }
  }

  let resetMs = 0;
  if (resetRaw !== null) {
    const sec = Number(resetRaw);
    if (Number.isFinite(sec)) resetMs = Math.max(0, sec * 1000);
  }

  const bodyNum = bodyRaw === null ? NaN : Number(bodyRaw);
  const bodyMs = Number.isFinite(bodyNum) ? Math.max(0, bodyNum * 1000) : 0;

  const ms = headerMs || resetMs || bodyMs;
  const source = headerMs ? 'retry-after header'
    : resetMs ? 'x-ratelimit-reset-after header'
    : bodyMs ? 'body retry_after (seconds)'
    : 'none';

  console.error('[Discord] 429 raw rate limit', {
    context: context || '',
    retry_after_body_raw: bodyRaw,
    retry_after_header_raw: headerRaw,
    reset_after_header_raw: resetRaw,
    body_global_raw: data ? data.global : undefined,
    interpreted_ms: ms,
    source,
  });

  return ms;
}

const googleClient = new OAuth2Client(cfg.GOOGLE_CLIENT_ID);

async function verifyGoogleJWT(credential) {
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: cfg.GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();
    return { sub: payload.sub, email: payload.email, name: payload.name };
  } catch (err) {
    return null;
  }
}

async function verifyTurnstile(token, remoteip) {
  // Skip verification in dev mode if using test secret
  if (cfg.TURNSTILE_SECRET === '1x0000000000000000000000000000000AA') {
    return true;
  }
  try {
    const body = new URLSearchParams({
      secret: cfg.TURNSTILE_SECRET,
      response: token,
    });
    if (remoteip) body.append('remoteip', remoteip);

    const res = await fetch(cfg.TURNSTILE_VERIFY_URL, {
      method: 'POST',
      body,
    });
    const data = await res.json();
    return data.success === true;
  } catch {
    return false;
  }
}

// Simple word filter – extend as needed
const BANNED_WORDS = ['admin', 'moderator', 'staff', 'wormzilla'];

function filterUsername(name) {
  const lower = name.toLowerCase();
  for (const w of BANNED_WORDS) {
    if (lower.includes(w)) return false;
  }
  return true;
}

function validateUsername(name) {
  if (!name || typeof name !== 'string') return 'empty';
  const trimmed = name.trim();
  if (trimmed.length < 3) return 'short';
  if (trimmed.length > 20) return 'long';
  if (!filterUsername(trimmed)) return 'flagged';
  return 'ok';
}

// ─── Discord OAuth2 (authorization code flow) ──────────────────────────────

function discordAuthorizeUrl({ clientId, redirectUri, state }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'identify email',
    state,
  });
  return `https://discord.com/oauth2/authorize?${params.toString()}`;
}

async function exchangeDiscordCode({ code, clientId, clientSecret, redirectUri }) {
  const waitMs = discordRateLimitRemainingMs();
  if (waitMs > 0) {
    return {
      ok: false,
      reason: 'rate_limited',
      status: 429,
      error: 'rate_limited',
      description: '',
      message: 'Discord rate limit cooldown active',
      fields: [],
      retryAfterMs: waitMs,
      global: true,
      cooldown: true,
    };
  }

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
  });

  let res;
  try {
    res = await fetch(`${DISCORD_API}/oauth2/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body,
      signal: AbortSignal.timeout(DISCORD_HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    console.error('[Discord] token exchange request failed:', {
      reason: err.name,
      message: err.message,
      redirect_uri: redirectUri,
    });
    return { ok: false, reason: 'network', status: 0 };
  }

  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* non-JSON body */ }

  if (!res.ok || !data || !data.access_token) {
    const is429 = res.status === 429;
    const retryAfterMs = is429 ? (discordRetryAfterMs(res, data, 'oauth2/token') || 60000) : 0;
    const isGlobal = is429 && (
      (res.headers && res.headers.get && res.headers.get('x-ratelimit-global') === 'true') ||
      !!(data && data.global)
    );
    if (is429) noteDiscordRateLimit(retryAfterMs);

    // Discord has two failure shapes:
    //   { "error": "invalid_client" }                       (OAuth errors)
    //   { "redirect_uri": ["Not a well formed URL."] }      (field validation)
    // Only the first was being read, so validation errors showed up as
    // "unknown_error" with no clue. Build a short, non-secret summary of both.
    let message = '';
    let fields = [];
    if (data && typeof data === 'object') {
      // "code" is the OAuth field (array) on validation errors, but a number
      // on generic Discord API errors (e.g. code: 0). Only keep the former.
      fields = Object.keys(data).filter(
        (k) => k !== 'access_token' && !(k === 'code' && typeof data[k] === 'number'),
      );
      if (data.error_description) message = String(data.error_description);
      else if (data.error) message = String(data.error);
      else {
        const parts = [];
        for (const k of fields) {
          const v = data[k];
          if (Array.isArray(v)) parts.push(`${k}: ${v.join(' ')}`);
          else if (typeof v === 'string') parts.push(`${k}: ${v}`);
        }
        message = parts.join(' | ');
      }
    }
    message = message.replace(/\s+/g, ' ').trim().slice(0, 200);

    // Log those fields only: never the request body or headers (they carry
    // the client secret/code). The message is Discord's own text and contains
    // no secret; "not snowflake" errors do echo the (public) client_id.
    console.error('[Discord] token exchange rejected:', {
      http_status: res.status,
      error: data && data.error,
      error_description: data && data.error_description,
      message,
      fields,
      retry_after_raw: data ? data.retry_after : undefined,
      retry_after_ms: retryAfterMs,
      global: isGlobal,
      redirect_uri: redirectUri,
      body_bytes: text.length,
      // 429/4xx bodies carry no secrets (message, retry_after, global, error
      // codes), so the raw text is safe to log and is what makes a unit
      // mismatch on retry_after diagnosable from Render's log.
      body_raw: text.slice(0, 300),
    });
    return {
      ok: false,
      reason: is429 ? 'rate_limited' : 'discord',
      status: res.status,
      error: (data && data.error) || (is429 ? 'rate_limited' : 'unknown_error'),
      description: (data && data.error_description) || '',
      message,
      fields,
      retryAfterMs,
      global: isGlobal,
    };
  }

  return { ok: true, token: data };
}

async function fetchDiscordUser(accessToken) {
  if (discordRateLimitRemainingMs() > 0) return null;
  try {
    const res = await fetch(`${DISCORD_API}/users/@me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(DISCORD_HTTP_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      if (res.status === 429) {
        let data = null;
        try { data = JSON.parse(text); } catch {}
        noteDiscordRateLimit(discordRetryAfterMs(res, data, 'users/@me') || 60000);
      }
      console.error('[Discord] users/@me failed:', { http_status: res.status, body_bytes: text.length });
      return null;
    }
    return await res.json();
  } catch (err) {
    console.error('[Discord] users/@me request failed:', { reason: err.name, message: err.message });
    return null;
  }
}

module.exports = {
  verifyGoogleJWT,
  verifyTurnstile,
  validateUsername,
  discordAuthorizeUrl,
  exchangeDiscordCode,
  fetchDiscordUser,
  discordRateLimitRemainingMs,
};