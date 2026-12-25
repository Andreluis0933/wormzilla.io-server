'use strict';

const { OAuth2Client } = require('google-auth-library');
const cfg = require('./config');

const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const GOOGLE_HTTP_TIMEOUT_MS = 10000;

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

// ─── Google OAuth2 (authorization code flow) ───────────────────────────────

function googleAuthorizeUrl({ clientId, redirectUri, state }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    // openid+email+profile are non-sensitive scopes: the consent screen needs
    // no Google verification, so a free project works for every player.
    scope: 'openid email profile',
    state,
    access_type: 'online',
    prompt: 'select_account',
  });
  return `${GOOGLE_AUTHORIZE_URL}?${params.toString()}`;
}

async function exchangeGoogleCode({ code, clientId, clientSecret, redirectUri }) {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
  });

  let res;
  try {
    res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body,
      signal: AbortSignal.timeout(GOOGLE_HTTP_TIMEOUT_MS),
    });
  } catch (err) {
    console.error('[Google] token exchange request failed:', {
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
    // Google's OAuth error shape: { error, error_description }. Never log the
    // request body or headers: they carry the client secret and the code.
    const error = (data && data.error) || `http_${res.status}`;
    const description = (data && data.error_description) || '';
    console.error('[Google] token exchange rejected:', {
      http_status: res.status,
      error,
      error_description: description,
      redirect_uri: redirectUri,
      body_bytes: text.length,
    });
    return {
      ok: false,
      reason: 'google',
      status: res.status,
      error,
      description,
    };
  }

  return { ok: true, token: data };
}

async function fetchGoogleUser(accessToken) {
  try {
    const res = await fetch(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(GOOGLE_HTTP_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.error('[Google] userinfo failed:', { http_status: res.status, body_bytes: text.length });
      return null;
    }
    const data = await res.json();
    if (!data || !data.sub) return null;
    return {
      id: String(data.sub),
      email: data.email || null,
      name: data.name || data.given_name || '',
      picture: data.picture || null,
    };
  } catch (err) {
    console.error('[Google] userinfo request failed:', { reason: err.name, message: err.message });
    return null;
  }
}

module.exports = {
  verifyGoogleJWT,
  verifyTurnstile,
  validateUsername,
  googleAuthorizeUrl,
  exchangeGoogleCode,
  fetchGoogleUser,
};
