'use strict';

// Server-side arena bots. A bot is a normal Player with no socket: it
// runs through the exact same movement, eating and collision code as a real
// worm, so it looks and behaves like one. The only bot-specific code is the
// spawn size and the steering below.

const cfg = require('./config');
const { Player, findClearSpawn } = require('./worldState');
const { findNearestFood } = require('./collision');

const BOT_NAMES = [
  'Zilla', 'Nagini', 'Kobra', 'Vermelho', 'Coral', 'Sucuri', 'Jiboia',
  'Cascavel', 'Mamba', 'Píton', 'Anaconda', 'Boa', 'Cobra Rei', 'Víbora',
  'Serpente', 'Tubarão', 'Sushi', 'Wasabi', 'Noodle', 'Ramen', 'Udon',
  'Slinky', 'Twister', 'Zigzag', 'Loop', 'Turbo', 'Flash', 'Ninja',
];

let botSerial = 0;
// Timestamps at which a dead bot must be replaced. Respawning through this
// queue (instead of on the same tick the bot died) avoids a spawn-kill storm
// in an arena already crowded with very large worms.
const pendingRespawns = [];
let initialSpawnDone = false;

function randomBetween(min, max) {
  return min + Math.random() * (max - min);
}

function createBot(world) {
  botSerial++;
  const kb = Math.min(cfg.BOT_MAX_KB, randomBetween(cfg.BOT_MASS_MIN, cfg.BOT_MASS_MAX) / cfg.SCORE_PER_KB);

  const bot = new Player({
    userId: null,
    token: null,
    username: `${BOT_NAMES[(botSerial - 1) % BOT_NAMES.length]} ${botSerial}`,
    role: 0,
    skin_id: 1,
    eyes_id: 0,
    mouth_id: 0,
    hat_id: 0,
    glasses_id: 0,
    zoom: 0,
    custom_color: 0,
    ws: null,
    initialKb: kb,
  });
  bot.isBot = true;

  // The initial segments trail behind the head, so pointing the body away
  // from the centre keeps as much of a fresh (very long) body inside the
  // arena as possible. findClearSpawn picks both the position and that angle,
  // keeping the head out of other bodies and the body off other heads.
  const spawn = findClearSpawn(world, bot.kb);
  bot.placeAt(spawn.x, spawn.y, spawn.angle);

  bot.botTarget = null;
  bot.botRetargetAt = 0;
  bot.botWander = Math.random() * Math.PI * 2;
  bot.boostUntil = 0;
  bot.nextBoostAt = Date.now() + randomBetween(cfg.BOT_BOOST_COOLDOWN_MIN_MS, cfg.BOT_BOOST_COOLDOWN_MAX_MS);
  bot.attackTargetId = null;
  bot.attackUntil = 0;
  bot.nextAttackAt = Date.now() + randomBetween(4000, 10000);
  return bot;
}

function countBots(world) {
  let n = 0;
  for (const p of world.players.values()) if (p.isBot) n++;
  return n;
}

// Keeps exactly cfg.BOT_COUNT bots in the arena, regardless of how many humans
// are connected. A bot that died is replaced after cfg.BOT_RESPAWN_DELAY_MS.
function maintainBots(world) {
  const now = Date.now();

  // First call (server start): fill the arena right away instead of waiting
  // out a respawn delay.
  if (!initialSpawnDone) {
    initialSpawnDone = true;
    while (countBots(world) < cfg.BOT_COUNT) world.addBot(createBot(world));
    return countBots(world);
  }

  while (pendingRespawns.length > 0 && pendingRespawns[0] <= now) {
    pendingRespawns.shift();
    world.addBot(createBot(world));
  }

  const missing = cfg.BOT_COUNT - countBots(world) - pendingRespawns.length;
  for (let i = 0; i < missing; i++) pendingRespawns.push(now + cfg.BOT_RESPAWN_DELAY_MS);
  pendingRespawns.sort((a, b) => a - b);

  return countBots(world);
}

