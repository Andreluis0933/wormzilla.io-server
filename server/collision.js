'use strict';

const cfg = require('./config');
const { collisionRadius } = require('./worldState');

// ─── Distance helpers ──────────────────────────────────────────────────────

function dist2(ax, ay, bx, by) {
  const dx = ax - bx, dy = ay - by;
  return dx * dx + dy * dy;
}

// ─── Wall collision ────────────────────────────────────────────────────────

function checkWall(player) {
  const d2 = player.headX * player.headX + player.headY * player.headY;
  return d2 > cfg.WORLD_HALF * cfg.WORLD_HALF;
}

// ─── Food collision ────────────────────────────────────────────────────────

// NOTE: eat radius is derived from the worm's own head radius (getRadius(),
// the same "jb" segment-spacing formula the client uses to size the worm --
// see collisionRadius() in worldState.js), not a flat constant. The client
// has NO independent eat-distance logic of its own to copy: eating is fully
// server-authoritative (T.Tn.h.prototype.dl in 0tEwHoKWpm.js just plays a
// "food flies to this head position" animation for whatever food id the
// server's update packet says was eaten -- it never decides this itself).
// So a flat number here (the old value was a fixed 25 units) has no
// client-side ground truth to match and was wildly out of scale: a starting
// worm's actual body radius is ~0.33 units, so 25 units let it eat food from
// ~76x its own body size away, while a max-size worm (radius ~4.6) could
// only reach ~5x its size -- backwards, and disconnected from how big the
// worm visually is. Scaling to the worm's real head radius is the only
// definition of "near the mouth" that's actually grounded in client-shared
// geometry instead of a guess. The 2x multiplier (vs. exactly 1x) is a
// deliberate gameplay-feel choice to give noticeably more pickup tolerance
// than the literal edge of the head sprite -- still scales with the worm's
// real size, just more forgiving than touching it exactly.
const FOOD_EAT_RADIUS_MULT = 2.5;

// Food value is whatever the piece is worth (decided at spawn: 1-5 points for
// a candy, a slice of the victim's mass for a dead worm's chunk -- see
// Food.kbValue), multiplied by the strongest active grow potion.
function foodGain(player, food) {
  const grow = player.abilityEffects ? player.abilityEffects.growMult : 1;
  return food.kbValue * grow;
}

// NOTE: pushes the full food object, not just food.id. The wire protocol
// (buildUpdatePacket Section 2 in gameServer.js) needs food.x/food.y to
// rebuild the same packed-position id the client was given when this food
// spawned -- the client's dictionary key for this food is that packed id,
// not the server's internal counter id.
//
// eaterPlayerId is also required by that same wire protocol: the client's
// eaten-food handler (dl() in 0tEwHoKWpm.js) reads food id THEN a separate
// player id, and uses that player id to look up the eating worm's current
// head position so it can fly the food sprite there for the "eaten"
// animation (x.Yi(headX, headY, false)) -- without it the client has no
// target position and the food just vanishes with no animation instead of
// flying into the mouth.
function consumeFood(player, world, food) {
  // The per-tick food grid keeps its own references, so a piece already eaten
  // by another worm this tick can still be visited -- bail out instead of
  // crediting its value twice.
  if (!world.food.has(food.id)) return false;
  world.food.delete(food.id);
  food.eaterPlayerId = player.id;
  world.eatenFood.push(food);
  player.kb += foodGain(player, food);
  return true;
}

// ─── Food spatial grid ─────────────────────────────────────────────────────
//
// A flat scan of the food Map is O(pieces) per worm per tick. With a full
// arena (~5000 pieces) that is fine for a handful of worms but multiplies by
// the worm count -- exactly what the bots would make expensive. Bucketing the
// food into a coarse grid once per tick (buildFoodGrid) turns each worm's eat
// check into a handful of nearby cells instead of the whole map.
const FOOD_CELL = 64;
const FOOD_GRID_OFFSET = 4096;

let foodGrid = null;

function foodCellKey(cx, cy) {
  return (cx + FOOD_GRID_OFFSET) * 8192 + (cy + FOOD_GRID_OFFSET);
}

