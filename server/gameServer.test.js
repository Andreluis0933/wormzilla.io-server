'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('./database');
const { createSession, authenticateJoin } = require('./gameServer');

test('game joins require a matching, unbanned, single-use start session', () => {
  const originalFindByToken = db.findByToken;
  const users = new Map([
    ['valid-token', { user_id: 'user-1', username: 'Player', is_banned: 0 }],
    ['mismatched-token', { user_id: 'user-2', username: 'Other', is_banned: 0 }],
    ['banned-token', { user_id: 'user-3', username: 'Banned', is_banned: 1 }],
  ]);
  db.findByToken = (token) => users.get(token) || null;

  try {
    assert.equal(authenticateJoin(''), null);
    assert.equal(authenticateJoin('valid-token'), null);

    createSession('valid-token', 'user-1');
    assert.equal(authenticateJoin('valid-token').user_id, 'user-1');
    assert.equal(authenticateJoin('valid-token'), null);

    createSession('mismatched-token', 'user-1');
    assert.equal(authenticateJoin('mismatched-token'), null);

    createSession('banned-token', 'user-3');
    assert.equal(authenticateJoin('banned-token'), null);
  } finally {
    db.findByToken = originalFindByToken;
  }
});

test('game join sessions expire after their connection window', () => {
  const originalNow = Date.now;
  const now = originalNow();

  try {
    Date.now = () => now;
    createSession('expired-token', 'user-1');
    Date.now = () => now + 30001;
    assert.equal(authenticateJoin('expired-token'), null);
  } finally {
    Date.now = originalNow;
  }
});
