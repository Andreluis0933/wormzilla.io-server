'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Each case loads a private copy of the module so DB_PATH/env are per-test.
// node --test already gives every file its own process.
function freshModule(env) {
  const saved = {};
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key];
    process.env[key] = env[key];
  }
  delete require.cache[require.resolve('./database')];
  const mod = require('./database');
  return {
    mod,
    done() {
      delete require.cache[require.resolve('./database')];
      for (const key of Object.keys(env)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    },
  };
}

function tmpVolume() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wormdoce-db-'));
}

test('refuses to boot when the database would live inside the app image', async () => {
  const { mod, done } = freshModule({ REQUIRE_DB_PERSISTENCE: '1' });
  delete process.env.DB_PATH;
  delete process.env.DATA_DIR;
  try {
    assert.equal(mod.persistence().mode, 'image');
    assert.equal(mod.persistence().durable, false);
    await assert.rejects(mod.init(), /durable storage/);
  } finally {
    done();
  }
});

test('keeps accounts and points across a restart on a mounted disk', async () => {
  const dir = tmpVolume();
  const file = path.join(dir, 'game.db.bin');

  const first = freshModule({ DB_PATH: file, REQUIRE_DB_PERSISTENCE: '1' });
  await first.mod.init();
  assert.equal(first.mod.persistence().mode, 'volume');
  first.mod.run(
    'INSERT INTO users (user_id, token, username, points, level) VALUES (?, ?, ?, ?, ?)',
    ['gg_12345678901234567890', 'token-persist', 'Jogador Persistente', 4321, 27]
  );
  first.done();

  const second = freshModule({ DB_PATH: file, REQUIRE_DB_PERSISTENCE: '1' });
  await second.mod.init();
  const user = second.mod.findByUserId('gg_12345678901234567890');
  second.done();

  fs.rmSync(dir, { recursive: true, force: true });

  assert.ok(user, 'the account must survive a process restart');
  assert.equal(user.username, 'Jogador Persistente');
  assert.equal(user.points, 4321);
  assert.equal(user.level, 27);
});

test('a fresh volume is seeded from the snapshot shipped in the image', async () => {
  const dir = tmpVolume();
  const file = path.join(dir, 'nested', 'game.db.bin');

  const { mod, done } = freshModule({ DB_PATH: file, REQUIRE_DB_PERSISTENCE: '1' });
  await mod.init();
  const users = mod.queryOne('SELECT count(*) AS total FROM users');
  const seeded = fs.existsSync(file);
  done();

  fs.rmSync(dir, { recursive: true, force: true });

  assert.equal(seeded, true, 'the volume file is created on first boot');
  assert.ok(users && users.total > 0, 'the shipped snapshot brings the existing accounts');
});

test('the host may point the database at a directory instead of a file', () => {
  const dir = tmpVolume();
  delete process.env.DB_PATH;
  const { mod, done } = freshModule({ DATA_DIR: dir });
  const target = mod.dbPath();
  const info = mod.persistence();
  done();
  fs.rmSync(dir, { recursive: true, force: true });

  assert.equal(target, path.join(dir, 'game.db.bin'));
  assert.equal(info.durable, true);
});
