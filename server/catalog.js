'use strict';

// Read-only view of media/registry.wormzilla for the HTTP layer: item prices,
// the free/paid kind the client checks (`Zt(h["5"], h["4"])` -> price, kind)
// and whether an id exists at all. The client trusts the registry copy it
// downloads, so the server must validate against the same file or a tampered
// client could equip whatever it liked.

const fs = require('fs');
const path = require('path');

const REGISTRY_PATH = path.join(__dirname, '..', 'media', 'registry.wormzilla');

const TABLES = {
  skins: 'skinArrayDict',
  eyes: 'eyesDict',
  mouths: 'mouthsDict',
  glasses: 'glassesDict',
  hats: 'hatsDict',
};

function decode(text) {
  const s = String(text).trim();
  let t = parseInt(s.slice(0, 2), 16);
  const bytes = [];
  for (let i = 2; i < s.length; i += 2) {
    const v = parseInt(s.slice(i, i + 2), 16);
    t = (3793 + 4513 * t) & 255;
    bytes.push(v ^ t);
  }
  const raw = Buffer.from(bytes).toString('latin1');
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '%' && i + 2 < raw.length) {
      const code = parseInt(raw.slice(i + 1, i + 3), 16);
      if (!Number.isNaN(code)) {
        out += String.fromCharCode(code);
        i += 2;
        continue;
      }
    }
    out += raw[i];
  }
  return JSON.parse(Buffer.from(out, 'binary').toString('utf8'));
}

let cache = null;
function registry() {
  if (!cache) cache = decode(fs.readFileSync(REGISTRY_PATH, 'utf8'));
  return cache;
}

function entries(type) {
  const reg = registry();
  const table = reg[TABLES[type]];
  if (!table) return null;
  return Array.isArray(table) ? table : Object.values(table);
}

/** { id, price, kind } for a catalogue item, or null when it does not exist. */
function itemInfo(type, id) {
  if (!TABLES[type]) return null;
  const table = registry()[TABLES[type]];
  if (!table) return null;
  // skins are a list (entries carry their own id), accessories are a map
  // keyed by id -- both end up validated the same way here
  let found = null;
  if (Array.isArray(table)) {
    found = table.find(x => Number(x && x.id) === Number(id)) || null;
  } else {
    found = table[String(Number(id))] || null;
  }
  if (!found || typeof found !== 'object') return null;
  return {
    id: Number(id),
    price: Number(found['5'] || 0),
    kind: Number(found['4'] || 0),
  };
}

function skinIds() {
  return entries('skins').map(s => Number(s.id));
}

// Which loot texture a dead worm of this skin should leave behind. The mapping
// is precomputed by tools/art/build_registry.py (nearest loot palette colour to
// the skin's own colour), so it stays in sync with the art without the server
// having to know any palette.
function lootIndexForSkin(id) {
  const reg = registry();
  const map = reg.lootBySkin || {};
  const idx = Number(map[String(Number(id))]);
  const count = Number(reg.lootTypes) || 0;
  if (!Number.isFinite(idx) || count <= 0) return 0;
  return ((idx % count) + count) % count;
}

module.exports = { decode, itemInfo, skinIds, lootIndexForSkin, TABLES, registry };