function buildFoodGrid(world) {
  const grid = new Map();
  for (const f of world.food.values()) {
    const cx = Math.floor((f.x + cfg.WORLD_HALF) / FOOD_CELL);
    const cy = Math.floor((f.y + cfg.WORLD_HALF) / FOOD_CELL);
    const key = foodCellKey(cx, cy);
    const cell = grid.get(key);
    if (cell) cell.push(f);
    else grid.set(key, [f]);
  }
  foodGrid = grid;
  return grid;
}

function forEachFoodNear(x, y, radius, fn) {
  if (!foodGrid) return;
  const minCx = Math.floor((x - radius + cfg.WORLD_HALF) / FOOD_CELL);
  const maxCx = Math.floor((x + radius + cfg.WORLD_HALF) / FOOD_CELL);
  const minCy = Math.floor((y - radius + cfg.WORLD_HALF) / FOOD_CELL);
  const maxCy = Math.floor((y + radius + cfg.WORLD_HALF) / FOOD_CELL);
  for (let cx = minCx; cx <= maxCx; cx++) {
    for (let cy = minCy; cy <= maxCy; cy++) {
      const cell = foodGrid.get(foodCellKey(cx, cy));
      if (!cell) continue;
      for (let i = 0; i < cell.length; i++) fn(cell[i]);
    }
  }
}

// Nearest food piece within maxR of (x, y), or null. Used by the bots to pick
// a target; relies on the grid built for the current tick.
function findNearestFood(x, y, maxR) {
  if (!foodGrid) return null;
  let best = null;
  let bestD2 = maxR * maxR;
  forEachFoodNear(x, y, maxR, (food) => {
    const d2 = dist2(x, y, food.x, food.y);
    if (d2 < bestD2) {
      bestD2 = d2;
      best = food;
    }
  });
  return best;
}

function checkFoodCollision(player, world) {
  const eatRadius = player.getRadius() * FOOD_EAT_RADIUS_MULT;
  const eatR2 = eatRadius * eatRadius;
  const eaten = [];
  const consider = (food) => {
    if (world.food.has(food.id) && dist2(player.headX, player.headY, food.x, food.y) < eatR2) {
      eaten.push(food);
    }
  };
  if (foodGrid) {
    forEachFoodNear(player.headX, player.headY, eatRadius, consider);
  } else {
    for (const food of world.food.values()) consider(food);
  }
  for (const food of eaten) {
    consumeFood(player, world, food);
  }
  return eaten.length;
}

// ─── Magnet potion ─────────────────────────────────────────────────────────

// The client derives every food's position from its spawn id and has no
// packet to move one (see packPosToId in worldState.js), so food cannot be
// dragged toward the worm. Instead the magnet widens what counts as "in the
// mouth": food inside the magnet reach is eaten, which the client already
// animates as the sweet flying into the head. Capped per tick so a worm
// sitting in a food cluster does not clear it instantly.
function checkMagnetCollision(player, world) {
  if (!player.abilityEffects || !player.abilityEffects.magnet) return 0;
  const radius = Math.max(cfg.MAGNET_MIN_RADIUS, player.getRadius() * cfg.MAGNET_RADIUS_MULT);
  const r2 = radius * radius;
  let eaten = 0;
  const consider = (food) => {
    if (eaten >= cfg.MAGNET_EATS_PER_TICK) return;
    if (world.food.has(food.id) &&
        dist2(player.headX, player.headY, food.x, food.y) < r2 &&
        consumeFood(player, world, food)) {
      eaten++;
    }
  };
  if (foodGrid) {
    forEachFoodNear(player.headX, player.headY, radius, consider);
  } else {
    for (const food of world.food.values()) {
      if (eaten >= cfg.MAGNET_EATS_PER_TICK) break;
      consider(food);
    }
  }
  return eaten;
}

// ─── Ability collision ─────────────────────────────────────────────────────

