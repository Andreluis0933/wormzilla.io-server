'use strict';

// Values pasted into hosting dashboards often keep a trailing newline or
// wrapping quotes; both break OAuth in confusing ways ("invalid_client" with a
// secret that looks correct in the panel).
function envValue(name) {
  return String(process.env[name] || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
}

module.exports = {
  // Server
  HTTP_PORT: 3000,
  WS_PORT: 8080,
  
  // World
  // Client default: lh=500, ef=4000 (SCALE_THRESHOLD), Og=7000 (GROWTH_FACTOR)
  // All game coordinates must be in [-500, 500] range to match client.
  // WORLD_HALF is also sent as the client's `lh`: it is the radius of the ring
  // the arena is drawn with and scales the tiled background, so it stays at
  // the client default 500 -- any other value puts the visible border away
  // from the wall the worms actually stop at.
  WORLD_SIZE: 1000,
  WORLD_HALF: 500,
  MAX_PLAYERS: 320,
  TICK_RATE: 95,       // MUST be 95ms -- client hardcodes 95 in Cl() and Ge() interpolation
  
  // Food
  // Candy density, not a "looks full" number: the camera only shows ~10 world
  // units around the worm, so what the player sees is
  // FOOD_COUNT_MAX / (pi * WORLD_HALF^2). 80k keeps the 0.1 pieces/unit^2 the
  // game had with the small arena; the whole field is replayed to every player
  // that joins, so much more than this turns the join packet into megabytes.
  FOOD_COUNT_MAX: parseInt(process.env.FOOD_COUNT_MAX || '80000', 10),
  // NOTE: must match the client's candy block in portionDict, decoded from
  // media/registry.wormzilla -- candy texture ids are 0-33 (34 entries:
  // "wdf_0".."wdf_33"); ids 34-57 are the death-loot colours below. Ability
  // orb textures live at a SEPARATE, non-contiguous id range (200-207,
  // "ability_0a".."ability_7a") in that same dict -- they are not "food ids
  // 34-41" as a contiguous range might suggest. Sending any id outside the
  // candy range for food made the client's texture lookup
  // (T.La.prototype.tl -> this.Um[gb]) return undefined, which crashes with
  // "Cannot read properties of undefined (reading 'Ja')" the next render
  // frame (T.ol.De.prototype.rc reading that undefined value's .Ja field).
  FOOD_TYPES: 34,
  // portionDict now also carries death-loot textures right after the candy
  // block: 34 = first loot colour (see tools/art/build_registry.py). The wire
  // byte must be able to reach them, so it is taken modulo this total.
  FOOD_TEXTURE_TYPES: 58,
  LOOT_TEXTURE_BASE: 34,
  LOOT_TYPES: 24,
  FOOD_VALUE: 0.02,

  // Death loot, sized from the dead worm: a long worm leaves more candy and
  // each piece is worth more, so eating a big corpse actually pays off.
  LOOT_MIN_PIECES: 4,
  LOOT_MAX_PIECES: 46,
  LOOT_PIECES_PER_SEGMENT: 0.8,
  LOOT_SCALE: 1.75,
  LOOT_MAX_SCALE: 2.9,
  LOOT_BASE_VALUE: 0.05,
  LOOT_VALUE_PER_KB: 0.012,
  LOOT_MAX_VALUE: 0.4,

  // Arena wall
  //
  // The client draws the arena as a hard circle of radius `lh` (WORLD_HALF)
  // and its segments are drawn much fatter than the collision radius: the
  // sprite scale in T.Le.Tj is `2 * jb` per side and the pulse in Ka() widens
  // it by up to 1.5x, so a worm stopped exactly at `lh - getRadius()` still
  // pokes its body through the ring. Stopping at `lh - 1.65 * getRadius()`
  // keeps the whole sprite inside the line the player can see, which is what
  // "hitting the wall" has to look like.
  WALL_MARGIN_MULT: 1.65,
  // half thickness of the drawn ring, in world units
  WALL_RING_HALF: 0.12,
  
  // Ability
  ABILITY_COUNT_MAX: 50,
  ABILITY_TYPES: 8,
  ABILITY_DURATION_MS: 10000,
  
  // Movement
  // The client has NO independent movement simulation -- it is a pure
  // authoritative-server renderer: it sends only angle+boost (see fr() in
  // 0tEwHoKWpm.js, called every 20ms from setInterval) and renders whatever
  // head/segment positions the server sends back (Section 11 "yl" parser ->
  // P.Ci(headX, headY, boost) directly on the local T.Le instance -- no
  // client-side speed formula exists to copy a number from).
  //
  // What the client DOES define is segment spacing "jb" (Ye.prototype.Ze in
  // T.Le): jb = 0.025 * (5 + 0.9 * segCount), matching calcSegmentCount()
  // above exactly. Every server tick unshifts exactly ONE new segment at the
  // new head position (see updatePlayerMovement below), so the distance the
  // head travels per tick IS the gap between consecutive segments. For that
  // gap to match the "jb" spacing the client expects between segments (the
  // same jb its own Rj()/Ge() smoothing assumes when interpolating segment
  // positions), per-tick speed must scale with jb -- a small ~10-segment worm
  // (jb≈0.35) and a max ~200-segment worm (jb≈4.625) need very different
  // absolute speeds to both look like "one segment-length per tick", which a
  // fixed BASE_SPEED constant could never satisfy for both sizes at once.
  // These are now multipliers on the worm's own current jb, not fixed units:
  BASE_SPEED_FACTOR: 2.5,   // 1.0x jb per tick = head advances exactly one segment-spacing
  BOOST_SPEED_FACTOR: 5,  // 2x jb per tick while boosting
  BOOST_COST: 0.003,
  
  // Worm
  // Initial kb chosen so worm spawns with score 12 (kb * 50 = 12 → kb = 0.24).
  // calcSegmentCount(0.24) returns 3 (minimum), giving a tiny starting worm.
  INITIAL_LENGTH: 0.24,
  MIN_LENGTH: 0.20,
  BOOST_MIN_LENGTH: 0.24,
  // ef and Og must match client defaults (from client source: lh=500, ef=4e3, Og=7e3)
  SCALE_THRESHOLD: 4000,
  GROWTH_FACTOR: 7000,
  MAX_SEGMENTS: 200,
  
  // Auth
  // Google OAuth2 (authorization code flow). Both values come from Google
  // Cloud Console > APIs & Services > Credentials > OAuth client (Web
  // application) and are supplied by the host's environment (Render: Service
  // > Environment). The literal client id is only a fallback so the legacy
  // /api/google_login endpoints keep working when the env var is absent.
  GOOGLE_CLIENT_ID: envValue('GOOGLE_CLIENT_ID')
    || '189957581422-476kf5r5i2kili987fbjhgtkosnr7ujd.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: envValue('GOOGLE_CLIENT_SECRET'),
  // Optional override; defaults to <RENDER_EXTERNAL_URL or request origin>/api/auth/google/callback
  GOOGLE_REDIRECT_URI: envValue('GOOGLE_REDIRECT_URI'),
  TURNSTILE_SECRET: '1x0000000000000000000000000000000AA', // Replace with real secret
  TURNSTILE_VERIFY_URL: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
  
  // Token
  TOKEN_EXPIRE_DAYS: 30,
  
  // Minimap
  MINIMAP_SIZE: 500,
  MINIMAP_TICK_INTERVAL: 5, // every N ticks
  // Grace period before a freshly joined player receives world packets; the
  // client needs it to finish building its sprite atlases.
  JOIN_WARMUP_MS: 400,
};
