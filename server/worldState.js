'use strict';

const cfg = require('./config');

// ─── ID Generators ─────────────────────────────────────────────────────────

let nextPlayerId = 1;
let nextFoodId = 1;
let nextAbilityId = 1;

function genPlayerId() {
  const id = nextPlayerId++;
  if (nextPlayerId > 32767) nextPlayerId = 1;
  return id;
}
function genFoodId() { return nextFoodId++; }
function genAbilityId() { return nextAbilityId++; }

// ─── Math helpers ──────────────────────────────────────────────────────────

function randRange(min, max) { return min + Math.random() * (max - min); }

function randomWorldPos() {
  // Random point inside circle of radius WORLD_HALF
  const angle = Math.random() * 2 * Math.PI;
  const r = Math.sqrt(Math.random()) * (cfg.WORLD_HALF - 100);
  return { x: Math.cos(angle) * r, y: Math.sin(angle) * r };
}

// ─── Position packing for spawn IDs ────────────────────────────────────────
//
// The client never receives a separate x/y for food/ability spawns -- it
// decodes the position straight out of the same 32-bit value it uses as the
// dictionary key (T.Tn.h.zn/Gn in 0tEwHoKWpm.js):
//   x = ((id & 0xFFFF) / 32768 - 1) * (1.02 * WORLD_HALF)
//   y = (((id >>> 16) & 0xFFFF) / 32768 - 1) * (1.02 * WORLD_HALF)
// packPosToId() below is the exact inverse of that formula. This only
// affects the value written to the wire for new spawns -- the server's
// internal Map keys (food.id / ability.id from genFoodId/genAbilityId)
// are untouched, so collision lookups and the food/ability Maps keep
// working exactly as before.
function packPosToId(x, y) {
  const scale = 1.02 * cfg.WORLD_HALF; // matches client's Oi()
  let lowWord = Math.round((x / scale + 1) * 32768);
  let highWord = Math.round((y / scale + 1) * 32768);
  lowWord = Math.max(0, Math.min(65535, lowWord));
  highWord = Math.max(0, Math.min(65535, highWord));
  return ((highWord << 16) | lowWord) >>> 0;
}

// ─── Segment count from internal length ───────────────────────────────────

function calcSegmentCount(kb) {
  let p = kb;
  if (p > cfg.SCALE_THRESHOLD) {
    p = Math.atan((p - cfg.SCALE_THRESHOLD) / cfg.GROWTH_FACTOR) * cfg.GROWTH_FACTOR + cfg.SCALE_THRESHOLD;
  }
  const sqrtVal = Math.sqrt(4 * Math.pow(5 * p, 0.707106781186548) + 25);
  return Math.min(cfg.MAX_SEGMENTS, Math.max(3, Math.floor(5 * (sqrtVal - 5) + 1)));
}

// ─── Collision radius ──────────────────────────────────────────────────────

function collisionRadius(kb) {
  const segs = calcSegmentCount(kb);
  return 0.025 * (5 + 0.9 * segs);
}

// ─── Player / Worm ─────────────────────────────────────────────────────────

class Player {
  constructor({ userId, token, username, role, skin_id, eyes_id, mouth_id, hat_id, glasses_id, zoom, custom_color, ws }) {
    this.userId = userId;       // account id (gg_<20 digits>)
    this.token = token;
    this.id = genPlayerId();    // int16 game ID
    this.username = username;
    this.role = role || 0;
    this.skin_id = skin_id || 1;
    this.eyes_id = eyes_id || 0;
    this.mouth_id = mouth_id || 0;
    this.hat_id = hat_id || 0;
    this.glasses_id = glasses_id || 0;
    this.zoom = zoom || 0;
    this.custom_color = custom_color || 0;
    this.ws = ws;

    // Position
    const pos = randomWorldPos();
    this.headX = pos.x;
    this.headY = pos.y;
    this.angle = Math.random() * 2 * Math.PI;

    // Stats
    this.kb = cfg.INITIAL_LENGTH;      // internal length
    // Initial speed: same proportional-to-jb formula used every tick in
    // updatePlayerMovement() (gameServer.js) -- this is just the value before
    // the first tick runs, so it must match that formula instead of a fixed
    // constant (see BASE_SPEED_FACTOR comment in config.js).
    this.speed = cfg.BASE_SPEED_FACTOR * collisionRadius(this.kb);
    this.boosting = false;
    this.wallHit = false;

    // Segments: start with enough to fill initial length
    this.segments = this._initSegments();

    // Session stats
    this.sessionKills = 0;
    this.sessionHeadshots = 0;
    this.coins = 0;

    // Abilities: slot -> { type, charge 0-100 (share consumed), duration, expires }
    this.abilities = {};
    // Derived from the active abilities once per tick (see
    // updateAbilityEffects below) so movement and eating do not re-scan the
    // slots.
    this.abilityEffects = { speedMult: 1, turnMult: 1, growMult: 1, magnet: false };

    // Input queue
    this.inputAngle = this.angle;
    this.inputBoosting = false;
    this.inputBoostIntensity = 0;
    this.lastInputAt = 0;

    // State
    this.dead = false;
    this.spectating = false;
    this.isBot = false;      // server-driven worm with no socket (see bots.js)
    this.joinedAt = Date.now();
    // Tracks whether this player's own worm has been sent at least once in
    // buildUpdatePacket's Section 6 (worm position array). The client's
    // parser for that section (nl() in 0tEwHoKWpm.js) is the ONLY place that
    // calls Aa(true) on a worm object, which is what actually creates that
    // worm's render sprite (Ye.prototype.jh -> Wj()) -- Section 11 (yl(),
    // "my player data") never does. So our own worm must appear in Section 6
    // at least once (right after join) or it never gets a sprite and stays
    // invisible forever, even though Section 11 keeps updating its position
    // correctly every tick after that.
    this.selfRendered = false;
    // The client only creates a worm render object from the "new players"
    // section (hl() -> this.h.xb[id]); Section 6 silently skips ids it never
    // saw there. A client that joins after other worms (bots, or earlier
    // players) already exist therefore needs the full roster once, otherwise
    // those worms never appear for it.
    this.rosterSent = false;
  }

