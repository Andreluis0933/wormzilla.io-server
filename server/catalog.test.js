'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const catalog = require('./catalog');
const db = require('./database');

test('skin catalogue is contiguous, free and non-empty', () => {
  const ids = catalog.skinIds();
  assert.ok(ids.length >= 100);
  assert.equal(ids[0], 1);
  for (let i = 0; i < ids.length; i++) {
    const info = catalog.itemInfo('skins', ids[i]);
    assert.ok(info, `skin ${ids[i]} missing`);
    assert.equal(info.kind, 0, `skin ${ids[i]} must be free`);
    assert.equal(info.price, 0);
  }
});

test('unknown ids are rejected', () => {
  assert.equal(catalog.itemInfo('skins', 0), null);
  assert.equal(catalog.itemInfo('skins', 999999), null);
  assert.equal(catalog.itemInfo('nonsense', 1), null);
});

test('candy accessories exist and are free', () => {
  for (const [type, id] of [['hats', 9001], ['eyes', 9003],
                             ['mouths', 9002], ['glasses', 9003]]) {
    const info = catalog.itemInfo(type, id);
    assert.ok(info, `${type} ${id} missing`);
    assert.equal(info.kind, 0);
  }
});

test('owned lists are normalised to numbers', () => {
  // the client compares owned ids against numbers, so strings never match
  assert.deepEqual(db.ownedIds('["1","23"]'), [1, 23]);
  assert.deepEqual(db.ownedIds('["1","x",null]'), [1]);
  assert.deepEqual(db.ownedIds('not json', [1]), [1]);
  assert.deepEqual(db.ownedIds(null, []), []);
});
