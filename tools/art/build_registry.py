#!/usr/bin/env python3
"""Rewrite media/registry.wormzilla so every store item uses Worm Doce art.

The registry keeps the original catalogue ids/categories (same items in the
store) but every skin, hat, eye, mouth, glasses and candy frame is remapped to
the atlases produced by gen_art.py. Old /media/skins|wears frames are dropped so
the client never waits on files that do not exist.
"""
import argparse
import hashlib
import json
import os
import random
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
REGISTRY = os.path.join(ROOT, 'media', 'registry.wormzilla')
ABILITY_ASSETS = os.path.join(HERE, 'ability_assets.json')
FRAMES = os.path.join(HERE, 'frames.json')


# ── registry string codec (mirrors the client's XOR obfuscation) ─────────
def decode(text):
    text = text.strip()
    t = int(text[0:2], 16)
    out = bytearray()
    for i in range(2, len(text), 2):
        r = int(text[i:i + 2], 16)
        t = (3793 + 4513 * t) & 255
        out.append(r ^ t)
    s = out.decode('latin-1')
    res = bytearray()
    i = 0
    while i < len(s):
        if s[i] == '%' and i + 2 < len(s) + 1:
            try:
                res.append(int(s[i + 1:i + 3], 16))
                i += 3
                continue
            except ValueError:
                pass
        res.append(ord(s[i]))
        i += 1
    return json.loads(res.decode('utf-8'))


def encode(obj):
    raw = json.dumps(obj, separators=(',', ':')).encode('utf-8')
    pct = bytearray()
    safe = b"-_.!~*'()"
    for b in raw:
        ch = chr(b)
        if ch.isalnum() and b < 128 or b in safe:
            pct.append(b)
        else:
            pct.extend(('%' + format(b, '02X')).encode())
    seed = random.randrange(256)
    t = seed
    out = [format(seed, '02x')]
    for b in pct:
        t = (3793 + 4513 * t) & 255
        out.append(format(b ^ t, '02x'))
    return ''.join(out)


