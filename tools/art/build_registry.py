#!/usr/bin/env python3
"""Rewrite media/registry.wormzilla so every store item uses Worm Doce art.

The registry keeps the original catalogue ids/categories (same items in the
store) but every skin, hat, eye, mouth, glasses and candy frame is remapped to
the atlases produced by gen_art.py. Old /media/skins|wears frames are dropped so
the client never waits on files that do not exist.
"""
import argparse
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
    keep['0'] = '/images/wd/atlas.webp'
    reg['1'] = keep

    # 2. frames: defaults + ability orbs + our sprites (old /media frames dropped)
    used = {'0', '1', '2'}
    used.update(v['base'] for v in reg['abilityDict'].values())
    new_frames = {k: v for k, v in reg['3'].items() if k in used}
    new_frames.update(side['frames'])
    new_frames.update(frames)
    for name in orders['food']:
        new_frames[name]['7'] = int(args.food_ref)
        new_frames[name]['8'] = int(args.food_ref)
    reg['3'] = new_frames

    # 3. skins: every catalogue entry gets its own 4-slice art + glow accent
    variants = meta['skinVariants']
    for i, skin in enumerate(reg['skinArrayDict']):
        v = variants[(i * 7) % len(variants)]
        skin['base'] = list(v['slices'])
        skin['glow'] = [v['glow']] * len(v['slices'])
        skin['alpha'] = [1.0] * len(v['slices'])
        skin.pop('5', None)

    # 4. accessories: keep ids, swap the sprite of every item
    def assign(table, order):
        keys = sorted(table.keys(), key=lambda k: int(k))
        j = 0
        for k in keys:
            if str(k) == '0':
                continue  # "none" entry
            table[k]['0'] = order[j % len(order)]
            j += 1
        return j

    n_eyes = assign(reg['eyesDict'], orders['eyes'])
    n_mouths = assign(reg['mouthsDict'], orders['mouths'])
    n_glasses = assign(reg['glassesDict'], orders['glasses'])
    n_hats = assign(reg['hatsDict'], orders['hats'])

    # 5. candies: portion ids 0-33 become our candies; 200+ are the ability
    # orb icons (abilities.webp) and keep their original frames.
    food = orders['food']
    for k in reg['portionDict']:
        reg['portionDict'][k] = {'base': food[int(k) % len(food)], 'glow': 'wdf_glow'}
    reg['portionDict'].update(side['portion'])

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

    open(REGISTRY, 'w').write(encode(reg))
    print('registry written: %d frames, %d skins, %d hats, %d eyes, %d mouths, '
          '%d glasses, %d candies' % (len(reg['3']), len(reg['skinArrayDict']), n_hats,
                                      n_eyes, n_mouths, n_glasses,
                                      len(reg['portionDict'])))


if __name__ == '__main__':
    sys.exit(main())
