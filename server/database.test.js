'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('./database');

function makeUser(user_id) {
  return {
    user_id,
    token: 'test-token',
    username: 'Andre Luis',
    role: 0,
    vip_expires: null,
    zoom_expires: null,
    owned_skins: '["1"]',
    owned_hats: '[]',
    owned_eyes: '[]',
    owned_mouths: '[]',
    owned_glasses: '[]',
  };
}

test('the configured account receives permanent VIP in its login response', () => {
  const user = makeUser('gg_35282278045290336961');
  const response = db.formatUserResponse(user);

  assert.equal(response.user_id, user.user_id);
  assert.ok(new Date(response.premium) > new Date());
  assert.equal(response.role, 1);
  assert.equal(user.vip_expires, null);
  assert.equal(user.role, 0);
});

test('other accounts do not receive the code-only VIP grant', () => {
  const response = db.formatUserResponse(makeUser('gg_00000000000000000000'));

  assert.equal(response.premium, null);
  assert.equal(response.role, 0);
});
