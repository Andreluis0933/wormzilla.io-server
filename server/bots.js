'use strict';

const cfg = require('./config');
const { Player, randomWorldPos } = require('./worldState');

// Every cosmetic id below exists in media/registry.wormzilla (skinArrayDict /
// eyesDict / mouthsDict / hatsDict / glassesDict). The client's skin lookup
// returns null for an unknown id, so these are not arbitrary numbers.
const BOT_LOOKS = [
  { skin_id: 130, eyes_id: 0,  mouth_id: 0,   hat_id: 0,  glasses_id: 0 },
  { skin_id: 131, eyes_id: 39, mouth_id: 90,  hat_id: 0,  glasses_id: 0 },
  { skin_id: 108, eyes_id: 40, mouth_id: 91,  hat_id: 10, glasses_id: 0 },
  { skin_id: 107, eyes_id: 41, mouth_id: 92,  hat_id: 0,  glasses_id: 46 },
  { skin_id: 106, eyes_id: 42, mouth_id: 93,  hat_id: 11, glasses_id: 0 },
  { skin_id: 105, eyes_id: 43, mouth_id: 94,  hat_id: 0,  glasses_id: 0 },
  { skin_id: 100, eyes_id: 44, mouth_id: 95,  hat_id: 13, glasses_id: 47 },
  { skin_id: 98,  eyes_id: 45, mouth_id: 102, hat_id: 0,  glasses_id: 0 },
  { skin_id: 97,  eyes_id: 0,  mouth_id: 120, hat_id: 14, glasses_id: 48 },
  { skin_id: 94,  eyes_id: 50, mouth_id: 184, hat_id: 0,  glasses_id: 0 },
  { skin_id: 93,  eyes_id: 52, mouth_id: 185, hat_id: 15, glasses_id: 49 },
  { skin_id: 91,  eyes_id: 54, mouth_id: 186, hat_id: 0,  glasses_id: 0 },
  { skin_id: 89,  eyes_id: 55, mouth_id: 188, hat_id: 17, glasses_id: 119 },
  { skin_id: 84,  eyes_id: 56, mouth_id: 189, hat_id: 0,  glasses_id: 0 },
  { skin_id: 82,  eyes_id: 57, mouth_id: 190, hat_id: 18, glasses_id: 0 },
  { skin_id: 79,  eyes_id: 58, mouth_id: 191, hat_id: 0,  glasses_id: 0 },
  { skin_id: 78,  eyes_id: 59, mouth_id: 263, hat_id: 19, glasses_id: 0 },
  { skin_id: 74,  eyes_id: 60, mouth_id: 269, hat_id: 0,  glasses_id: 137 },
  { skin_id: 72,  eyes_id: 61, mouth_id: 327, hat_id: 21, glasses_id: 0 },
  { skin_id: 70,  eyes_id: 62, mouth_id: 331, hat_id: 0,  glasses_id: 0 },
];

const BOT_NAMES = [
  'Vermelhinho', 'Ze Minhoca', 'Noodle', 'Bolacha', 'Sushi', 'X-Tudo',
  'Pixel', 'Tubarao', 'Cebolinha', 'Lombriga', 'Wormy', 'Spaghetti',
  'Cobra', 'Treno', 'Pudim', 'Coxinha', 'Bolinho', 'Miojo', 'Chiclete',
  'Brigadeiro', 'Salsicha', 'Udon', 'Ramen', 'Kiwi', 'Manga', 'Abacaxi',
  'Pipoca', 'Scooby', 'Dino', 'Nesquik', 'Zumbi', 'Fantasma', 'Ninja',
  'Samurai', 'Viking', 'Robo', 'Alien', 'Trovao', 'Foguete', 'Cometa',
];

// Tuning only for bot behaviour; gameplay numbers (speed, turn, boost) come
// from config.js and are shared with real players.
const RETARGET_MS = 400;
const FOOD_SEARCH_RADIUS = 320;
const AVOID_BASE_RADIUS = 45;
const WALL_MARGIN = 90;
const BOOST_CHANCE = 0.02;
const BOOST_MIN_MS = 250;
const BOOST_MAX_MS = 900;
const RESPAWN_MIN_MS = 2000;
const RESPAWN_MAX_MS = 5000;
const SPAWN_CLEARANCE = 80;

function rand(min, max) { return min + Math.random() * (max - min); }

class BotManager {
  constructor(world) {
    this.world = world;
    this.records = [];
    this.lookCursor = 0;
    this._steer = { x: 0, y: 0 };
  }

  start() {
    for (let i = 0; i < cfg.BOT_COUNT; i++) {
      const record = {
        player: null,
        respawnAt: 0,
        boostUntil: 0,
        targetFoodId: null,
        retargetAt: 0,
        wanderAngle: 0,
        wanderUntil: 0,
      };
      this.records.push(record);
      this._spawn(record);
    }
  }

  // Runs once per tick, before updatePlayerMovement(), so the angle/boost the
  // AI picks here are what the shared movement code consumes this tick.
  update() {
    const now = Date.now();
    for (const record of this.records) {
      const bot = record.player;
      if (!bot || !this.world.players.has(bot.id)) {
        if (bot) {
          record.player = null;
          record.targetFoodId = null;
          record.respawnAt = now + rand(RESPAWN_MIN_MS, RESPAWN_MAX_MS);
        }
        if (now >= record.respawnAt) this._spawn(record);
        continue;
      }
      this._think(record, bot, now);
    }
  }