  _initSegments() {
    const count = calcSegmentCount(this.kb);
    // jb = segment spacing, matches client Ze(): 0.025 * (5 + 0.9 * segCount)
    const jb = 0.025 * (5 + 0.9 * count);
    const segs = [];
    for (let i = 0; i < count; i++) {
      segs.push({
        x: this.headX - Math.cos(this.angle) * i * jb,
        y: this.headY - Math.sin(this.angle) * i * jb,
      });
    }
    return segs;
  }

  getRadius() { return collisionRadius(this.kb); }
  getScore()  { return Math.floor(this.kb * 50); }
}

// ─── Food ──────────────────────────────────────────────────────────────────

class Food {
  constructor(x, y, type, sizeTier) {
    this.id = genFoodId();
    this.x = x;
    this.y = y;
    this.type = type !== undefined ? type : Math.floor(Math.random() * cfg.FOOD_TYPES);
    this.sizeTier = sizeTier !== undefined ? sizeTier : 1;
    this.isBodyFood = false;
    // Mass this piece is worth, in kb (HUD points = kb * 50). Decided at spawn
    // so a candy is worth the same 1-5 points to whoever eats it.
    this.kbValue = randomFoodKb();
  }
}

function randomFoodKb() {
  const span = cfg.FOOD_SCORE_MAX - cfg.FOOD_SCORE_MIN + 1;
  return (cfg.FOOD_SCORE_MIN + Math.floor(Math.random() * span)) / 50;
}

function spawnFood() {
  const pos = randomWorldPos();
  return new Food(pos.x, pos.y, Math.floor(Math.random() * cfg.FOOD_TYPES), 1);
}

// ─── Ability Orb ───────────────────────────────────────────────────────────

class Ability {
  constructor() {
    this.id = genAbilityId();
    const pos = randomWorldPos();
    this.x = pos.x;
    this.y = pos.y;
    this.type = cfg.ABILITY_SPAWN_TYPES[Math.floor(Math.random() * cfg.ABILITY_SPAWN_TYPES.length)];
  }
}

// ─── Ability effects ───────────────────────────────────────────────────────

// Drops expired potions and rebuilds the derived effect multipliers. Called at
// the top of every tick, before movement, so a potion that just expired stops
// affecting that same tick.
//
// Simultaneous potions of the same kind do not stack: the strongest one wins
// (x10 over x5 over x2), otherwise grabbing an x2 while an x10 is running
// would slow the worm down.
function updateAbilityEffects(player) {
  const now = Date.now();
  const effects = { speedMult: 1, turnMult: 1, growMult: 1, magnet: false };

  for (const [type, ab] of Object.entries(player.abilities)) {
    if (now >= ab.expires) {
      delete player.abilities[type];
      continue;
    }
    const def = cfg.ABILITY_DEFS[type];
    if (!def) continue;
    if (def.speedMult) effects.speedMult = Math.max(effects.speedMult, def.speedMult);
    if (def.turnMult) effects.turnMult = Math.max(effects.turnMult, def.turnMult);
    if (def.growMult) effects.growMult = Math.max(effects.growMult, def.growMult);
    if (def.magnet) effects.magnet = true;
    // The client's ability HUD prints Math.round((1 - charge/100) * duration)
    // as the countdown (xa() in 0tEwHoKWpm.js), so charge must be the share
    // ALREADY consumed: 0 at pickup, 100 as it runs out. Sending the share
    // left instead made the timer count up from 0.
    ab.charge = Math.min(
      100,
      Math.max(0, Math.round(((now - (ab.expires - ab.duration)) / ab.duration) * 100))
    );
  }

  player.abilityEffects = effects;
}

