#!/usr/bin/env python3
"""Pack every generated atlas into one image the client actually loads.

The client only eagerly fetches the first three entries of registry["1"]
(see K.prototype.<loader> in js/0tEwHoKWpm.js: it calls Texture loader with
only the first three urls and assigns ee.EMPTY to every other image's
texture source). Frames built on top of a never-loaded image therefore point
at a 1x1 empty source and render nothing. Merging all Worm Doce art into a
single atlas lets the registry reuse image slot "0" (portions.webp, one of the
three eager slots) for everything, so every frame gets a real texture.

Layout reserve: the original "0" frame samples atlas (0, 0, 64, 64) and is the
neutral tint the client uses for worm shine, so that block is painted white.
"""
import json
import os

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
FRAMES = os.path.join(HERE, 'frames.json')
OUT_NAME = 'wd_atlas'
OUT_IMAGE = os.path.join(ROOT, 'images', 'wd', 'atlas.webp')
WHITE_BLOCK = 64


def main():
    meta = json.load(open(FRAMES))
    atlases = meta['atlases']

    images = {name: Image.open(os.path.join(ROOT, path.lstrip('/'))).convert('RGBA')
              for name, path in atlases.items()}

    # shelf packing, left to right, leaving the white 64px strip up top
    width = 4096
    x, y, shelf = 0, WHITE_BLOCK, 0
    offsets = {}
    for name in sorted(images, key=lambda n: -images[n].width * images[n].height):
        img = images[name]
        if x + img.width > width:
            x, y, shelf = 0, y + shelf, 0
        offsets[name] = (x, y)
        x += img.width
        shelf = max(shelf, img.height)

    height = y + shelf
    canvas = Image.new('RGBA', (width, height), (0, 0, 0, 0))
    canvas.paste(Image.new('RGBA', (WHITE_BLOCK, WHITE_BLOCK), (255, 255, 255, 255)), (0, 0))
    for name, img in images.items():
        ox, oy = offsets[name]
        canvas.paste(img, (ox, oy))

    os.makedirs(os.path.dirname(OUT_IMAGE), exist_ok=True)
    canvas.save(OUT_IMAGE, 'WEBP', quality=92, method=4)

    moved = 0
    for name, frame in meta['frames'].items():
        src = frame['0']
        if src in offsets:
            ox, oy = offsets[src]
            frame['1'] += ox
            frame['2'] += oy
            frame['0'] = '0'
            moved += 1
    meta['atlases'] = {}
    json.dump(meta, open(FRAMES, 'w'), indent=1)

    print('atlas %dx%d -> %s (%d frames moved)' % (width, height, OUT_IMAGE, moved))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
