'use strict';

const { OAuth2Client } = require('google-auth-library');
const cfg = require('./config');

const DISCORD_API = 'https://discord.com/api';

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
    prompt: 'consent',
  });
  return `https://discord.com/oauth2/authorize?${params.toString()}`;
}

async function exchangeDiscordCode({ code, clientId, clientSecret, redirectUri }) {
  try {
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
    });
    const res = await fetch(`${DISCORD_API}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function fetchDiscordUser(accessToken) {
  try {
    const res = await fetch(`${DISCORD_API}/users/@me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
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
};