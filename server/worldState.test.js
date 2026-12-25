'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnFood, WorldState } = require('./worldState');

test('arena food uses normal small values and reaches the outer arena', () => {
  const food = Array.from({ length: 256 }, () => spawnFood());
  const radii = food.map(piece => Math.hypot(piece.x, piece.y));

  assert.ok(food.every(piece => piece.kbValue >= 1 / 50 && piece.kbValue <= 5 / 50));
  assert.ok(Math.max(...radii) > 420);
  assert.ok(Math.max(...radii) < 500);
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

test('a dead worm drops its mass as edible body sweets', () => {
  const world = Object.create(WorldState.prototype);
  world.food = new Map();
  world.newFood = [];
  const player = {
    kb: 4,
    segments: Array.from({ length: 100 }, (_, index) => ({ x: index, y: -index })),
  };

  const drops = world.spawnBodyFood(player);

  assert.equal(drops.length, 50);
  assert.ok(drops.every(piece => piece.isBodyFood && piece.type === 33));
  assert.ok(Math.abs(drops.reduce((sum, piece) => sum + piece.kbValue, 0) - 2) < 1e-9);
});