// Sets each bot's steering input for this tick. updatePlayerMovement() then
// moves it exactly like a real player. Priorities: get off the wall, keep
// clear of other worms, and otherwise head for the nearest food. Boost is
// used in short bursts, never while hugging the wall.
function updateBotInputs(world) {
  const now = Date.now();
  const avoidR = cfg.BOT_AVOID_RADIUS;
  const avoidR2 = avoidR * avoidR;
  const safeR = cfg.WORLD_HALF - cfg.BOT_WALL_MARGIN;

  for (const bot of world.players.values()) {
    if (!bot.isBot || bot.dead || bot.spectating) continue;

    if (bot.kb > cfg.BOT_MAX_KB) bot.kb = cfg.BOT_MAX_KB;

    let fx = 0;
    let fy = 0;

    // Wall avoidance: the closer to the border, the harder it steers inward.
    const r = Math.hypot(bot.headX, bot.headY);
    if (r > safeR && r > 1e-6) {
      const w = (r - safeR) / cfg.BOT_WALL_MARGIN;
      const inward = 3 + 6 * w;
      fx -= (bot.headX / r) * inward;
      fy -= (bot.headY / r) * inward;
    }

    // Worm avoidance: push away from heads and sampled body segments.
    for (const other of world.players.values()) {
      if (other === bot || other.dead || other.spectating) continue;

      let dx = bot.headX - other.headX;
      let dy = bot.headY - other.headY;
      let d2 = dx * dx + dy * dy;
      if (d2 < avoidR2 && d2 > 1e-9) {
        const d = Math.sqrt(d2);
        const w = ((avoidR - d) / avoidR) * 2.5;
        fx += (dx / d) * w;
        fy += (dy / d) * w;
      }

      const segs = other.segments;
      const step = segs.length > 24 ? 3 : segs.length > 12 ? 2 : 1;
      for (let i = 0; i < segs.length; i += step) {
        dx = bot.headX - segs[i].x;
        dy = bot.headY - segs[i].y;
        d2 = dx * dx + dy * dy;
        if (d2 < avoidR2 && d2 > 1e-9) {
          const d = Math.sqrt(d2);
          const w = ((avoidR - d) / avoidR) * 1.5;
          fx += (dx / d) * w;
          fy += (dy / d) * w;
        }
      }
    }

    // Food target: refresh when eaten, out of range or on a timer.
    if (!bot.botTarget || now >= bot.botRetargetAt || !world.food.has(bot.botTarget.id)) {
      bot.botTarget = findNearestFood(bot.headX, bot.headY, cfg.BOT_FOOD_SEARCH);
      bot.botRetargetAt = now + cfg.BOT_RETARGET_MS + Math.random() * 400;
    }
    if (bot.botTarget) {
      const dx = bot.botTarget.x - bot.headX;
      const dy = bot.botTarget.y - bot.headY;
      const d = Math.hypot(dx, dy) || 1;
      fx += dx / d;
      fy += dy / d;
    }

    if (now >= bot.nextAttackAt) {
      const candidates = [];
      for (const other of world.players.values()) {
        if (other === bot || other.dead || other.spectating) continue;
        const distance = Math.hypot(other.headX - bot.headX, other.headY - bot.headY);
        if (distance > 70 && distance < cfg.BOT_ATTACK_RANGE) candidates.push(other);
      }
      const target = candidates.length
        ? candidates[Math.floor(Math.random() * candidates.length)]
        : null;
      bot.attackTargetId = target ? target.id : null;
      bot.attackUntil = target ? now + randomBetween(700, 1600) : 0;
      bot.nextAttackAt = now + randomBetween(5000, 12000);
    }

    const attackTarget = bot.attackTargetId && now < bot.attackUntil
      ? world.players.get(bot.attackTargetId)
      : null;
    if (attackTarget && !attackTarget.dead) {
      const intercept = 24 + Math.min(42, Math.hypot(
        attackTarget.headX - bot.headX,
        attackTarget.headY - bot.headY
      ) * 0.25);
      const tx = attackTarget.headX + Math.cos(attackTarget.angle) * intercept;
      const ty = attackTarget.headY + Math.sin(attackTarget.angle) * intercept;
      const dx = tx - bot.headX;
      const dy = ty - bot.headY;
      const d = Math.hypot(dx, dy) || 1;
      fx += (dx / d) * 1.8;
      fy += (dy / d) * 1.8;
      if (d < cfg.BOT_ATTACK_RANGE * 0.8 && now >= bot.nextBoostAt && bot.kb > cfg.BOOST_MIN_LENGTH) {
        bot.boostUntil = now + randomBetween(350, 700);
        bot.nextBoostAt = bot.boostUntil + randomBetween(
          cfg.BOT_BOOST_COOLDOWN_MIN_MS,
          cfg.BOT_BOOST_COOLDOWN_MAX_MS
        );
      }
    } else {
      bot.attackTargetId = null;
    }

    // Nothing to steer toward: drift in the current wander direction.
    if (fx * fx + fy * fy < 1e-6) {
      bot.botWander += (Math.random() - 0.5) * 0.5;
      fx = Math.cos(bot.botWander);
      fy = Math.sin(bot.botWander);
    } else {
      bot.botWander = Math.atan2(fy, fx);
    }

    // Boost bursts: short and occasional, and not while already at the wall
    // margin (the inward push above is what saves it there).
    if (now >= bot.nextBoostAt && r < safeR) {
      bot.boostUntil = now + randomBetween(cfg.BOT_BOOST_MIN_MS, cfg.BOT_BOOST_MAX_MS);
      bot.nextBoostAt = bot.boostUntil +
        randomBetween(cfg.BOT_BOOST_COOLDOWN_MIN_MS, cfg.BOT_BOOST_COOLDOWN_MAX_MS);
    }
    bot.inputBoosting = now < bot.boostUntil && bot.kb > cfg.BOOST_MIN_LENGTH;

    // Aim at the steering force, but cap how far the heading can swing in one
    // tick: the avoidance forces flip direction as the bot passes near a
    // body, and snapping to the raw result every tick made the head zigzag.
    const want = Math.atan2(fy, fx);
    let turn = want - bot.angle;
    while (turn > Math.PI) turn -= 2 * Math.PI;
    while (turn < -Math.PI) turn += 2 * Math.PI;
    if (turn > cfg.BOT_MAX_TURN_PER_TICK) turn = cfg.BOT_MAX_TURN_PER_TICK;
    else if (turn < -cfg.BOT_MAX_TURN_PER_TICK) turn = -cfg.BOT_MAX_TURN_PER_TICK;
    bot.inputAngle = bot.angle + turn;
  }
}

module.exports = { maintainBots, updateBotInputs };
