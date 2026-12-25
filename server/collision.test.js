'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkWormCollisions, clampToArena, wallLimit } = require('./collision');
const { collisionRadius } = require('./worldState');
const cfg = require('./config');

// The server has a single radius per worm (collisionRadius, the same "jb"
// segment spacing the client uses to size the sprite) and uses it as the
// contact circle for both head and body tests.
const RADIUS = collisionRadius(0.24);

function worm(id, head, body, radius = RADIUS) {
  return {
    id,
    dead: false,
    spectating: false,
    headX: head.x,
    headY: head.y,
    segments: [head, ...body],
    getRadius: () => radius,
  };
}

function killsHeadAtBodyPoint(point, segments = [point]) {
  const head = worm(1, { x: 0, y: 0 }, [{ x: -20, y: 0 }]);
  const other = worm(2, { x: 100, y: 100 }, segments);
  return checkWormCollisions({ players: new Map([[1, head], [2, other]]) });
}

// `checkWormCollisions` ignores the first 5 segments of the other worm (they
// sit inside its own head), so a body hit has to be tested on a segment past
// that window.
const BODY_SKIP = 5;

function fills(x, y) {
  return Array.from({ length: BODY_SKIP }, (_, i) => ({ x: x + i, y }));
}

for (const [contact, point] of [
  ['front', { x: RADIUS * 0.99, y: 0 }],
  ['side', { x: 0, y: RADIUS * 0.99 }],
  ['tail', { x: -RADIUS * 0.99, y: 0 }],
]) {
  test(`head dies on ${contact} contact with a body segment`, () => {
    const kills = killsHeadAtBodyPoint(point, [...fills(50, 50), point]);
    assert.deepEqual(kills.map(({ victim }) => victim.id), [1]);
  });
}

test('head survives when the collision circles are still separated', () => {
  const kills = killsHeadAtBodyPoint({ x: RADIUS * 1.01, y: 0 }, [
    ...fills(50, 50), { x: RADIUS * 1.01, y: 0 },
  ]);
  assert.deepEqual(kills, []);
});

test('heads die at contact distance', () => {
  const first = worm(1, { x: 0, y: 0 }, []);
  const second = worm(2, { x: RADIUS * 0.99, y: 0 }, []);
  const kills = checkWormCollisions({ players: new Map([[1, first], [2, second]]) });
  assert.deepEqual(kills.map(({ victim, headshot }) => [victim.id, headshot]), [
    [1, true],
    [2, true],
  ]);
});

test('wall limit keeps the drawn body clear of the ring', () => {
  const limit = wallLimit(worm(1, { x: 0, y: 0 }, []));
  // the sprite is drawn fatter than the collision radius, so the head must
  // stop well before `WORLD_HALF - radius` to stay inside the visible circle
  assert.ok(limit < cfg.WORLD_HALF - RADIUS);
  assert.equal(limit, cfg.WORLD_HALF - RADIUS * cfg.WALL_MARGIN_MULT - cfg.WALL_RING_HALF);
});

test('clampToArena pulls an escaped head back onto the wall limit', () => {
  const player = worm(1, { x: cfg.WORLD_HALF * 1.4, y: 0 }, []);
  assert.equal(clampToArena(player), true);
  const limit = wallLimit(player);
  assert.ok(Math.abs(Math.hypot(player.headX, player.headY) - limit) < 1e-9);
  // radial push only: the worm keeps sliding along the wall
  assert.ok(Math.abs(player.headY) < 1e-9);
  assert.ok(player.headX > 0);
});

test('clampToArena leaves a head inside the arena untouched', () => {
  const player = worm(1, { x: 10, y: -5 }, []);
  assert.equal(clampToArena(player), false);
  assert.deepEqual([player.headX, player.headY], [10, -5]);
});

test('checkWormCollisions as a safety net also clamps the head', () => {
  const player = worm(1, { x: 0, y: cfg.WORLD_HALF * 2 }, []);
  checkWormCollisions({ players: new Map([[1, player]]) });
  const limit = wallLimit(player);
  assert.ok(Math.hypot(player.headX, player.headY) <= limit + 1e-9);
});
