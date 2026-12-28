# Builds src/assets/hidden-digits.ttf: a font with ten glyphs, the digits 0 to 9, each drawn as the same filled dot.
# "Hide figures" puts it first in the app's font lists for the digits only (index.css, unicode-range U+30-39), so every
# number on a page reads as dots while the text around it stays; nothing the app holds, exports or copies is changed.
# Run with fontTools installed:  python3 scripts/hidden-digits-font.py
import math
import os
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

UPM = 1000
ADVANCE = 600  # a digit's width in the app's two fonts, near enough that columns keep their shape
RADIUS = 170
CENTRE = (ADVANCE // 2, 360)

def dot():
    pen = TTGlyphPen(None)
    # a circle as eight quadratic curves (on-curve points at the compass points, off-curve at the corners of the octagon)
    k = RADIUS * math.tan(math.pi / 8)
    cx, cy = CENTRE
    pts = []
    for i in range(8):
        a = i * math.pi / 4
        on = (cx + RADIUS * math.cos(a), cy + RADIUS * math.sin(a))
        b = a + math.pi / 8
        off = (cx + (RADIUS / math.cos(math.pi / 8)) * math.cos(b), cy + (RADIUS / math.cos(math.pi / 8)) * math.sin(b))
        pts.append((on, off))
    pen.moveTo(tuple(round(v) for v in pts[0][0]))
    for i in range(8):
        nxt = pts[(i + 1) % 8][0]
        pen.qCurveTo(tuple(round(v) for v in pts[i][1]), tuple(round(v) for v in nxt))
    pen.closePath()
    return pen.glyph()

def empty():
    return TTGlyphPen(None).glyph()

names = [".notdef"] + [f"digit{i}" for i in range(10)]
fb = FontBuilder(UPM, isTTF=True)
fb.setupGlyphOrder(names)
fb.setupCharacterMap({0x30 + i: f"digit{i}" for i in range(10)})
fb.setupGlyf({n: (empty() if n == ".notdef" else dot()) for n in names})
fb.setupHorizontalMetrics({n: (ADVANCE, CENTRE[0] - RADIUS if n != ".notdef" else 0) for n in names})
fb.setupHorizontalHeader(ascent=800, descent=-200)
fb.setupNameTable({"familyName": "Hidden Digits", "styleName": "Regular"})
fb.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200)
fb.setupPost()
out = os.path.join(os.path.dirname(__file__), "..", "src", "assets", "hidden-digits.ttf")
fb.save(out)
print("wrote", os.path.normpath(out), os.path.getsize(out), "bytes")
