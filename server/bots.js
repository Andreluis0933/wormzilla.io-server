'use strict';

// Server-side bots for testing. A bot is a normal Player with no socket: it
// runs through the exact same movement, eating and collision code as a real
// worm, so it looks and behaves like one. The only bot-specific code is the
// steering below.

const cfg = require('./config');
const { Player } = require('./worldState');
const { findNearestFood } = require('./collision');

let botSerial = 0;

function createBot() {
  botSerial++;
  const bot = new Player({
    userId: null,
    token: null,
    username: `Bot ${botSerial}`,
    role: 0,
    skin_id: 1 + (botSerial % 12),
    eyes_id: botSerial % 6,
    mouth_id: botSerial % 6,
    hat_id: 0,
    glasses_id: 0,
    zoom: 0,
    custom_color: 0,
    ws: null,
  });
  bot.isBot = true;
  bot.botTarget = null;
  bot.botRetargetAt = 0;
  bot.botWander = Math.random() * Math.PI * 2;
  return bot;
}

function countHumans(world) {
  let n = 0;
  for (const p of world.players.values()) if (!p.isBot) n++;
  return n;
}

// Keeps the arena at cfg.BOT_COUNT worms: every real player that joins takes
// the place of one bot, and bots that died are replaced.
function maintainBots(world) {
  const target = Math.max(0, cfg.BOT_COUNT - countHumans(world));
  const bots = [];
  for (const p of world.players.values()) if (p.isBot) bots.push(p);

  while (bots.length > target) {
    const bot = bots.pop();
    // Clients only drop a worm when they see a kill event for it, so a bot
    // that leaves has to die on screen instead of silently vanishing.
    world.killEvents.push({ victim: bot, killer: null, headshot: false });
    world.removePlayer(bot.id);
  }

  while (bots.length < target) {
    const bot = createBot();
    world.addBot(bot);
    bots.push(bot);
  }

  return bots.length;
}

// Sets each bot's steering input for this tick. updatePlayerMovement() then
// moves it exactly like a real player. Priorities: get off the wall, keep
// clear of other worms, and otherwise head for the nearest food.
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

    // Nothing to steer toward: drift in the current wander direction.
    if (fx * fx + fy * fy < 1e-6) {
      bot.botWander += (Math.random() - 0.5) * 0.5;
      fx = Math.cos(bot.botWander);
      fy = Math.sin(bot.botWander);
    } else {
      bot.botWander = Math.atan2(fy, fx);
    }

    bot.inputAngle = Math.atan2(fy, fx);
    bot.inputBoosting = false;
  }
}

module.exports = { maintainBots, updateBotInputs };
