'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnFood, WorldState } = require('./worldState');

test('candies stay inside the arena, mostly tiny, and use the candy range', () => {
  const cfg = require('./config');
  const food = Array.from({ length: 256 }, () => spawnFood());

  assert.ok(food.every(piece => piece.type >= 0 && piece.type < cfg.FOOD_TYPES));
  assert.ok(food.every(piece => piece.sizeTier >= 0.7 && piece.sizeTier <= 1.6));

  // most of the field is small candy, only the rare piece is chunky
  const small = food.filter(piece => piece.sizeTier < 1.0).length;
  assert.ok(small > food.length * 0.5, 'expected mostly small candies');

  const reach = cfg.WORLD_HALF * 1.02;
  assert.ok(food.every(piece => Math.hypot(piece.x, piece.y) <= reach));
  assert.ok(Math.max(...food.map(piece => Math.hypot(piece.x, piece.y))) > reach * 0.8);
});

test('Top 10 ranks living bots and players by mass', () => {
  const world = Object.create(WorldState.prototype);
  world.players = new Map([
    [1, { id: 1, kb: 12, dead: false, spectating: false, isBot: false }],
    [2, { id: 2, kb: 40, dead: false, spectating: false, isBot: true }],
    [3, { id: 3, kb: 80, dead: true, spectating: false, isBot: true }],
    [4, { id: 4, kb: 24, dead: false, spectating: false, isBot: true }],
  ]);

  assert.deepEqual(world.getTopPlayers(2).map(player => player.id), [2, 4]);
});

test('a dead worm leaves loot candy along its body, in its own colour', () => {
  const cfg = require('./config');
  const catalog = require('./catalog');
  const world = Object.create(WorldState.prototype);
  world.food = new Map();
  world.newFood = [];

  const player = {
    kb: 4,
    skin_id: 7,
    segments: Array.from({ length: 100 }, (_, index) => ({ x: index * 0.2, y: -index * 0.2 })),
    getRadius: () => 0.3,
  };

  const drops = world.spawnBodyFood(player);
  const lootType = cfg.LOOT_TEXTURE_BASE + catalog.lootIndexForSkin(player.skin_id);

  assert.ok(drops.length >= cfg.LOOT_MIN_PIECES);
  assert.ok(drops.length <= cfg.LOOT_MAX_PIECES);
  assert.ok(drops.every(piece => piece.isBodyFood && piece.type === lootType));
  assert.ok(drops.every(piece => piece.type < cfg.FOOD_TEXTURE_TYPES), 'loot texture must exist');
  assert.ok(drops.every(piece => piece.sizeTier > 1.5), 'loot candy is bigger than normal candy');
  assert.ok(drops.every(piece => piece.value > cfg.FOOD_VALUE), 'loot is worth more than candy');
  assert.ok(drops.every(piece => world.food.has(piece.id)), 'loot must stay on the floor');
  // spread over the body, not stacked on the head
  assert.ok(new Set(drops.map(piece => `${piece.x.toFixed(2)}:${piece.y.toFixed(2)}`)).size > 3);
});

test('a longer worm leaves more loot', () => {
  const make = (count) => ({
    kb: count / 10,
    skin_id: 1,
    segments: Array.from({ length: count }, (_, index) => ({ x: index * 0.2, y: 0 })),
    getRadius: () => 0.3,
  });

  const world = Object.create(WorldState.prototype);
  world.food = new Map();
  world.newFood = [];
  const small = world.spawnBodyFood(make(20)).length;

  world.food = new Map();
  world.newFood = [];
  const big = world.spawnBodyFood(make(120)).length;

  assert.ok(big > small, `expected more loot from a longer worm (${small} -> ${big})`);
});

test('every candy and loot texture the server can send exists in the registry', () => {
  const cfg = require('./config');
  const catalog = require('./catalog');
  const reg = catalog.registry();
  assert.ok(reg && reg.portionDict, 'registry must decode');

  // A texture id the client does not know throws when the spawn is drawn, so
  // the wire byte (type % FOOD_TEXTURE_TYPES) must stay inside what the
  // registry actually ships: candies 0-33, then the 24 loot colours.
  const frames = reg['3'];
  for (let id = 0; id < cfg.FOOD_TEXTURE_TYPES; id++) {
    const entry = reg.portionDict[String(id)];
    assert.ok(entry && entry.base, `missing candy/loot texture ${id}`);
    assert.ok(frames[entry.base], `texture ${id} points at unknown frame ${entry.base}`);
  }
  assert.equal(cfg.LOOT_TEXTURE_BASE + cfg.LOOT_TYPES, cfg.FOOD_TEXTURE_TYPES);

  const lootIds = new Set();
  for (let skin = 1; skin <= 120; skin++) {
    lootIds.add(catalog.lootIndexForSkin(skin));
  }
  assert.ok(lootIds.size > 4, 'loot should not collapse into a couple of colours');
  for (const idx of lootIds) {
    assert.ok(idx >= 0 && idx < cfg.LOOT_TYPES, `loot index ${idx} out of range`);
  }
});
