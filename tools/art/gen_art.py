#!/usr/bin/env python3
"""Generate the Worm Doce sprite atlases.

Every sprite is drawn procedurally here: no third-party game art is used.
Output: images/wd/*.webp plus frames.json, consumed by build_registry.py.
"""
import json
import math
import os
import random

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

SS = 3  # supersampling factor for smooth edges
OUT_DIR = os.path.join(os.path.dirname(__file__), '..', '..', 'images', 'wd')
REF = 130.0  # reference box the client uses for accessory frames

# ── palettes ────────────────────────────────────────────────────────────
HUES = [
    (255, 92, 108), (255, 138, 76), (255, 190, 70), (250, 226, 88),
    (176, 226, 78), (108, 214, 106), (70, 208, 158), (72, 210, 214),
    (80, 176, 240), (96, 132, 246), (134, 112, 240), (176, 106, 232),
    (218, 106, 216), (240, 108, 172), (250, 250, 252), (168, 176, 196),
    (120, 96, 88), (232, 196, 148), (96, 232, 220), (250, 160, 210),
]
ACCENTS = [
    (255, 255, 255), (255, 236, 150), (150, 240, 255), (255, 190, 230),
    (200, 255, 170), (255, 170, 170), (190, 190, 255), (255, 214, 120),
]


def shade(color, factor):
    return tuple(max(0, min(255, int(c * factor))) for c in color[:3])