// Same eat-radius reasoning as checkFoodCollision above: scaled to the
// worm's actual head radius instead of a flat constant (old value was a
// fixed 30 units, equally out of scale with the worm's real ~0.33-4.6 unit
// body radius).
//
// Also: ability orbs are pushed into world.eatenFood (NOT a separate
// "collected abilities" list) on purpose. Traced the client's spawn/eat
// handlers (Sk/$k/dl in T.Tn.h.prototype, 0tEwHoKWpm.js) and confirmed food
// and ability orbs are the exact same entity type on the client (T.Pi),
// spawned into the same id-keyed dictionary (this.h.Wb) by the same Sk()
// reader, and removed/animated by the same dl() reader -- there is no
// separate opcode, section, or dictionary for "ability collected" anywhere
// in the client's packet parser (Yj()). The previous code sent a
// hand-invented extra section for this that the client never reads, which
// silently shifted every later section (kills, worm positions, leaderboard)
// onto the wrong bytes for any tick where an ability orb was eaten.
function checkAbilityCollision(player, world) {
  const eatRadius = player.getRadius() * FOOD_EAT_RADIUS_MULT;
  const abilityEatR2 = eatRadius * eatRadius;
  for (const [id, ability] of world.abilities) {
    if (dist2(player.headX, player.headY, ability.x, ability.y) < abilityEatR2) {
      world.abilities.delete(id);
      // Same eaterPlayerId requirement as food -- see checkFoodCollision's
      // comment: the client's dl() handler needs it to fly the orb sprite
      // to this player's current head position for the eat animation.
      ability.eaterPlayerId = player.id;
      world.eatenFood.push(ability);
      // Grant ability to player (slot = ability.type), with that potion's own
      // duration. Defs without durationMs (the "?" potion) grant nothing --
      // the orb is consumed and animated, and that is all it does.
      const def = cfg.ABILITY_DEFS[ability.type];
      if (def && def.durationMs) {
        player.abilities[ability.type] = {
          type: ability.type,
          // Consumed share, not remaining -- 0 right after pickup (see
          // updateAbilityEffects in worldState.js for why).
          charge: 0,
          duration: def.durationMs,
          expires: Date.now() + def.durationMs,
        };
      }
      return ability;
    }
  }
  return null;
}

// ─── Worm-to-worm collision ────────────────────────────────────────────────

// Slither.io rule: a head that touches another worm's body dies. Contact is
// tested against the sum of both radii (head + body segment) with a little
// slack, so the sprites only have to touch, not overlap halfway.
const BODY_CONTACT_SLACK = 0.8;

/**
 * Returns array of kill events: { victim: Player, killer: Player|null, headshot: boolean }
 *
 * A worm never dies on its own body -- only on another worm's. The other
 * worm's head segment (index 0) is excluded from the body test; head-on
 * meetings are handled separately as a mutual headshot.
 */
function checkWormCollisions(world) {
  const players = Array.from(world.players.values()).filter(p => !p.dead && !p.spectating);
  const kills = [];

  for (let i = 0; i < players.length; i++) {
    const A = players[i];
    if (A.dead) continue;

    // Wall check. wallHit is set by updatePlayerMovement when the step would
    // cross the boundary, so the head is already stopped exactly on the wall.
    if (A.wallHit || checkWall(A)) {
      kills.push({ victim: A, killer: null, headshot: false });
      A.dead = true;
      continue;
    }

    const headRadius = A.getRadius();

    for (let j = 0; j < players.length; j++) {
      if (i === j) continue; // never collide with itself
      const B = players[j];
      if (B.dead) continue;

      const bodyR = B.getRadius();

      // A's head vs B's head (head-on collision)
      const headR = (headRadius + bodyR) * 0.5;

      if (dist2(A.headX, A.headY, B.headX, B.headY) < headR * headR) {
        // Both die (head-to-head), but we process only once
        kills.push({ victim: A, killer: B, headshot: true });
        kills.push({ victim: B, killer: A, headshot: true });
        A.dead = true;
        B.dead = true;
        break;
      }

      // A's head vs B's body, skipping B's head segment (index 0).
      const hitR = (headRadius + bodyR) * BODY_CONTACT_SLACK;
      const hitR2 = hitR * hitR;

      for (let s = 1; s < B.segments.length; s++) {
        const seg = B.segments[s];
        if (dist2(A.headX, A.headY, seg.x, seg.y) < hitR2) {
          kills.push({ victim: A, killer: B, headshot: false });
          A.dead = true;
          break;
        }
      }
      if (A.dead) break;
    }
  }

  return kills;
}

module.exports = { checkWall, checkFoodCollision, checkMagnetCollision, checkAbilityCollision, checkWormCollisions, buildFoodGrid, findNearestFood };
