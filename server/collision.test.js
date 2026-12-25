'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkWormCollisions } = require('./collision');
const { visualRadius } = require('./worldState');

const CONTACT_DISTANCE = 2 * visualRadius(0.24);

function worm(id, head, body, radius = visualRadius(0.24)) {
  return {
    id,
    dead: false,
    spectating: false,
    headX: head.x,
    headY: head.y,
    segments: [head, ...body],
    getVisualRadius: () => radius,
  };
}

function killsHeadAtBodyPoint(point, segments = [point]) {
  const head = worm(1, { x: 0, y: 0 }, [{ x: -20, y: 0 }]);
  const other = worm(2, { x: 100, y: 100 }, segments);
  return checkWormCollisions({ players: new Map([[1, head], [2, other]]) });
}

for (const [contact, point, body] of [
  ['front', { x: CONTACT_DISTANCE, y: 0 }, [{ x: CONTACT_DISTANCE, y: 0 }]],
  ['side', { x: 0, y: CONTACT_DISTANCE }, [{ x: 0, y: CONTACT_DISTANCE }]],
  [
    'tail',
    { x: -CONTACT_DISTANCE, y: 0 },
    [{ x: 20, y: 0 }, { x: -CONTACT_DISTANCE, y: 0 }],
  ],
]) {
  test(`head dies on exact ${contact} contact with a body segment`, () => {
    const kills = killsHeadAtBodyPoint(point, body);
    assert.deepEqual(kills.map(({ victim }) => victim.id), [1]);
  });
}

test('head survives when the visible collision circles are still separated', () => {
  const kills = killsHeadAtBodyPoint({ x: CONTACT_DISTANCE + 0.001, y: 0 });
  assert.deepEqual(kills, []);
});

test('heads die at exact visual-radius contact', () => {
  const first = worm(1, { x: 0, y: 0 }, []);
  const second = worm(2, { x: CONTACT_DISTANCE, y: 0 }, []);
  const kills = checkWormCollisions({ players: new Map([[1, first], [2, second]]) });
  assert.deepEqual(kills.map(({ victim, headshot }) => [victim.id, headshot]), [
    [1, true],
    [2, true],
  ]);
});