  _spawn(record) {
    const look = BOT_LOOKS[this.lookCursor++ % BOT_LOOKS.length];
    const bot = new Player({
      userId: null,
      token: null,
      username: this._pickName(),
      role: 0,
      skin_id: look.skin_id,
      eyes_id: look.eyes_id,
      mouth_id: look.mouth_id,
      hat_id: look.hat_id,
      glasses_id: look.glasses_id,
      zoom: 0,
      custom_color: 0,
      ws: null,
      isBot: true,
      spawnPos: this._safeSpawnPos(),
    });

    record.player = bot;
    record.boostUntil = 0;
    record.targetFoodId = null;
    record.retargetAt = 0;
    record.wanderUntil = 0;
    this.world.addBot(bot);
  }

  _pickName() {
    const used = new Set();
    for (const p of this.world.players.values()) used.add(p.username);
    const free = BOT_NAMES.filter(n => !used.has(n));
    if (free.length > 0) return free[Math.floor(Math.random() * free.length)];
    return BOT_NAMES[Math.floor(Math.random() * BOT_NAMES.length)] + Math.floor(rand(10, 99));
  }

  _safeSpawnPos() {
    for (let tries = 0; tries < 20; tries++) {
      const pos = randomWorldPos();
      let clear = true;
      for (const other of this.world.players.values()) {
        if (other.dead || other.spectating) continue;
        const dx = pos.x - other.headX;
        const dy = pos.y - other.headY;
        if (dx * dx + dy * dy < SPAWN_CLEARANCE * SPAWN_CLEARANCE) {
          clear = false;
          break;
        }
      }
      if (clear) return pos;
    }
    return randomWorldPos();
  }

  _think(record, bot, now) {
    const steer = this._steer;
    steer.x = 0;
    steer.y = 0;

    if (record.targetFoodId == null || now >= record.retargetAt ||
        !this.world.food.has(record.targetFoodId)) {
      record.targetFoodId = this._nearestFood(bot);
      record.retargetAt = now + RETARGET_MS;
    }

    const food = record.targetFoodId == null ? null : this.world.food.get(record.targetFoodId);
    if (food) {
      const dx = food.x - bot.headX;
      const dy = food.y - bot.headY;
      const d = Math.hypot(dx, dy) || 1;
      steer.x += dx / d;
      steer.y += dy / d;
    } else if (now >= record.wanderUntil) {
      record.wanderAngle = Math.random() * Math.PI * 2;
      record.wanderUntil = now + rand(2000, 5000);
    } else {
      steer.x += Math.cos(record.wanderAngle) * 0.7;
      steer.y += Math.sin(record.wanderAngle) * 0.7;
    }

    this._avoidWorms(bot, steer);

    // Touching the world edge is instant death, so always bias inward.
    const distFromCenter = Math.hypot(bot.headX, bot.headY) || 1;
    const wallLimit = cfg.WORLD_HALF - WALL_MARGIN;
    if (distFromCenter > wallLimit) {
      const w = Math.min(1, (distFromCenter - wallLimit) / WALL_MARGIN);
      steer.x -= (bot.headX / distFromCenter) * (2 + 8 * w);
      steer.y -= (bot.headY / distFromCenter) * (2 + 8 * w);
    }

    if (steer.x !== 0 || steer.y !== 0) bot.inputAngle = Math.atan2(steer.y, steer.x);

    if (now < record.boostUntil) {
      bot.inputBoosting = true;
    } else {
      bot.inputBoosting = false;
      if (bot.kb > cfg.BOOST_MIN_LENGTH * 2 && Math.random() < BOOST_CHANCE) {
        record.boostUntil = now + rand(BOOST_MIN_MS, BOOST_MAX_MS);
        bot.inputBoosting = true;
      }
    }
  }

  _nearestFood(bot) {
    let bestId = null;
    let bestD2 = FOOD_SEARCH_RADIUS * FOOD_SEARCH_RADIUS;
    for (const food of this.world.food.values()) {
      const dx = food.x - bot.headX;
      const dy = food.y - bot.headY;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestId = food.id;
      }
    }
    return bestId;
  }

  _avoidWorms(bot, steer) {
    const radius = AVOID_BASE_RADIUS + bot.getRadius() * 5;
    const radius2 = radius * radius;
    for (const other of this.world.players.values()) {
      if (other === bot || other.dead || other.spectating) continue;
      this._pushAway(bot, other.headX, other.headY, radius, radius2, 3, steer);
      const segs = other.segments;
      for (let i = 3; i < segs.length; i += 3) {
        this._pushAway(bot, segs[i].x, segs[i].y, radius, radius2, 2, steer);
      }
    }
  }

  _pushAway(bot, x, y, radius, radius2, weight, steer) {
    const dx = bot.headX - x;
    const dy = bot.headY - y;
    const d2 = dx * dx + dy * dy;
    if (d2 >= radius2 || d2 < 1e-6) return;
    const d = Math.sqrt(d2);
    const w = (1 - d / radius) * weight;
    steer.x += (dx / d) * w;
    steer.y += (dy / d) * w;
  }
}

module.exports = { BotManager };
