'use strict';

// Env values pasted into dashboards often carry a trailing newline or wrapping
// quotes; both break OAuth/DB credentials in confusing ways.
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
  WORLD_SIZE: 1000,
  WORLD_HALF: 500,
  MAX_PLAYERS: 320,
  TICK_RATE: 95,       // MUST be 95ms -- client hardcodes 95 in Cl() and Ge() interpolation

  // Food
  FOOD_COUNT_MAX: 5000,
  // NOTE: must match the client's actual portionDict food-id range, decoded
  // from media/registry.wormzilla -- the real registry only defines food
  // texture ids 0-33 (34 entries: "food_0".."food_33"). Ability orb textures
  // live at a SEPARATE, non-contiguous id range (200-207, "ability_0a".."
  // ability_7a") in that same dict -- they are not "food ids 34-41" as a
  // contiguous range might suggest. Sending any id outside 0-33 for food (the
  // old value of 42 produced ids up to 41, landing in the 34-41 gap that
  // doesn't exist in the registry) makes the client's texture lookup
  // (T.La.prototype.tl -> this.Um[gb]) return undefined, which crashes with
  // "Cannot read properties of undefined (reading 'Ja')" the next render
  // frame (T.ol.De.prototype.rc reading that undefined value's .Ja field).
  FOOD_TYPES: 34,
  // Food mass. Every score display is floor(kb * 50) (see Player.getScore), so
  // points -> kb is pts / 50. A common candy is worth 1-5 points: wormate.io
  // pops a "+1" on a candy pickup and its worms only reach the thousands after
  // a long run, so growth has to come from eating many of them, not from one.
  FOOD_SCORE_MIN: 1,
  FOOD_SCORE_MAX: 5,
  // A dead worm leaves its body as up to BODY_FOOD_MAX_CHUNKS pieces that
  // together carry this share of the victim's mass -- killing a grown worm
  // pays far more than a candy, and the bigger the victim the fatter the
  // chunks become.
  BODY_FOOD_SHARE: 0.5,
  BODY_FOOD_MAX_CHUNKS: 50,
  
  // Ability orbs (potions)
  ABILITY_COUNT_MAX: 50,
  // Texture id space: the client resolves a spawn's "gb" byte to
  // portionDict entry 200+gb, i.e. sprites "ability_0a".."ability_7a" in
  // /images/abilities.webp (the outlined variants, bottom two rows of the
  // sheet). Keep this at 8 even though only seven types are spawned below.
  ABILITY_TYPES: 8,
  // The seven potions we ship. Type ids are fixed by the client: T.Jc in
  // 0tEwHoKWpm.js maps 0 -> velocity_ability, 1 -> flex_ability,
  // 2 -> magnet_ability, so those three must keep their ids. Type 6 (the
  // "+" orb) is deliberately absent, so it is never spawned.
  // A def without durationMs grants nothing: the orb is picked up, flies to
  // the mouth and disappears -- that is the whole "?" potion.
  ABILITY_DEFS: {
    0: { durationMs: 40000, speedMult: 1.5 },  // >>  +50% speed
    1: { durationMs: 40000, turnMult: 2 },     // ∞   turns twice as fast
    2: { durationMs: 40000, magnet: true },    // U   sucks in nearby food
    3: { durationMs: 120000, growMult: 2 },    // x2  grow twice as fast
    4: { durationMs: 40000, growMult: 5 },     // x5
    5: { durationMs: 20000, growMult: 10 },    // x10
    7: {},                                     // ?   no effect, no duration
  },
  ABILITY_SPAWN_TYPES: [0, 1, 2, 3, 4, 5, 7],
  // Magnet reach, in multiples of the worm's own head radius (the same
  // "jb" figure the eat radius is derived from -- see collision.js). A
  // small worm ends up with a flat minimum reach so the powerup is still
  // worth picking up at 3 segments.
  MAGNET_RADIUS_MULT: 12,
  MAGNET_MIN_RADIUS: 25,
  // Food positions are baked into the spawn id the client uses as its
  // dictionary key (see packPosToId in worldState.js), so the client cannot
  // render food moving. The magnet therefore eats the food it reaches -- the
  // client's own eat animation flies the sweets into the mouth -- with a
  // per-tick cap so a worm inside a food cloud does not vacuum all of it.
  MAGNET_EATS_PER_TICK: 4,
  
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
  // Fraction of the remaining angle error applied per tick. The flex potion
  // (ability type 1) multiplies this, then the result is clamped to 1.
  // 1.0 = the head points at the cursor on the very next tick. The client
  // predicts the local worm with the same instant turn (see Lp() in
  // 0tEwHoKWpm.js), so both simulations follow the same path and the
  // reconciliation only has to absorb the network latency offset. Keeping
  // this below 1 made the predicted worm lead the authoritative one through
  // every turn and get pulled back, which read as lag.
  TURN_RATE: 1.0,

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
  
  // Bots (testing only)
  // Server-side worms with no socket. They wander, eat, dodge the wall and
  // each other, and respawn when they die. The arena is kept at BOT_COUNT
  // worms total: each real player that joins replaces one bot.
  BOT_COUNT: 20,
  // Cap bot length so bot bodies stay small. Every live worm's full segment
  // array is broadcast to every real client every tick, so letting 20 bots
  // grow to the 200-segment cap would multiply packet size and CPU for no
  // benefit. kb 5 is ~16 segments (see calcSegmentCount).
  BOT_MAX_KB: 5,
  BOT_WALL_MARGIN: 80,      // start steering back toward the centre this far from the wall
  BOT_AVOID_RADIUS: 60,     // steer away from other worms inside this distance
  BOT_FOOD_SEARCH: 220,     // furthest distance a bot looks for a food target
  BOT_RETARGET_MS: 900,     // how often a bot picks a new food target

  // Auth
  GOOGLE_CLIENT_ID: '189957581422-476kf5r5i2kili987fbjhgtkosnr7ujd.apps.googleusercontent.com',
  TURNSTILE_SECRET: '1x0000000000000000000000000000000AA', // Replace with real secret
  TURNSTILE_VERIFY_URL: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',

  // Discord OAuth2 (set these as environment variables on the host).
  // trim() + quote stripping: a pasted secret with a trailing newline or
  // surrounding quotes makes Discord answer invalid_client even though the
  // value "looks" right in the dashboard.
  DISCORD_CLIENT_ID: envValue('DISCORD_CLIENT_ID'),
  DISCORD_CLIENT_SECRET: envValue('DISCORD_CLIENT_SECRET'),
  // Optional override; defaults to <RENDER_EXTERNAL_URL or request origin>/api/auth/discord/callback
  DISCORD_REDIRECT_URI: envValue('DISCORD_REDIRECT_URI'),
  
  // Token
  TOKEN_EXPIRE_DAYS: 30,
  
  // Minimap
  MINIMAP_SIZE: 500,
  MINIMAP_TICK_INTERVAL: 5, // every N ticks
};