def build_catalog(meta, count_per_cat=20):
    """Worm Doce skin catalogue, styled after the original game.

    The upstream catalogue had 1768 player-uploaded entries (team logos, flags)
    across 130 categories; that art is not in this repository and is not ours
    to copy. What is kept is the shape and the naming of the original
    catalogue -- the same six style families, in the original order -- with
    skins built here from the original worm's own body bead
    (tools/art/gen_art.py:skin_bead) so the worms look like the original ones:
    plain glossy beads, not candy. One family per pattern, 20 colours each,
    every skin free and immediately equipable (catalogue type 0, price 0).
    """
    variants = meta['skinVariants']
    families = [
        ('Simple', 0),
        ('Classic Skins', 1),
        ('Colorfull Worms', 2),
        ('Vibrant Skins', 3),
        ('Zebra Skins', 4),
        ('Galaxi', 5),
    ]
    hues = 20
    skins, cats, next_id = [], [], 1
    for k, (name, pattern) in enumerate(families):
        ids = []
        for j in range(count_per_cat):
            hue = (j + k * 3) % hues
            variant = variants[pattern * hues + hue]
            slices = variant['slices']
            # white shine, like the original worms: a tinted glow reads as a
            # painted stripe on a plain bead
            glow = 0xFFFFFF
            skins.append({
                'id': next_id,
                'prime': '0',
                'base': list(slices),
                'glow': [glow] * len(slices),
                'alpha': [1.0] * len(slices),
                '4': 0,
                '5': 0,
            })
            ids.append(next_id)
            next_id += 1
        cats.append({'name': name, 'list': ids})

    # Official Worm Doce skin (strawberry cake). It takes the last id so the ids
    # players already have keep meaning the same skin, but its family is listed
    # first so it is the first thing seen in the Skins tab.
    cake = variants[len(families) * hues]
    skins.append({
        'id': next_id,
        'prime': '0',
        'base': list(cake['slices']),
        'glow': [0xFFFFFF] * len(cake['slices']),
        'alpha': [1.0] * len(cake['slices']),
        '4': 0,
        '5': 0,
    })
    cats.insert(0, {'name': 'Bolo de Morango', 'list': [next_id]})
    return skins, cats


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--food-ref', type=float, default=40.0,
                    help='reference box for candy frames: smaller = bigger candy')
    args = ap.parse_args()

    reg = decode(open(REGISTRY).read())
    meta = json.load(open(FRAMES))
    frames = meta['frames']
    orders = meta['orders']

    # 1. images: only the built-in ones we still use + our atlases
    # ability orb icons are the only frames of the original atlas set we keep
    side = json.load(open(ABILITY_ASSETS))
    keep = {k: v for k, v in reg['1'].items() if v.startswith('/images/')}
    keep.update(side['images'])
    keep.update(meta['atlases'])
    # Slot "0" is one of the three images the client loads eagerly, so every
    # Worm Doce frame (merge_atlas.py) lives in the single atlas mapped here.
    # Static files are served with a 1h cache, so the URL carries the atlas
    # digest: without it a client that cached the previous release would read
    # the new frame offsets out of old pixels.
    atlas_path = os.path.join(ROOT, 'images', 'wd', 'atlas.webp')
    digest = hashlib.sha1(open(atlas_path, 'rb').read()).hexdigest()[:8]
    keep['0'] = '/images/wd/atlas.webp?v=' + digest
    reg['1'] = keep

    # 2. frames: defaults + ability orbs + our sprites (old /media frames dropped)
    used = {'0', '1', '2'}
    used.update(v['base'] for v in reg['abilityDict'].values())
    new_frames = {k: v for k, v in reg['3'].items() if k in used}
    new_frames.update(side['frames'])
    new_frames.update(frames)
    for name in orders['food'] + orders.get('loot', []):
        new_frames[name]['7'] = int(args.food_ref)
        new_frames[name]['8'] = int(args.food_ref)
    reg['3'] = new_frames

    # 3. skins: Worm Doce catalogue (ids 1..N, every skin free) + candy families
    skins, cats = build_catalog(meta)
    reg['skinArrayDict'] = skins
    reg['4'] = cats

    # 4. accessories: keep the upstream ids (owned_hats/hat_id in the DB point
    # at them) but make every item free and available, then append the candy
    # accessories generated by gen_art.py under their own id block.
    def assign(table, order, new_items):
        keys = sorted(table.keys(), key=lambda k: int(k))
        j = 0
        for k in keys:
            if str(k) == '0':
                continue  # "none" entry
            if int(k) in {int(n['id']) for n in new_items}:
                continue
            table[k]['0'] = order[j % len(order)]
            table[k]['4'] = 0
            table[k]['5'] = 0
            j += 1
        for item in new_items:
            table[str(item['id'])] = {'0': item['sprite'], '4': 0, '5': 0}
        return j

    new = meta.get('newAccessories', {})
    n_eyes = assign(reg['eyesDict'], orders['eyes'], new.get('eyes', []))
    n_mouths = assign(reg['mouthsDict'], orders['mouths'], new.get('mouths', []))
    n_glasses = assign(reg['glassesDict'], orders['glasses'], new.get('glasses', []))
    n_hats = assign(reg['hatsDict'], orders['hats'], new.get('hats', []))

    # 5. candies: portion ids 0-33 become our candies; 200+ are the ability
    # orb icons (abilities.webp) and keep their original frames.
    food = orders['food']
    for k in reg['portionDict']:
        reg['portionDict'][k] = {'base': food[int(k) % len(food)], 'glow': 'wdf_glow'}
    reg['portionDict'].update(side['portion'])

    # death loot gets its own portion ids right after the candy block, so the
    # server can pick a colour without touching the normal candy range.
    loot = orders.get('loot', [])
    loot_colors = meta.get('lootColors', [])
    loot_base = len(food)
    for i, nm in enumerate(loot):
        reg['portionDict'][str(loot_base + i)] = {'base': nm, 'glow': 'wdl_glow'}

    # Which loot colour each skin should drop: nearest loot palette colour to
    # the actual paint of that skin's first sprite (averaged over its opaque
    # pixels), baked here so the server needs no palette of its own.
    from PIL import Image

    atlases = {}

    def mean_color(frame_name):
        f = meta['frames'][frame_name]
        path = meta['atlases'].get(f['0'], '/images/wd/atlas.webp')
        if path not in atlases:
            atlases[path] = Image.open(os.path.join(ROOT, path.lstrip('/'))).convert('RGBA')
        crop = atlases[path].crop((f['1'], f['2'], f['1'] + f['3'], f['2'] + f['4']))
        raw = crop.tobytes()
        px = [raw[i:i + 3] for i in range(0, len(raw), 4) if raw[i + 3] > 200]
        if not px:
            return (255, 255, 255)
        return tuple(sum(p[c] for p in px) // len(px) for c in range(3))

    def nearest_loot(color):
        best, best_d = 0, None
        for i, lc in enumerate(loot_colors):
            d = sum((int(color[c]) - int(lc[c])) ** 2 for c in range(3))
            if best_d is None or d < best_d:
                best, best_d = i, d
        return best

    reg['lootBySkin'] = {
        str(skin['id']): nearest_loot(mean_color(skin['base'][0]))
        for skin in reg['skinArrayDict'] if skin.get('base')
    }
    reg['lootBase'] = loot_base
    reg['lootTypes'] = len(loot)

    # 6. sanity: nothing may reference a missing image or sprite
    missing_img = [f for f in reg['3'].values() if f['0'] not in reg['1']]
    assert not missing_img, missing_img[:3]
    for tname, table in (('eyes', reg['eyesDict']), ('mouths', reg['mouthsDict']),
                         ('glasses', reg['glassesDict']), ('hats', reg['hatsDict'])):
        for k, v in table.items():
            name = v['0']
            if str(k) == '0' and name in (0, '0'):
                continue
            assert name in reg['3'], (tname, k, name)
    for skin in reg['skinArrayDict']:
        for nm in skin['base']:
            assert nm in reg['3'], (skin['id'], nm)
    for k, v in reg['portionDict'].items():
        assert v['base'] in reg['3'] and v['glow'] in reg['3'], (k, v)
    assert len(reg['lootBySkin']) == len(reg['skinArrayDict']), 'lootBySkin incomplete'

    open(REGISTRY, 'w').write(encode(reg))
    print('registry written: %d frames, %d skins, %d hats, %d eyes, %d mouths, '
          '%d glasses, %d candies' % (len(reg['3']), len(reg['skinArrayDict']), n_hats,
                                      n_eyes, n_mouths, n_glasses,
                                      len(reg['portionDict'])))


if __name__ == '__main__':
    sys.exit(main())