// ─── World State ───────────────────────────────────────────────────────────

class WorldState {
  constructor() {
    this.players = new Map();     // id -> Player
    this.food = new Map();        // id -> Food
    this.abilities = new Map();   // id -> Ability
    this.tickNumber = 0;
    this.worldTime = 0;

    // Event buffers (cleared each tick after broadcast)
    this.newFood = [];
    this.eatenFood = [];
    this.newAbilities = [];
    this.collectedAbilities = [];
    this.newPlayers = [];
    this.killEvents = [];
    this.wormUpdates = [];
    this.invisibleWorms = [];

    this._initFood();
    this._initAbilities();
  }

  _initFood() {
    while (this.food.size < cfg.FOOD_COUNT_MAX) {
      const f = spawnFood();
      this.food.set(f.id, f);
    }
  }

  _initAbilities() {
    while (this.abilities.size < cfg.ABILITY_COUNT_MAX) {
      const a = new Ability();
      this.abilities.set(a.id, a);
    }
  }

  addPlayer(player) {
    this.players.set(player.id, player);
    this.newPlayers.push(player);
    // Add all existing food to newFood so new player gets all initial food
    this.newFood.push(...this.food.values());
    // Add all existing abilities to newAbilities
    this.newAbilities.push(...this.abilities.values());
  }

  // Bots use this instead of addPlayer: they never receive a packet, so the
  // initial food/ability dump addPlayer performs would only inflate the
  // broadcast for every real client without the bot ever reading it.
  addBot(player) {
    this.players.set(player.id, player);
    this.newPlayers.push(player);
  }

  removePlayer(id) {
    this.players.delete(id);
  }

  maintainFood() {
    while (this.food.size < cfg.FOOD_COUNT_MAX) {
      const f = spawnFood();
      this.food.set(f.id, f);
      this.newFood.push(f);
    }
  }

  maintainAbilities() {
    while (this.abilities.size < cfg.ABILITY_COUNT_MAX) {
      const a = new Ability();
      this.abilities.set(a.id, a);
      this.newAbilities.push(a);
    }
  }

  spawnBodyFood(player) {
    const segs = player.segments;
    const bodyFoods = [];
    const step = Math.max(1, Math.floor(segs.length / cfg.BODY_FOOD_MAX_CHUNKS));
    const chunks = Math.ceil(segs.length / step);
    const chunkKb = chunks > 0 ? (player.kb * cfg.BODY_FOOD_SHARE) / chunks : 0;
    for (let i = 0; i < segs.length; i += step) {
      const f = new Food(segs[i].x, segs[i].y, cfg.FOOD_TYPES - 1, 3);
      f.isBodyFood = true;
      f.kbValue = chunkKb;
      this.food.set(f.id, f);
      bodyFoods.push(f);
    }
    this.newFood.push(...bodyFoods);
    return bodyFoods;
  }

  // Sorted by kb (worm length) -- used for the main scoreboard panel (opcode 3 gd entries).
  getTopPlayers(n = 10) {
    return Array.from(this.players.values())
      .filter(p => !p.dead && !p.spectating)
      .sort((a, b) => b.kb - a.kb)
      .slice(0, n);
  }

  // Sorted by headshot count -- used for HS panel (Section 10 opcode 1) and
  // RECORD panel (opcode 0 init).
  getTopByHeadshots(n = 10) {
    return Array.from(this.players.values())
      .filter(p => !p.dead && !p.spectating)
      .sort((a, b) => b.sessionHeadshots - a.sessionHeadshots)
      .slice(0, n);
  }

  clearEvents() {
    this.newFood = [];
    this.eatenFood = [];
    this.newAbilities = [];
    this.collectedAbilities = [];
    this.newPlayers = [];
    this.killEvents = [];
    this.wormUpdates = [];
    this.invisibleWorms = [];
  }
}

module.exports = {
  WorldState,
  Player,
  Food,
  Ability,
  calcSegmentCount,
  collisionRadius,
  // Alias: collisionRadius(kb) computes the exact same value as the client's
  // "jb" segment spacing (Ye.prototype.Ze in 0tEwHoKWpm.js: 0.025*(5+0.9*segCount)).
  // Exported under this name too so movement code can use the name that
  // matches what it actually represents there (segment spacing, not a hitbox).
  segmentSpacing: collisionRadius,
  randomWorldPos,
  spawnFood,
  packPosToId,
  updateAbilityEffects,
};
