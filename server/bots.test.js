'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { updateBotInputs } = require('./bots');

test('bots occasionally boost toward an intercept instead of only evading', () => {
  const bot = {
    id: 1,
    isBot: true,
    dead: false,
    spectating: false,
    kb: 0.24,
    headX: 0,
    headY: 0,
    angle: Math.PI / 2,
    inputAngle: Math.PI / 2,
    segments: [{ x: 0, y: 0 }],
    botTarget: null,
    botRetargetAt: Date.now() + 10000,
    botWander: Math.PI / 2,
    boostUntil: 0,
    nextBoostAt: 0,
    nextAttackAt: 0,
  };
  const target = {
    id: 2,
    isBot: false,
    dead: false,
    spectating: false,
    headX: 80,
    headY: 0,
    angle: 0,
    segments: [{ x: 80, y: 0 }],
  };
  const world = { players: new Map([[bot.id, bot], [target.id, target]]) };

  updateBotInputs(world);

  assert.equal(bot.attackTargetId, target.id);
  assert.equal(bot.inputBoosting, true);
  assert.ok(bot.inputAngle < bot.angle);
});