def mix(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


# ── skin segment sprites ────────────────────────────────────────────────
def skin_grid(size):
    n = size * SS
    lin = (np.arange(n) + 0.5) / n * 2.0 - 1.0
    x, y = np.meshgrid(lin, lin)
    return x, y


def skin_sprite(pattern, color, slice_index, slices, size=56, seed=0):
    x, y = skin_grid(size)
    r = np.sqrt(x * x + y * y)
    mask = r <= 0.98
    edge = np.clip((0.98 - r) * 6.0, 0, 1)

    phase = slice_index / float(slices) * 2.0 * math.pi
    if pattern == 0:      # plain
        pat = np.ones_like(x)
    elif pattern == 1:    # diagonal stripes
        pat = 0.5 + 0.5 * np.sin(9.0 * (x + y) + phase)
    elif pattern == 2:    # horizontal bands
        pat = 0.5 + 0.5 * np.sin(10.0 * y + phase)
    elif pattern == 3:    # dots
        pat = (np.sin(7.0 * x + phase) * np.sin(7.0 * y)) > 0.15
        pat = pat.astype(np.float64)
    elif pattern == 4:    # rings
        pat = 0.5 + 0.5 * np.sin(11.0 * r + phase)
    elif pattern == 5:    # checker
        pat = (np.sign(np.sin(6.0 * x + phase)) * np.sign(np.sin(6.0 * y)) > 0).astype(float)
    elif pattern == 6:    # scales
        pat = 0.5 + 0.5 * np.sin(9.0 * y + 5.0 * np.abs(np.sin(6.0 * x + phase)))
    elif pattern == 7:    # zigzag
        pat = ((x * 5.0 + phase) % 2.0 - 1.0)
        pat = np.abs(pat)
    elif pattern == 8:    # swirl
        ang = np.arctan2(y, x)
        pat = 0.5 + 0.5 * np.sin(4.0 * ang + 7.0 * r + phase)
    elif pattern == 9:    # two-tone split
        pat = (np.sign(x * math.cos(phase) + y * math.sin(phase)) > 0).astype(float)
    elif pattern == 10:   # stars
        ang = np.arctan2(y, x)
        star = np.cos(5.0 * ang + phase) * 0.6 + 0.4 - r
        pat = (star > 0.35).astype(float)
    elif pattern == 11:   # bubbles
        rng = random.Random(seed * 977 + 13)
        pat = np.zeros_like(x)
        for _ in range(4):
            cx, cy = rng.uniform(-0.55, 0.55), rng.uniform(-0.55, 0.55)
            rad = rng.uniform(0.14, 0.26)
            pat = np.maximum(pat, (((x - cx) ** 2 + (y - cy) ** 2) < rad * rad).astype(float) * 0.9)
    elif pattern == 12:   # candy stripes (worm doce)
        pat = 0.5 + 0.5 * np.sin(13.0 * (x * 0.8 + y * 0.6) + phase * 2.0)
        pat = (pat > 0.6).astype(float) * 0.85
    else:                 # gradient slice
        pat = np.full_like(x, 0.25 + 0.5 * (slice_index / float(slices)))

    # 3D body shading: light from the upper left, dark rim
    light = np.clip(0.55 - 0.55 * (x * 0.7 + y * 0.7), 0.0, 1.4)
    halo = np.clip(1.0 - 0.45 * np.clip(r - 0.35, 0, 1) / 0.65, 0.0, 1.0)
    gloss = np.clip(1.25 - 2.4 * np.sqrt((x + 0.38) ** 2 + (y + 0.38) ** 2), 0, 1)

    base = np.array(color, dtype=np.float64)
    pat = np.asarray(pat, dtype=np.float64)
    if pat.ndim == 0:
        pat = np.full_like(x, float(pat))
    pat = np.clip(pat, 0.0, 1.0)
    pattern_amt = 0.84 + 0.40 * pat
    col = base[None, None, :] * (0.72 + 0.55 * light)[:, :, None]
    col = col * halo[:, :, None] * pattern_amt[:, :, None]
    col = col + (255.0 - col) * (0.55 * gloss)[:, :, None]

    out = np.zeros((size * SS, size * SS, 4), dtype=np.uint8)
    out[:, :, :3] = np.clip(col, 0, 255).astype(np.uint8)
    out[:, :, 3] = (np.clip(edge, 0, 1) * 255).astype(np.uint8)
    return Image.fromarray(out, 'RGBA').resize((size, size), Image.LANCZOS)


# ── accessories ─────────────────────────────────────────────────────────
def canvas(w, h):
    return Image.new('RGBA', (int(w * SS), int(h * SS)), (0, 0, 0, 0))


def done(img, w, h):
    return img.resize((int(w), int(h)), Image.LANCZOS)


def poly(draw, pts, fill, outline=None, width=2):
    pts = [(p[0] * SS, p[1] * SS) for p in pts]
    draw.polygon(pts, fill=fill)
    if outline:
        draw.line(pts + [pts[0]], fill=outline, width=int(width * SS), joint='curve')


def ellipse(draw, box, fill, outline=None, width=2):
    box = [box[0] * SS, box[1] * SS, box[2] * SS, box[3] * SS]
    draw.ellipse(box, fill=fill, outline=outline, width=int(width * SS))


def rrect(draw, box, radius, fill, outline=None, width=2):
    box = [box[0] * SS, box[1] * SS, box[2] * SS, box[3] * SS]
    draw.rounded_rectangle(box, radius=radius * SS, fill=fill, outline=outline, width=int(width * SS))


def star_pts(cx, cy, outer, inner, points=5, rot=-math.pi / 2):
    pts = []
    for i in range(points * 2):
        ang = rot + i * math.pi / points
        rad = outer if i % 2 == 0 else inner
        pts.append((cx + math.cos(ang) * rad, cy + math.sin(ang) * rad))
    return pts


def heart_pts(cx, cy, s):
    pts = []
    for i in range(48):
        t = i / 48.0 * 2 * math.pi
        hx = 16 * math.sin(t) ** 3
        hy = 13 * math.cos(t) - 5 * math.cos(2 * t) - 2 * math.cos(3 * t) - math.cos(4 * t)
        pts.append((cx + hx * s, cy - hy * s))
    return pts


# ── hats: 20 shapes x 20 colour schemes ─────────────────────────────────
HAT_SHAPES = [
    'crown', 'party', 'tophat', 'cap', 'beanie', 'bowler', 'wizard', 'halo',
    'horns', 'cat_ears', 'bunny_ears', 'antennae', 'flower', 'bow', 'headband',
    'headphones', 'bucket', 'cowboy', 'propeller', 'cherry',
    # candy set (appended after the original 20 so existing hat ids keep
    # pointing at the same sprite -- see NEW_HATS below)
    'lollipop', 'donut', 'cupcake', 'icecream', 'candycane', 'gumdrop',
]

# ids for the candy hats: the catalogue ids are stable (they are what the DB
# stores in owned_hats/hat_id) so the new shapes get their own id block
# instead of shifting everything the way a re-index would.
NEW_HATS = [
    ('lollipop', 9001), ('lollipop', 9002),
    ('donut', 9003), ('donut', 9004),
    ('cupcake', 9005), ('cupcake', 9006),
    ('icecream', 9007), ('icecream', 9008),
    ('candycane', 9009), ('candycane', 9010),
    ('gumdrop', 9011), ('gumdrop', 9012),
]


def draw_hat(shape, main, accent, w=130, h=150, cy=120):
    img = canvas(w, h)
    d = ImageDraw.Draw(img)
    dark = shade(main, 0.55)
    light = shade(main, 1.35)
    cx = w / 2.0

    if shape == 'crown':
        pts = [(cx - 34, cy - 26), (cx - 34, cy - 62), (cx - 17, cy - 46), (cx, cy - 70),
               (cx + 17, cy - 46), (cx + 34, cy - 62), (cx + 34, cy - 26)]
        poly(d, pts, main, dark, 3)
        for px, py in [(cx - 20, cy - 36), (cx, cy - 44), (cx + 20, cy - 36)]:
            ellipse(d, (px - 5, py - 5, px + 5, py + 5), accent, dark, 2)
        rrect(d, (cx - 36, cy - 30, cx + 36, cy - 20), 4, light, dark, 2)
    elif shape == 'party':
        poly(d, [(cx, cy - 86), (cx - 32, cy - 16), (cx + 32, cy - 16)], main, dark, 3)
        for t in (0.32, 0.55, 0.78):
            yy = cy - 86 + t * 70
            half = 32 * t
            d.line([(cx - half, yy), (cx + half, yy)], fill=accent, width=int(5 * SS))
        ellipse(d, (cx - 9, cy - 96, cx + 9, cy - 78), accent, dark, 2)
    elif shape == 'tophat':
        rrect(d, (cx - 30, cy - 92, cx + 30, cy - 24), 6, main, dark, 3)
        rrect(d, (cx - 46, cy - 30, cx + 46, cy - 18), 7, dark, None)
        rrect(d, (cx - 30, cy - 40, cx + 30, cy - 30), 3, accent, dark, 2)
    elif shape == 'cap':
        ellipse(d, (cx - 36, cy - 70, cx + 36, cy - 12), main, dark, 3)
        ellipse(d, (cx - 40, cy - 34, cx + 44, cy - 16), light, dark, 3)
        ellipse(d, (cx - 6, cy - 62, cx + 6, cy - 50), accent, dark, 2)
    elif shape == 'beanie':
        ellipse(d, (cx - 34, cy - 74, cx + 34, cy - 14), main, dark, 3)
        rrect(d, (cx - 36, cy - 32, cx + 36, cy - 16), 7, accent, dark, 2)
        ellipse(d, (cx - 10, cy - 88, cx + 10, cy - 68), accent, dark, 2)
    elif shape == 'bowler':
        ellipse(d, (cx - 32, cy - 68, cx + 32, cy - 20), main, dark, 3)
        rrect(d, (cx - 48, cy - 34, cx + 48, cy - 20), 8, dark, None)
        rrect(d, (cx - 32, cy - 34, cx + 32, cy - 26), 3, accent, None)
    elif shape == 'wizard':
        poly(d, [(cx + 4, cy - 100), (cx - 30, cy - 18), (cx + 34, cy - 18)], main, dark, 3)
        rrect(d, (cx - 42, cy - 26, cx + 42, cy - 12), 7, dark, None)
        for i in range(3):
            px = cx - 12 + i * 12
            py = cy - 78 + i * 20
            d.polygon([(px, py), (px + 4, py + 7), (px - 4, py + 7)], fill=accent)
    elif shape == 'halo':
        ellipse(d, (cx - 30, cy - 92, cx + 30, cy - 66), None, accent, 7)
        ellipse(d, (cx - 30, cy - 92, cx + 30, cy - 66), None, (255, 255, 255), 3)
    elif shape == 'horns':
        for s in (-1, 1):
            poly(d, [(cx + s * 10, cy - 34), (cx + s * 26, cy - 78), (cx + s * 30, cy - 32)],
                 main, dark, 3)
            ellipse(d, (cx + s * 30 - 5, cy - 82, cx + s * 30 + 5, cy - 72), accent, dark, 2)
    elif shape == 'cat_ears':
        for s in (-1, 1):
            poly(d, [(cx + s * 8, cy - 34), (cx + s * 26, cy - 76), (cx + s * 40, cy - 30)],
                 main, dark, 3)
            poly(d, [(cx + s * 16, cy - 40), (cx + s * 26, cy - 66), (cx + s * 33, cy - 38)],
                 accent, None)
    elif shape == 'bunny_ears':
        for s in (-1, 1):
            ellipse(d, (cx + s * 26 - 11, cy - 108, cx + s * 26 + 11, cy - 26), main, dark, 3)
            ellipse(d, (cx + s * 26 - 5, cy - 96, cx + s * 26 + 5, cy - 40), accent, None)
    elif shape == 'antennae':
        for s in (-1, 1):
            d.line([(cx, cy - 34), (cx + s * 24, cy - 76)], fill=dark, width=int(4 * SS))
            ellipse(d, (cx + s * 24 - 9, cy - 88, cx + s * 24 + 9, cy - 70), accent, dark, 2)
        rrect(d, (cx - 30, cy - 40, cx + 30, cy - 26), 6, main, dark, 2)
    elif shape == 'flower':
        cyf = cy - 56
        for i in range(6):
            ang = i * math.pi / 3
            px, py = cx + math.cos(ang) * 20, cyf + math.sin(ang) * 20
            ellipse(d, (px - 15, py - 15, px + 15, py + 15), main, dark, 2)
        ellipse(d, (cx - 12, cyf - 12, cx + 12, cyf + 12), accent, dark, 2)
        d.line([(cx, cyf + 18), (cx, cy - 26)], fill=shade(main, 0.8), width=int(4 * SS))
    elif shape == 'bow':
        poly(d, [(cx - 6, cy - 44), (cx - 40, cy - 62), (cx - 40, cy - 26)], main, dark, 3)
        poly(d, [(cx + 6, cy - 44), (cx + 40, cy - 62), (cx + 40, cy - 26)], main, dark, 3)
        ellipse(d, (cx - 10, cy - 54, cx + 10, cy - 34), accent, dark, 2)
    elif shape == 'headband':
        for off in (0, 6):
            d.arc([(cx - 42) * SS, (cy - 74 + off) * SS, (cx + 42) * SS, (cy - 4 + off) * SS],
                  200, 340, fill=main if off == 0 else dark, width=int(7 * SS))
        ellipse(d, (cx + 26, cy - 74, cx + 44, cy - 56), accent, dark, 2)
    elif shape == 'headphones':
        d.arc([(cx - 44) * SS, (cy - 80) * SS, (cx + 44) * SS, (cy - 4) * SS],
              195, 345, fill=dark, width=int(8 * SS))
        for s in (-1, 1):
            rrect(d, (cx + s * 44 - 12, cy - 46, cx + s * 44 + 12, cy - 14), 8, main, dark, 3)
            rrect(d, (cx + s * 44 - 6, cy - 40, cx + s * 44 + 6, cy - 20), 4, accent, None)
    elif shape == 'bucket':
        poly(d, [(cx - 34, cy - 62), (cx + 34, cy - 62), (cx + 24, cy - 22), (cx - 24, cy - 22)],
             main, dark, 3)
        ellipse(d, (cx - 40, cy - 30, cx + 40, cy - 14), light, dark, 3)
        rrect(d, (cx - 34, cy - 66, cx + 34, cy - 56), 4, accent, dark, 2)
    elif shape == 'cowboy':
        ellipse(d, (cx - 52, cy - 40, cx + 52, cy - 14), main, dark, 3)
        ellipse(d, (cx - 26, cy - 74, cx + 26, cy - 22), light, dark, 3)
        rrect(d, (cx - 26, cy - 36, cx + 26, cy - 28), 3, accent, dark, 2)
    elif shape == 'propeller':
        ellipse(d, (cx - 30, cy - 52, cx + 30, cy - 26), main, dark, 3)
        d.line([(cx, cy - 52), (cx, cy - 70)], fill=dark, width=int(4 * SS))
        for i in range(2):
            ang = i * math.pi / 2 + 0.4
            ellipse(d, (cx + math.cos(ang) * 26 - 14, cy - 70 + math.sin(ang) * 8 - 7,
                        cx + math.cos(ang) * 26 + 14, cy - 70 + math.sin(ang) * 8 + 7),
                    accent, dark, 2)
    elif shape == 'lollipop':
        # stick planted on the head, disc with a spiral of candy
        d.line([(cx, cy - 24), (cx + 2, cy - 58)], fill=(246, 238, 226), width=int(6 * SS))
        ellipse(d, (cx - 30, cy - 96, cx + 30, cy - 40), light, dark, 3)
        for rr, col in ((20, accent), (12, None), (5, None)):
            d.arc([(cx - rr) * SS, (cy - 68 - rr * 0.55) * SS, (cx + rr) * SS,
                   (cy - 68 + rr) * SS], 200, 520, fill=main if col is None else col,
                  width=int(4 * SS))
        ellipse(d, (cx - 20, cy - 88, cx - 6, cy - 74), (255, 255, 255, 170), None)
    elif shape == 'donut':
        ellipse(d, (cx - 38, cy - 84, cx + 38, cy - 22), main, dark, 3)
        ellipse(d, (cx - 22, cy - 54, cx + 6, cy - 26), light, dark, 3)
        for i in range(10):
            ang = i * 2 * math.pi / 10 + 0.3
            px = cx + math.cos(ang) * 26
            py = cy - 53 + math.sin(ang) * 20
            d.line([(px * SS, py * SS), ((px + 3) * SS, (py + 5) * SS)], fill=accent,
                   width=int(4 * SS))
    elif shape == 'cupcake':
        poly(d, [(cx - 28, cy - 40), (cx + 28, cy - 40), (cx + 20, cy - 14),
                 (cx - 20, cy - 14)], accent, dark, 3)
        for i in range(5):
            d.line([((cx - 22 + i * 11) * SS, (cy - 38) * SS), ((cx - 15 + i * 9) * SS,
                   (cy - 16) * SS)], fill=shade(accent, 0.8), width=int(3 * SS))
        ellipse(d, (cx - 30, cy - 66, cx + 30, cy - 30), light, dark, 3)
        ellipse(d, (cx - 16, cy - 78, cx + 16, cy - 46), light, dark, 2)
        ellipse(d, (cx - 7, cy - 90, cx + 7, cy - 76), main, dark, 2)
    elif shape == 'icecream':
        poly(d, [(cx - 20, cy - 46), (cx + 20, cy - 46), (cx, cy - 10)], (226, 178, 116),
             shade((226, 178, 116), 0.7), 3)
        for i in range(3):
            d.line([((cx - 14 + i * 8) * SS, (cy - 42) * SS), ((cx + 2 - i * 4) * SS,
                   (cy - 20) * SS)], fill=(198, 148, 92), width=int(2 * SS))
        ellipse(d, (cx - 24, cy - 76, cx + 24, cy - 40), main, dark, 3)
        ellipse(d, (cx - 16, cy - 92, cx + 12, cy - 62), accent, dark, 2)
        ellipse(d, (cx - 2, cy - 104, cx + 10, cy - 90), (232, 70, 90), None)
    elif shape == 'candycane':
        d.arc([(cx - 26) * SS, (cy - 92) * SS, (cx + 26) * SS, (cy - 40) * SS],
              180, 350, fill=(250, 246, 244), width=int(13 * SS))
        d.line([(cx + 26, cy - 66), (cx + 26, cy - 24)], fill=(250, 246, 244),
               width=int(13 * SS))
        for i in range(5):
            yy = cy - 88 + i * 14
            d.line([((cx - 22 + i * 2) * SS, yy * SS), ((cx + 22 - i * 2) * SS,
                   (yy + 7) * SS)], fill=main, width=int(6 * SS))
        d.line([(cx + 26, cy - 24), (cx + 26, cy - 18)], fill=dark, width=int(13 * SS))
    elif shape == 'gumdrop':
        d.chord([(cx - 32) * SS, (cy - 82) * SS, (cx + 32) * SS, (cy - 18) * SS],
                180, 360, fill=main, outline=dark, width=int(3 * SS))
        rrect(d, (cx - 32, cy - 52, cx + 32, cy - 18), 10, main, dark, 3)
        for i in range(8):
            ang = i * 2 * math.pi / 8
            px = cx + math.cos(ang) * 16
            py = cy - 50 + math.sin(ang) * 12
            d.point(((px - 1) * SS, (py - 1) * SS), fill=(255, 255, 255))
            ellipse(d, (px - 2, py - 2, px + 2, py + 2), (255, 255, 255), None)
        ellipse(d, (cx - 18, cy - 74, cx - 6, cy - 62), (255, 255, 255, 160), None)
    else:  # cherry
        d.line([(cx, cy - 26), (cx - 8, cy - 62)], fill=shade(main, 0.7), width=int(4 * SS))
        d.line([(cx - 8, cy - 62), (cx + 16, cy - 74)], fill=shade(main, 0.7), width=int(4 * SS))
        ellipse(d, (cx - 22, cy - 68, cx + 2, cy - 44), main, dark, 3)
        ellipse(d, (cx + 6, cy - 80, cx + 30, cy - 56), shade(main, 0.85), dark, 3)
        ellipse(d, (cx + 22, cy - 86, cx + 34, cy - 76), accent, None)
    return done(img, w, h)


def hat_scheme(i):
    """20 distinct colour schemes: (main, accent)."""
    combos = []
    for k in range(20):
        main = HUES[(i * 3 + k * 7) % len(HUES)]
        accent = ACCENTS[(i + k * 5) % len(ACCENTS)]
        combos.append((shade(main, 1.0), accent))
    return combos


# ── eyes: 56 styles ─────────────────────────────────────────────────────
EYE_KINDS = ['round', 'big', 'almond', 'sleepy', 'angry', 'cat', 'star', 'heart',
             'spiral', 'wink', 'happy', 'glow', 'sparkle', 'candy']

# candy eyes appended with their own ids for the same reason as NEW_HATS
NEW_EYES = [('sparkle', 9001), ('sparkle', 9002), ('candy', 9003), ('candy', 9004)]


def draw_eyes(kind, iris, accent, w=130, h=130, cx=80.0, cy=55.0):
    img = canvas(w, h)
    d = ImageDraw.Draw(img)
    dark = (26, 22, 34)
    for side in (-1, 1):
        ex = cx - 17 + (0 if side < 0 else 34)
        ey = cy + (0 if side < 0 else 2)
        if kind == 'round':
            ellipse(d, (ex - 13, ey - 15, ex + 13, ey + 15), (255, 255, 255), dark, 3)
            ellipse(d, (ex - 6, ey - 7, ex + 6, ey + 7), iris, dark, 2)
            ellipse(d, (ex - 2, ey - 4, ex + 3, ey + 1), dark, None)
        elif kind == 'big':
            ellipse(d, (ex - 15, ey - 18, ex + 15, ey + 18), (255, 255, 255), dark, 3)
            ellipse(d, (ex - 8, ey - 9, ex + 8, ey + 9), iris, dark, 2)
            ellipse(d, (ex - 3, ey - 6, ex + 4, ey + 2), dark, None)
            ellipse(d, (ex - 8, ey - 10, ex - 3, ey - 5), (255, 255, 255), None)
        elif kind == 'almond':
            ellipse(d, (ex - 14, ey - 9, ex + 14, ey + 11), (255, 255, 255), dark, 3)
            ellipse(d, (ex - 5, ey - 6, ex + 5, ey + 7), iris, dark, 2)
        elif kind == 'sleepy':
            ellipse(d, (ex - 13, ey - 8, ex + 13, ey + 12), (255, 255, 255), dark, 3)
            d.chord([(ex - 14) * SS, (ey - 16) * SS, (ex + 14) * SS, (ey + 6) * SS],
                    0, 180, fill=iris)
            d.line([(ex - 13, ey - 4), (ex + 13, ey - 4)], fill=dark, width=int(3 * SS))
        elif kind == 'angry':
            ellipse(d, (ex - 13, ey - 12, ex + 13, ey + 14), (255, 255, 255), dark, 3)
            ellipse(d, (ex - 6, ey - 5, ex + 6, ey + 8), iris, dark, 2)
            d.line([(ex - 12, ey - 16), (ex + 12, ey - 8)], fill=dark, width=int(4 * SS))
        elif kind == 'cat':
            ellipse(d, (ex - 12, ey - 12, ex + 12, ey + 12), (255, 255, 255), dark, 3)
            ellipse(d, (ex - 4, ey - 8, ex + 4, ey + 8), iris, None)
            d.line([(ex, ey - 8), (ex, ey + 8)], fill=dark, width=int(3 * SS))
        elif kind == 'star':
            poly(d, star_pts(ex, ey, 15, 7), accent, dark, 2)
            ellipse(d, (ex - 4, ey - 4, ex + 4, ey + 4), dark, None)
        elif kind == 'heart':
            poly(d, heart_pts(ex, ey, 0.85), accent, dark, 2)
            ellipse(d, (ex - 5, ey - 8, ex + 1, ey - 2), (255, 255, 255), None)
        elif kind == 'spiral':
            ellipse(d, (ex - 14, ey - 14, ex + 14, ey + 14), (255, 255, 255), dark, 3)
            for rr in (10, 6, 2):
                d.arc([(ex - rr) * SS, (ey - rr) * SS, (ex + rr) * SS, (ey + rr) * SS],
                      0, 300, fill=iris, width=int(3 * SS))
        elif kind == 'wink':
            if side < 0:
                ellipse(d, (ex - 13, ey - 15, ex + 13, ey + 15), (255, 255, 255), dark, 3)
                ellipse(d, (ex - 6, ey - 7, ex + 6, ey + 7), iris, dark, 2)
            else:
                d.arc([(ex - 14) * SS, (ey - 10) * SS, (ex + 14) * SS, (ey + 14) * SS],
                      200, 340, fill=dark, width=int(4 * SS))
        elif kind == 'happy':
            d.arc([(ex - 14) * SS, (ey - 6) * SS, (ex + 14) * SS, (ey + 16) * SS],
                  190, 350, fill=dark, width=int(5 * SS))
        elif kind == 'sparkle':
            poly(d, star_pts(ex, ey, 16, 6), (255, 255, 255), dark, 2)
            poly(d, star_pts(ex, ey, 9, 3.5), accent, None)
            ellipse(d, (ex + 7, ey - 11, ex + 11, ey - 7), (255, 255, 255), None)
        elif kind == 'candy':
            ellipse(d, (ex - 13, ey - 13, ex + 13, ey + 13), (255, 255, 255), dark, 3)
            for rr, col in ((9, accent), (5, iris), (2, None)):
                d.arc([(ex - rr) * SS, (ey - rr) * SS, (ex + rr) * SS, (ey + rr) * SS],
                      30, 330, fill=accent if col is None else col, width=int(3 * SS))
            ellipse(d, (ex - 9, ey - 11, ex - 3, ey - 5), (255, 255, 255), None)
        else:  # glow
            ellipse(d, (ex - 14, ey - 14, ex + 14, ey + 14), accent, dark, 2)
            ellipse(d, (ex - 6, ey - 6, ex + 6, ey + 6), (255, 255, 255), None)
    return done(img, w, h)


# ── mouths: 25 styles ───────────────────────────────────────────────────
MOUTH_KINDS = ['smile', 'grin', 'open', 'laugh', 'tongue', 'fangs', 'kiss', 'sad',
               'surprised', 'cat', 'wavy', 'teeth', 'drool', 'mustache', 'whistle',
               'tiny', 'bigopen', 'tongueside', 'squiggle', 'vampire', 'crumbs',
               'bubble', 'grinteeth', 'smirk', 'lips', 'lolli', 'gummy']

# candy mouths appended with their own ids for the same reason as NEW_HATS
NEW_MOUTHS = [('lolli', 9001), ('gummy', 9002)]


def arc(d, box, start, end, fill, width=4):
    d.arc([box[0] * SS, box[1] * SS, box[2] * SS, box[3] * SS], start, end,
          fill=fill, width=int(width * SS))


def chord(d, box, start, end, fill, outline=None, width=4):
    d.chord([box[0] * SS, box[1] * SS, box[2] * SS, box[3] * SS], start, end,
            fill=fill, outline=outline, width=int(width * SS))


def open_mouth(d, box, ink, white, tongue, fangs=0, tongue_amt=1.0):
    ellipse(d, box, ink, ink, 3)
    inset = (box[0] + 3, box[1] + 3, box[2] - 3, box[3] - 3)
    chord(d, inset, 180, 360, white, None)
    if tongue_amt > 0:
        bottom = (inset[0], inset[1] + (inset[3] - inset[1]) * (1.0 - tongue_amt),
                  inset[2], inset[3])
        chord(d, bottom, 0, 180, tongue, None)
    for i in range(fangs):
        s_ = -1 if i % 2 == 0 else 1
        px = (inset[0] + inset[2]) / 2 + s_ * (inset[2] - inset[0]) * 0.22
        poly(d, [(px - 6, inset[1]), (px + 6, inset[1]), (px, inset[1] + 18)], white, None)


def draw_mouth(kind, w=130, h=130, cx=84.0, cy=88.0):
    img = canvas(w, h)
    d = ImageDraw.Draw(img)
    ink = (34, 18, 30)
    lip = (248, 108, 128)
    lip_dark = (196, 62, 86)
    inner = (124, 26, 46)
    tongue = (255, 142, 162)
    white = (255, 255, 255)
    bw = 24  # default half width of the mouth

    if kind == 'smile':
        chord(d, (cx - bw, cy - 20, cx + bw, cy + 24), 20, 160, inner, ink, 4)
        arc(d, (cx - bw, cy - 22, cx + bw, cy + 22), 20, 160, lip, 5)
    elif kind == 'grin':
        open_mouth(d, (cx - 26, cy - 22, cx + 26, cy + 26), ink, white, tongue, 0, 0.45)
    elif kind == 'open':
        ellipse(d, (cx - 18, cy - 20, cx + 18, cy + 22), inner, ink, 4)
        ellipse(d, (cx - 11, cy - 6, cx + 11, cy + 18), tongue, None)
        arc(d, (cx - 18, cy - 20, cx + 18, cy + 22), 200, 340, lip, 4)
    elif kind == 'laugh':
        open_mouth(d, (cx - 24, cy - 24, cx + 24, cy + 26), ink, white, tongue, 0, 0.6)
    elif kind == 'tongue':
        chord(d, (cx - bw, cy - 22, cx + bw, cy + 18), 20, 160, inner, ink, 4)
        ellipse(d, (cx - 9, cy + 4, cx + 9, cy + 30), tongue, ink, 3)
    elif kind == 'fangs':
        open_mouth(d, (cx - 24, cy - 20, cx + 24, cy + 22), ink, white, tongue, 2, 0.3)
    elif kind == 'kiss':
        ellipse(d, (cx - 13, cy - 10, cx + 13, cy + 12), lip, ink, 4)
        d.line([(cx - 12) * SS, cy * SS, (cx + 12) * SS, cy * SS], fill=lip_dark,
               width=int(3 * SS))
    elif kind == 'sad':
        arc(d, (cx - bw, cy + 2, cx + bw, cy + 34), 200, 340, ink, 6)
    elif kind == 'surprised':
        ellipse(d, (cx - 11, cy - 12, cx + 11, cy + 18), inner, white, 5)
        ellipse(d, (cx - 6, cy - 6, cx + 6, cy + 12), (70, 16, 30), None)
    elif kind == 'cat':
        for s in (-1, 1):
            arc(d, (cx + s * 14 - 12, cy - 12, cx + s * 14 + 12, cy + 14),
                0 if s < 0 else 180, 180 if s < 0 else 360, ink, 6)
    elif kind == 'wavy':
        pts = [(cx - 24 + i * 4, cy + 8 * math.sin(i * 0.9)) for i in range(13)]
        d.line([(p[0] * SS, p[1] * SS) for p in pts], fill=lip, width=int(5 * SS), joint='curve')
    elif kind == 'teeth':
        open_mouth(d, (cx - 24, cy - 14, cx + 24, cy + 20), ink, white, tongue, 0, 0.0)
        for i in range(4):
            d.line([(cx - 18 + i * 12) * SS, (cy - 10) * SS, (cx - 18 + i * 12) * SS,
                    (cy + 14) * SS], fill=(196, 202, 214), width=int(3 * SS))
    elif kind == 'drool':
        chord(d, (cx - 20, cy - 18, cx + 20, cy + 16), 20, 160, inner, ink, 4)
        ellipse(d, (cx + 12, cy + 6, cx + 22, cy + 32), (150, 226, 255), ink, 3)
    elif kind == 'mustache':
        for s in (-1, 1):
            ellipse(d, (cx + s * 10 - 16, cy - 10, cx + s * 10 + 16, cy + 10), (74, 50, 42), None)
        ellipse(d, (cx - 10, cy + 6, cx + 10, cy + 22), lip, ink, 3)
    elif kind == 'whistle':
        ellipse(d, (cx - 10, cy - 10, cx + 10, cy + 10), white, ink, 4)
        ellipse(d, (cx - 4, cy - 4, cx + 4, cy + 4), ink, None)
    elif kind == 'tiny':
        ellipse(d, (cx - 7, cy - 6, cx + 7, cy + 8), lip, ink, 3)
    elif kind == 'bigopen':
        open_mouth(d, (cx - 21, cy - 28, cx + 21, cy + 30), ink, white, tongue, 0, 0.7)
    elif kind == 'tongueside':
        chord(d, (cx - 22, cy - 18, cx + 22, cy + 14), 20, 160, inner, ink, 4)
        ellipse(d, (cx + 8, cy + 2, cx + 26, cy + 20), tongue, ink, 3)
    elif kind == 'squiggle':
        pts = [(cx - 18 + i * 4, cy + 7 * math.sin(i * 1.5)) for i in range(11)]
        d.line([(p[0] * SS, p[1] * SS) for p in pts], fill=lip, width=int(5 * SS), joint='curve')
    elif kind == 'vampire':
        open_mouth(d, (cx - 20, cy - 14, cx + 20, cy + 22), ink, white, tongue, 2, 0.55)
    elif kind == 'crumbs':
        open_mouth(d, (cx - 24, cy - 20, cx + 24, cy + 22), ink, white, tongue, 0, 0.35)
        for px, py in [(cx - 14, cy + 8), (cx, cy + 12), (cx + 14, cy + 7)]:
            ellipse(d, (px - 4, py - 4, px + 4, py + 4), (150, 100, 60), None)
    elif kind == 'bubble':
        ellipse(d, (cx - 18, cy - 8, cx + 18, cy + 18), lip, ink, 4)
        ellipse(d, (cx + 16, cy - 22, cx + 34, cy - 6), (196, 240, 255), ink, 3)
    elif kind == 'grinteeth':
        open_mouth(d, (cx - 24, cy - 14, cx + 24, cy + 20), ink, white, tongue, 0, 0.0)
        d.line([(cx - 22) * SS, (cy + 3) * SS, (cx + 22) * SS, (cy + 3) * SS],
               fill=(196, 202, 214), width=int(3 * SS))
    elif kind == 'smirk':
        arc(d, (cx - 22, cy - 14, cx + 20, cy + 16), 15, 110, lip, 6)
    elif kind == 'lolli':
        # mouth around a candy ball on a stick
        d.line([(cx + 6, cy + 26), (cx + 6, cy - 4)], fill=(246, 238, 226), width=int(5 * SS))
        ellipse(d, (cx - 14, cy - 18, cx + 26, cy + 18), (255, 150, 196), ink, 3)
        for rr, col in ((12, (255, 255, 255)), (6, (255, 96, 150))):
            d.arc([(cx + 6 - rr) * SS, (cy - rr) * SS, (cx + 6 + rr) * SS, (cy + rr) * SS],
                  40, 320, fill=col, width=int(3 * SS))
        ellipse(d, (cx - 22, cy - 4, cx + 2, cy + 14), (255, 142, 162), ink, 3)
    elif kind == 'gummy':
        open_mouth(d, (cx - 24, cy - 18, cx + 24, cy + 22), ink, white, tongue, 0, 0.35)
        for i in range(5):
            ellipse(d, (cx - 18 + i * 9 - 4, cy - 12, cx - 18 + i * 9 + 4, cy - 2),
                    (255, 255, 255), None)
    else:  # lips
        ellipse(d, (cx - 18, cy - 6, cx + 18, cy + 20), lip, ink, 4)
        d.line([(cx - 18) * SS, (cy + 7) * SS, (cx + 18) * SS, (cy + 7) * SS],
               fill=lip_dark, width=int(3 * SS))
    return done(img, w, h)


# ── glasses: 17 styles ──────────────────────────────────────────────────
GLASS_KINDS = ['round', 'square', 'sunglasses', 'heart', 'star', '3d', 'monocle',
               'visor', 'pixel', 'cateye', 'aviator', 'sport', 'party', 'gem',
               'laser', 'tech', 'flower', 'lollipop', 'gummy', 'sprinkle']

# candy glasses appended with their own ids for the same reason as NEW_HATS
NEW_GLASSES = [('lollipop', 9001), ('gummy', 9002), ('sprinkle', 9003)]


def draw_glasses(kind, frame_col, lens_col, w=130, h=130, cx=80.0, cy=55.0):
    img = canvas(w, h)
    d = ImageDraw.Draw(img)
    for s in (-1, 1):
        ex = cx + s * 18
        if kind in ('round', 'monocle'):
            if kind == 'monocle' and s > 0:
                continue
            ellipse(d, (ex - 15, cy - 15, ex + 15, cy + 15), lens_col, frame_col, 4)
        elif kind in ('square', 'pixel'):
            rrect(d, (ex - 15, cy - 12, ex + 15, cy + 12), 3 if kind == 'square' else 0,
                  lens_col, frame_col, 4)
        elif kind == 'sunglasses':
            rrect(d, (ex - 16, cy - 12, ex + 16, cy + 10), 6, (34, 30, 44), frame_col, 4)
        elif kind == 'heart':
            poly(d, heart_pts(ex, cy + 2, 0.95), lens_col, frame_col, 3)
        elif kind == 'star':
            poly(d, star_pts(ex, cy, 16, 8), lens_col, frame_col, 3)
        elif kind == '3d':
            ellipse(d, (ex - 15, cy - 13, ex + 15, cy + 13),
                    (230, 60, 70) if s < 0 else (70, 190, 230), frame_col, 4)
        elif kind == 'visor':
            rrect(d, (cx - 40, cy - 13, cx + 40, cy + 11), 10, lens_col, frame_col, 4)
            break
        elif kind == 'cateye':
            poly(d, [(ex - 16, cy + 10), (ex - 10, cy - 12), (ex + 16, cy - 8), (ex + 14, cy + 10)],
                 lens_col, frame_col, 3)
        elif kind == 'aviator':
            poly(d, [(ex - 16, cy - 10), (ex + 16, cy - 10), (ex + 10, cy + 14), (ex - 10, cy + 14)],
                 lens_col, frame_col, 4)
        elif kind == 'sport':
            rrect(d, (ex - 17, cy - 12, ex + 17, cy + 12), 9, lens_col, frame_col, 5)
            d.line([(ex - 12, cy - 4), (ex + 8, cy - 8)], fill=(255, 255, 255), width=int(3 * SS))
        elif kind == 'party':
            ellipse(d, (ex - 15, cy - 15, ex + 15, cy + 15), lens_col, frame_col, 4)
            for i in range(4):
                ang = i * math.pi / 2 + 0.4
                ellipse(d, (ex + math.cos(ang) * 15 - 3, cy + math.sin(ang) * 15 - 3,
                            ex + math.cos(ang) * 15 + 3, cy + math.sin(ang) * 15 + 3),
                        (255, 255, 255), None)
        elif kind == 'gem':
            poly(d, [(ex, cy - 16), (ex + 16, cy - 2), (ex, cy + 15), (ex - 16, cy - 2)],
                 lens_col, frame_col, 3)
        elif kind == 'laser':
            rrect(d, (ex - 16, cy - 8, ex + 16, cy + 8), 8, (40, 40, 60), frame_col, 4)
            ellipse(d, (ex - 5, cy - 5, ex + 5, cy + 5), (255, 70, 120), None)
        elif kind == 'tech':
            rrect(d, (ex - 16, cy - 11, ex + 16, cy + 11), 4, (30, 60, 70), frame_col, 3)
            for i in range(3):
                d.line([(ex - 12 + i * 9, cy - 8), (ex - 12 + i * 9, cy + 8)],
                       fill=shade(frame_col, 1.5), width=int(2 * SS))
        elif kind == 'lollipop':
            for rr, col in ((15, lens_col), (9, frame_col), (4, (255, 255, 255))):
                ellipse(d, (ex - rr, cy - rr, ex + rr, cy + rr), col if rr != 15 else None,
                        frame_col if rr == 15 else None, 4)
                if rr == 15:
                    for r2 in (15, 10, 5):
                        d.arc([(ex - r2) * SS, (cy - r2) * SS, (ex + r2) * SS,
                               (cy + r2) * SS], 20, 320, fill=frame_col, width=int(4 * SS))
        elif kind == 'gummy':
            rrect(d, (ex - 16, cy - 14, ex + 16, cy + 12), 10, lens_col, frame_col, 4)
            for i in range(3):
                ellipse(d, (ex - 12, cy + 10 + i * 2, ex - 12 + 6 + i * 4, cy + 12 + i * 2),
                        lens_col, None)
            d.line([(ex - 10, cy - 8), (ex - 2, cy - 6)], fill=(255, 255, 255),
                   width=int(3 * SS))
        elif kind == 'sprinkle':
            rrect(d, (ex - 16, cy - 11, ex + 16, cy + 11), 4, lens_col, frame_col, 4)
            cols = [(255, 92, 108), (255, 214, 90), (110, 208, 150), (120, 150, 240)]
            for i in range(4):
                px = ex - 11 + i * 7
                d.line([(px * SS, (cy - 6) * SS), ((px + 4) * SS, (cy + 2) * SS)],
                       fill=cols[i], width=int(3 * SS))
        else:  # flower
            ellipse(d, (ex - 14, cy - 14, ex + 14, cy + 14), lens_col, frame_col, 4)
            for i in range(5):
                ang = i * 2 * math.pi / 5
                ellipse(d, (ex + math.cos(ang) * 16 - 5, cy + math.sin(ang) * 16 - 5,
                            ex + math.cos(ang) * 16 + 5, cy + math.sin(ang) * 16 + 5),
                        (255, 190, 220), None)
    if kind != 'visor':
        d.line([(cx - 3, cy - 2), (cx + 3, cy - 2)], fill=frame_col, width=int(4 * SS))
    return done(img, w, h)


# ── food: 34 candies ────────────────────────────────────────────────────
FOOD_KINDS = [
    'candy', 'lollipop', 'truffle', 'apple', 'strawberry', 'cherry', 'orange',
    'grapes', 'banana', 'watermelon', 'blueberry', 'donut', 'cookie', 'cupcake',
    'jelly', 'marshmallow', 'macaron', 'gummy', 'chocolate', 'pie', 'icecream',
    'pretzel', 'popcorn', 'taffy', 'gumdrop', 'honey', 'candycorn', 'swirl',
    'mint', 'waffle', 'peach', 'kiwi', 'pineapple', 'pear',
]


def shine(d, x, y, r):
    ellipse(d, (x - r, y - r, x + r, y + r), (255, 255, 255, 210), None)


def draw_food(kind, color, accent, size=64):
    img = canvas(size, size)
    d = ImageDraw.Draw(img)
    c = size / 2.0
    dark = shade(color, 0.55)
    light = shade(color, 1.35)

    if kind == 'candy':
        ellipse(d, (c - 14, c - 11, c + 14, c + 11), color, dark, 2)
        for s in (-1, 1):
            poly(d, [(c + s * 13, c - 6), (c + s * 24, c - 13), (c + s * 24, c + 13),
                     (c + s * 13, c + 6)], light, dark, 2)
        d.line([(c - 8, c - 11), (c - 4, c + 11)], fill=(255, 255, 255), width=int(3 * SS))
        shine(d, c - 6, c - 5, 3.5)
    elif kind == 'lollipop':
        d.line([(c, c + 6), (c, c + 27)], fill=(240, 232, 220), width=int(4 * SS))
        ellipse(d, (c - 18, c - 20, c + 18, c + 16), color, dark, 2)
        for i in range(3):
            d.arc([(c - 16 + i * 5) * SS, (c - 18 + i * 4) * SS, (c + 16 - i * 5) * SS,
                   (c + 14 - i * 4) * SS], 20, 300, fill=accent, width=int(3 * SS))
        shine(d, c - 8, c - 12, 4)
    elif kind == 'truffle':
        ellipse(d, (c - 16, c - 16, c + 16, c + 16), color, dark, 2)
        rng = random.Random(7)
        for _ in range(12):
            px, py = c + rng.uniform(-12, 12), c + rng.uniform(-12, 12)
            d.line([(px, py), (px + rng.uniform(-3, 3), py + rng.uniform(-3, 3))],
                   fill=accent, width=int(2.4 * SS))
        shine(d, c - 7, c - 8, 4)
    elif kind == 'apple':
        ellipse(d, (c - 15, c - 13, c + 15, c + 17), color, dark, 2)
        d.line([(c, c - 13), (c + 1, c - 24)], fill=(120, 78, 48), width=int(3 * SS))
        ellipse(d, (c + 3, c - 25, c + 15, c - 17), (110, 200, 110), dark, 1)
        shine(d, c - 8, c - 6, 4)
    elif kind == 'strawberry':
        poly(d, [(c, c + 19), (c - 16, c - 6), (c - 8, c - 15), (c + 8, c - 15), (c + 16, c - 6)],
             color, dark, 2)
        ellipse(d, (c - 9, c - 20, c + 9, c - 10), (110, 200, 110), dark, 1)
        rng = random.Random(3)
        for _ in range(7):
            px, py = c + rng.uniform(-10, 10), c + rng.uniform(-8, 12)
            ellipse(d, (px - 1.6, py - 1.6, px + 1.6, py + 1.6), (255, 240, 180), None)
        shine(d, c - 6, c - 2, 3)
    elif kind == 'cherry':
        for s, dy in ((-1, 4), (1, 0)):
            ellipse(d, (c + s * 9 - 9, c + dy - 4, c + s * 9 + 9, c + dy + 14), color, dark, 2)
            shine(d, c + s * 9 - 3, c + dy + 1, 2.6)
        d.line([(c - 9, c + 2), (c + 2, c - 18)], fill=(120, 150, 70), width=int(2.4 * SS))
        d.line([(c + 9, c - 2), (c + 2, c - 18)], fill=(120, 150, 70), width=int(2.4 * SS))
        ellipse(d, (c, c - 24, c + 14, c - 16), (110, 200, 110), dark, 1)
    elif kind == 'orange':
        ellipse(d, (c - 18, c - 18, c + 18, c + 18), color, dark, 2)
        for i in range(6):
            ang = i * math.pi / 3
            d.line([(c, c), (c + math.cos(ang) * 15, c + math.sin(ang) * 15)],
                   fill=light, width=int(2 * SS))
        ellipse(d, (c - 18, c - 18, c + 18, c + 18), None, accent, 2)
        shine(d, c - 7, c - 8, 3.4)
    elif kind == 'grapes':
        for dy, offsets in ((-9, (-8, 0, 8)), (-1, (-12, -4, 4, 12)), (7, (-8, 0, 8)), (14, (-4, 4))):
            for ox in offsets:
                ellipse(d, (c + ox - 6, c + dy - 6, c + ox + 6, c + dy + 6), color, dark, 1)
        d.line([(c, c - 14), (c + 2, c - 24)], fill=(120, 150, 70), width=int(2.4 * SS))
        shine(d, c - 4, c - 12, 2.6)
    elif kind == 'banana':
        d.arc([(c - 20) * SS, (c - 22) * SS, (c + 20) * SS, (c + 22) * SS],
              200, 340, fill=color, width=int(13 * SS))
        d.arc([(c - 20) * SS, (c - 22) * SS, (c + 20) * SS, (c + 22) * SS],
              200, 340, fill=light, width=int(5 * SS))
    elif kind == 'watermelon':
        d.pieslice([(c - 20) * SS, (c - 20) * SS, (c + 20) * SS, (c + 20) * SS],
                   180, 360, fill=color, outline=dark, width=int(2 * SS))
        d.pieslice([(c - 15) * SS, (c - 15) * SS, (c + 15) * SS, (c + 15) * SS],
                   180, 360, fill=(255, 240, 240), outline=(110, 200, 110), width=int(3 * SS))
        rng = random.Random(11)
        for _ in range(6):
            px, py = c + rng.uniform(-11, 11), c + rng.uniform(-2, 13)
            ellipse(d, (px - 1.8, py - 2.4, px + 1.8, py + 2.4), (40, 30, 40), None)
    elif kind == 'blueberry':
        ellipse(d, (c - 15, c - 15, c + 15, c + 15), color, dark, 2)
        poly(d, star_pts(c, c - 2, 7, 3.4), shade(color, 0.7), dark, 1)
        shine(d, c - 7, c - 8, 3)
    elif kind == 'donut':
        ellipse(d, (c - 19, c - 19, c + 19, c + 19), (238, 196, 138), dark, 2)
        ellipse(d, (c - 17, c - 17, c + 17, c + 17), color, None)
        rng = random.Random(5)
        for _ in range(14):
            ang = rng.uniform(0, 2 * math.pi)
            rad = rng.uniform(9, 16)
            px, py = c + math.cos(ang) * rad, c + math.sin(ang) * rad
            d.line([(px, py), (px + rng.uniform(-2.5, 2.5), py + rng.uniform(-2.5, 2.5))],
                   fill=rng.choice([(255, 255, 255), (255, 230, 120), (120, 220, 255)]),
                   width=int(2.4 * SS))
        ellipse(d, (c - 7, c - 7, c + 7, c + 7), (0, 0, 0, 0), None)
    elif kind == 'cookie':
        ellipse(d, (c - 18, c - 18, c + 18, c + 18), color, dark, 2)
        rng = random.Random(9)
        for _ in range(6):
            px, py = c + rng.uniform(-11, 11), c + rng.uniform(-11, 11)
            ellipse(d, (px - 3, py - 3, px + 3, py + 3), (90, 56, 40), None)
        shine(d, c - 7, c - 8, 3)
    elif kind == 'cupcake':
        poly(d, [(c - 13, c + 2), (c + 13, c + 2), (c + 10, c + 19), (c - 10, c + 19)],
             (240, 200, 150), dark, 2)
        for i in range(3):
            ellipse(d, (c - 16 + i * 2, c - 16 + i * 6, c + 16 - i * 2, c + 6 + i * 6),
                    color if i == 0 else light, dark, 2)
        ellipse(d, (c - 4, c - 22, c + 4, c - 14), (255, 90, 120), None)
    elif kind == 'jelly':
        rrect(d, (c - 15, c - 12, c + 15, c + 15), 8, color, dark, 2)
        rrect(d, (c - 10, c - 8, c + 2, c - 2), 4, (255, 255, 255), None)
    elif kind == 'marshmallow':
        rrect(d, (c - 15, c - 14, c + 15, c + 14), 10, color, dark, 2)
        rrect(d, (c - 11, c - 10, c + 11, c + 10), 8, light, None)
    elif kind == 'macaron':
        ellipse(d, (c - 18, c - 16, c + 18, c + 2), color, dark, 2)
        ellipse(d, (c - 18, c - 2, c + 18, c + 16), light, dark, 2)
        rrect(d, (c - 17, c - 4, c + 17, c + 3), 3, accent, None)
    elif kind == 'gummy':
        ellipse(d, (c - 15, c - 20, c + 15, c + 2), color, dark, 2)
        ellipse(d, (c - 13, c - 4, c + 13, c + 17), color, dark, 2)
        for s in (-1, 1):
            ellipse(d, (c + s * 12 - 5, c - 22, c + s * 12 + 5, c - 8), color, dark, 2)
        shine(d, c - 5, c - 10, 3)
    elif kind == 'chocolate':
        rrect(d, (c - 17, c - 14, c + 17, c + 15), 3, color, dark, 2)
        for i in range(2):
            for j in range(2):
                rrect(d, (c - 14 + i * 15, c - 11 + j * 14, c - 1 + i * 15, c + 1 + j * 14),
                      2, light, None)
    elif kind == 'pie':
        poly(d, [(c, c - 16), (c + 18, c + 12), (c - 18, c + 12)], (238, 190, 130), dark, 2)
        poly(d, [(c, c - 8), (c + 10, c + 12), (c - 10, c + 12)], color, None)
    elif kind == 'icecream':
        poly(d, [(c - 10, c), (c + 10, c), (c, c + 20)], (232, 190, 140), dark, 2)
        ellipse(d, (c - 13, c - 16, c + 13, c + 4), color, dark, 2)
        ellipse(d, (c - 8, c - 22, c + 8, c - 6), light, None)
    elif kind == 'pretzel':
        d.arc([(c - 17) * SS, (c - 17) * SS, (c + 17) * SS, (c + 17) * SS],
              200, 340, fill=color, width=int(9 * SS))
        d.arc([(c - 15) * SS, (c - 4) * SS, (c + 15) * SS, (c + 22) * SS],
              30, 150, fill=color, width=int(9 * SS))
    elif kind == 'popcorn':
        for px, py in ((-9, 4), (0, -6), (9, 4), (-5, 10), (5, 10)):
            ellipse(d, (c + px - 7, c + py - 7, c + px + 7, c + py + 7),
                    (255, 244, 214) if (px + py) % 2 else (255, 232, 180), dark, 1)
    elif kind == 'taffy':
        rrect(d, (c - 16, c - 9, c + 16, c + 9), 8, color, dark, 2)
        for i in range(3):
            d.line([(c - 10 + i * 10, c - 9), (c - 10 + i * 10, c + 9)], fill=light,
                   width=int(3 * SS))
    elif kind == 'gumdrop':
        poly(d, [(c, c - 17), (c + 5, c - 5), (c + 17, c - 5), (c + 8, c + 3), (c + 12, c + 15),
                 (c, c + 8), (c - 12, c + 15), (c - 8, c + 3), (c - 17, c - 5), (c - 5, c - 5)],
             color, dark, 2)
        shine(d, c - 5, c - 6, 3)
    elif kind == 'honey':
        rrect(d, (c - 14, c - 10, c + 14, c + 16), 6, color, dark, 2)
        rrect(d, (c - 15, c - 14, c + 15, c - 6), 4, accent, dark, 2)
        ellipse(d, (c - 4, c + 2, c + 4, c + 10), (255, 255, 255), None)
    elif kind == 'candycorn':
        poly(d, [(c, c - 18), (c + 15, c + 14), (c - 15, c + 14)], color, dark, 2)
        poly(d, [(c - 6, c + 2), (c + 6, c + 2), (c + 10, c + 13), (c - 10, c + 13)], accent, None)
    elif kind == 'swirl':
        ellipse(d, (c - 18, c - 18, c + 18, c + 18), color, dark, 2)
        for i in range(2):
            d.arc([(c - 13 + i * 5) * SS, (c - 13 + i * 5) * SS, (c + 13 - i * 5) * SS,
                   (c + 13 - i * 5) * SS], 40, 320, fill=accent, width=int(4 * SS))
        shine(d, c - 7, c - 8, 3)
    elif kind == 'mint':
        ellipse(d, (c - 18, c - 12, c + 18, c + 12), (245, 250, 252), dark, 2)
        for i in range(3):
            d.arc([(c - 14 + i * 6) * SS, (c - 9) * SS, (c + 14 - i * 6) * SS, (c + 9) * SS],
                  200, 340, fill=color, width=int(3 * SS))
    elif kind == 'waffle':
        ellipse(d, (c - 18, c - 18, c + 18, c + 18), color, dark, 2)
        for i in range(-2, 3):
            d.line([(c + i * 7 - 10, c - 14), (c + i * 7 + 10, c + 14)], fill=dark,
                   width=int(2 * SS))
            d.line([(c + i * 7 - 10, c + 14), (c + i * 7 + 10, c - 14)], fill=dark,
                   width=int(2 * SS))
    elif kind == 'peach':
        ellipse(d, (c - 16, c - 16, c + 16, c + 16), color, dark, 2)
        d.arc([(c - 4) * SS, (c - 16) * SS, (c + 4) * SS, (c + 16) * SS], 90, 270,
              fill=dark, width=int(2 * SS))
        ellipse(d, (c + 2, c - 24, c + 14, c - 16), (110, 200, 110), dark, 1)
        shine(d, c - 7, c - 7, 3.4)
    elif kind == 'kiwi':
        ellipse(d, (c - 18, c - 14, c + 18, c + 14), color, dark, 2)
        ellipse(d, (c - 12, c - 9, c + 12, c + 9), (200, 240, 160), None)
        for i in range(8):
            ang = i * math.pi / 4
            d.line([(c, c), (c + math.cos(ang) * 9, c + math.sin(ang) * 9)],
                   fill=(60, 70, 40), width=int(1.6 * SS))
    elif kind == 'pineapple':
        ellipse(d, (c - 13, c - 8, c + 13, c + 18), color, dark, 2)
        for i in range(-1, 2):
            d.line([(c + i * 7 - 4, c - 8), (c + i * 7 + 4, c + 18)], fill=dark,
                   width=int(1.6 * SS))
        for s in (-1, 1):
            poly(d, [(c, c - 8), (c + s * 12, c - 24), (c + s * 4, c - 10)], (110, 200, 110), dark, 1)
    else:  # pear
        ellipse(d, (c - 14, c - 2, c + 14, c + 18), color, dark, 2)
        ellipse(d, (c - 9, c - 16, c + 9, c + 4), light, dark, 2)
        d.line([(c, c - 16), (c, c - 24)], fill=(120, 78, 48), width=int(2.6 * SS))
        shine(d, c - 6, c + 2, 3)
    return done(img, size, size)


# ── packing + main ──────────────────────────────────────────────────────
def crop_sprite(img):
    bbox = img.getbbox()
    if bbox is None:
        return img, (0, 0)
    return img.crop(bbox), (bbox[0], bbox[1])


def pack(items, name, max_w=2048, pad=4):
    """Shelf-pack, widening the atlas until the height fits a safe GPU limit."""
    area = 0
    for it in items:
        bbox = it['img'].getbbox() or (0, 0, 1, 1)
        area += (bbox[2] - bbox[0] + pad) * (bbox[3] - bbox[1] + pad)
    width = max_w
    while True:
        atlas, frames = _pack(items, name, width, pad)
        if atlas.height <= 3000 or width >= 4096:
            return atlas, frames
        width = min(4096, int(width * 1.35))


def _pack(items, name, max_w=2048, pad=4):
    """Shelf-pack cropped sprites; returns (atlas image, frames dict)."""
    placed = []
    for it in items:
        img, off = crop_sprite(it['img'])
        placed.append((it, img, off))
    placed.sort(key=lambda t: -t[1].height)

    x = y = row_h = 0
    width = 0
    pos = []
    for it, img, off in placed:
        if x + img.width + pad > max_w and x > 0:
            x = 0
            y += row_h + pad
            row_h = 0
        pos.append((it, img, off, x, y))
        x += img.width + pad
        width = max(width, x)
        row_h = max(row_h, img.height)

    atlas = Image.new('RGBA', (int(width), int(y + row_h + pad)), (0, 0, 0, 0))
    frames = {}
    for it, img, off, px_, py_ in pos:
        atlas.paste(img, (px_, py_), img)
        f = {'0': name, '1': px_, '2': py_, '3': img.width, '4': img.height}
        if it.get('head') is not None:
            # Accessory frames: (5, 6) is the pixel offset the client subtracts
            # to put the head anchor at the worm's head, and (7, 8) is the box
            # that gets scaled to one head. Sprites are cropped before packing,
            # so the offset is the anchor inside the cropped image (using the
            # uncropped cell half-size instead pushed every accessory left and
            # down by the crop margin). The box is the sprite itself times a
            # per-type zoom, so the art fills the head instead of floating at
            # the middle of an empty 130px cell.
            hx, hy = it['head']
            hx -= off[0]
            hy -= off[1]
            box = (max(img.width, img.height) if it.get('fit') else REF) * it.get('zoom', 1.0)
            f['5'] = round(hx, 2)
            f['6'] = round(
                (REF * 0.5 + img.height * 0.5 - hy) * (box / REF)
                - it.get('lift', 0.0) * box,
                2,
            )
            f['7'] = int(round(box))
            f['8'] = int(round(box))
        if it.get('ref') is not None:
            f['7'] = it['ref']
            f['8'] = it['ref']
        frames[it['name']] = f
    return atlas, frames


def build_skins():
    items, variants = [], []
    patterns = 15
    slices = 4
    for pat in range(patterns):
        for hue in range(len(HUES)):
            names = []
            color = HUES[(pat * 5 + hue) % len(HUES)]
            accent = ACCENTS[(pat + hue) % len(ACCENTS)]
            for s in range(slices):
                nm = 'wds_%d_%d_%d' % (pat, hue, s)
                items.append({'name': nm, 'img': skin_sprite(pat, color, s, slices, seed=pat * 31 + hue)})
                names.append(nm)
            variants.append({'slices': names, 'glow': (accent[0] << 16) | (accent[1] << 8) | accent[2]})
    return items, variants


def build_hats():
    items, order, new = [], [], []
    i = 0
    for shape in HAT_SHAPES:
        if shape in dict(NEW_HATS):
            continue
        for k in range(20):
            main = HUES[(HAT_SHAPES.index(shape) * 3 + k * 7) % len(HUES)]
            accent = ACCENTS[(HAT_SHAPES.index(shape) + k * 5) % len(ACCENTS)]
            nm = 'wdh_%d' % i
            items.append({'name': nm, 'img': draw_hat(shape, main, accent), 'head': (65, 120), 'fit': True, 'zoom': 1.15, 'lift': 0.12})
            order.append(nm)
            i += 1
    seen = {}
    for kind, nid in NEW_HATS:
        j = seen.get(kind, 0)
        seen[kind] = j + 1
        main = HUES[(j * 6 + len(kind)) % len(HUES)]
        accent = ACCENTS[(j * 3 + 2) % len(ACCENTS)]
        nm = 'wdh_%d' % i
        items.append({'name': nm, 'img': draw_hat(kind, main, accent), 'head': (65, 120), 'fit': True, 'zoom': 1.15, 'lift': 0.12})
        order.append(nm)
        new.append({'id': nid, 'sprite': nm})
        i += 1
    return items, order, new


def build_eyes():
    items, order, new = [], [], []
    i = 0
    iris_colors = [(38, 34, 46), (92, 60, 40), (60, 110, 200), (60, 160, 120), (150, 90, 200)]
    for kind in EYE_KINDS:
        if kind in dict(NEW_EYES):
            continue
        for ic in iris_colors:
            nm = 'wde_%d' % i
            accent = ACCENTS[i % len(ACCENTS)]
            items.append({'name': nm, 'img': draw_eyes(kind, ic, accent), 'head': (65, 65)})
            order.append(nm)
            i += 1
    for kind, nid in NEW_EYES:
        nm = 'wde_%d' % i
        accent = ACCENTS[(i * 3) % len(ACCENTS)]
        items.append({'name': nm, 'img': draw_eyes(kind, (60, 110, 200), accent), 'head': (65, 65)})
        order.append(nm)
        new.append({'id': nid, 'sprite': nm})
        i += 1
    return items, order, new


def build_mouths():
    items, order, new = [], [], []
    for i, kind in enumerate(MOUTH_KINDS):
        nm = 'wdm_%d' % i
        items.append({'name': nm, 'img': draw_mouth(kind), 'head': (65, 65)})
        order.append(nm)
    for kind, nid in NEW_MOUTHS:
        nm = 'wdm_%d' % len(order)
        items.append({'name': nm, 'img': draw_mouth(kind), 'head': (65, 65)})
        order.append(nm)
        new.append({'id': nid, 'sprite': nm})
    return items, order, new


def build_glasses():
    items, order, new = [], [], []
    cols = [(40, 40, 48), (240, 200, 90), (250, 120, 160), (110, 200, 240), (150, 110, 220)]
    lens = [(150, 220, 250, 150), (255, 240, 200, 150), (255, 210, 230, 150), (40, 44, 60, 220)]
    for i, kind in enumerate(GLASS_KINDS):
        if kind in dict(NEW_GLASSES):
            continue
        nm = 'wdg_%d' % i
        img = draw_glasses(kind, cols[i % len(cols)], lens[i % len(lens)])
        items.append({'name': nm, 'img': img, 'head': (65, 65)})
        order.append(nm)
    for kind, nid in NEW_GLASSES:
        nm = 'wdg_%d' % len(order)
        img = draw_glasses(kind, cols[len(order) % len(cols)], lens[len(order) % len(lens)])
        items.append({'name': nm, 'img': img, 'head': (65, 65)})
        order.append(nm)
        new.append({'id': nid, 'sprite': nm})
    return items, order, new


FOOD_COLORS = {
    'candy': (255, 92, 120), 'lollipop': (255, 140, 180), 'truffle': (112, 68, 46),
    'apple': (230, 60, 60), 'strawberry': (240, 70, 90), 'cherry': (208, 40, 60),
    'orange': (250, 160, 50), 'grapes': (150, 90, 200), 'banana': (255, 220, 90),
    'watermelon': (84, 184, 94), 'blueberry': (92, 120, 220), 'donut': (255, 160, 190),
    'cookie': (200, 150, 90), 'cupcake': (255, 170, 200), 'jelly': (230, 70, 90),
    'marshmallow': (250, 250, 252), 'macaron': (200, 160, 235), 'gummy': (240, 80, 90),
    'chocolate': (120, 72, 48), 'pie': (250, 170, 90), 'icecream': (255, 180, 200),
    'pretzel': (190, 130, 70), 'popcorn': (255, 238, 190), 'taffy': (110, 220, 220),
    'gumdrop': (170, 120, 240), 'honey': (245, 190, 80), 'candycorn': (255, 200, 70),
    'swirl': (120, 215, 225), 'mint': (236, 250, 250), 'waffle': (230, 180, 90),
    'peach': (255, 170, 140), 'kiwi': (140, 200, 90), 'pineapple': (250, 210, 90),
    'pear': (170, 215, 110),
}


def build_food():
    items, order = [], []
    for i, kind in enumerate(FOOD_KINDS):
        nm = 'wdf_%d' % i
        color = FOOD_COLORS.get(kind, (255, 120, 160))
        accent = ACCENTS[i % len(ACCENTS)]
        items.append({'name': nm, 'img': draw_food(kind, color, accent), 'ref': 40})
        order.append(nm)
    # soft white glow used behind every candy
    glow = canvas(64, 64)
    dg = ImageDraw.Draw(glow)
    for r in range(30, 0, -3):
        a = int(150 * (1 - r / 32.0) ** 1.6)
        ellipse(dg, (32 - r, 32 - r, 32 + r, 32 + r), (255, 255, 255, a), None)
    items.append({'name': 'wdf_glow', 'img': done(glow, 64, 64)})
    return items, order


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    meta = {'atlases': {}, 'frames': {}, 'orders': {}}

    skins_items, skin_variants = build_skins()
    hats_items, hat_order, new_hats = build_hats()
    eyes_items, eye_order, new_eyes = build_eyes()
    mouths_items, mouth_order, new_mouths = build_mouths()
    glasses_items, glass_order, new_glasses = build_glasses()
    food_items, food_order = build_food()

    for name, items, fname, maxw, chunk in [
        ('wd_skins', skins_items, 'skins.webp', 2048, 1200),
        ('wd_hats', hats_items, 'hats.webp', 2048, 140),
        ('wd_eyes', eyes_items, 'eyes.webp', 1024, 60),
        ('wd_mouths', mouths_items, 'mouths.webp', 1024, 25),
        ('wd_glasses', glasses_items, 'glasses.webp', 1024, 17),
        ('wd_food', food_items, 'food.webp', 1024, 35),
    ]:
        for k in range(0, len(items), chunk):
            part = items[k:k + chunk]
            img_name = name if k == 0 else '%s%d' % (name, k // chunk)
            file_name = fname if k == 0 else fname.replace('.webp', '%d.webp' % (k // chunk))
            atlas, frames = pack(part, img_name, max_w=maxw)
            path = os.path.join(OUT_DIR, file_name)
            atlas.save(path, 'WEBP', quality=92, method=6)
            meta['atlases'][img_name] = '/images/wd/' + file_name
            meta['frames'].update(frames)
            print('%-10s %-12s %s  %d sprites  %.0f KB' % (img_name, file_name, atlas.size,
                                                           len(frames), os.path.getsize(path) / 1024))

    meta['skinVariants'] = skin_variants
    meta['newAccessories'] = {
        'hats': new_hats, 'eyes': new_eyes, 'mouths': new_mouths, 'glasses': new_glasses,
    }
    meta['orders'] = {
        'hats': hat_order, 'eyes': eye_order, 'mouths': mouth_order,
        'glasses': glass_order, 'food': food_order,
    }
    with open(os.path.join(os.path.dirname(__file__), 'frames.json'), 'w') as fh:
        json.dump(meta, fh)
    print('frames.json written')


if __name__ == '__main__':
    main()
