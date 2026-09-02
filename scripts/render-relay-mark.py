# /// script
# requires-python = ">=3.10"
# dependencies = ["pillow"]
# ///
"""Render the Relay mark to half-block ASCII for the installer splash.

The splash art in install.sh is generated, not drawn by hand — regenerate it from
the brand asset rather than editing the escape sequences in place:

  uv run scripts/render-relay-mark.py path/to/relay-logo.png 32 6

Two pixel rows per character via the half-block glyphs. 32 columns because that is
the width the splash reserves for the mark and the minimum terminal width at which
it draws one at all; 6 rows because the mark is roughly 3:1 and that keeps it in
proportion. Pad each emitted line to 32 before pasting: the caller draws the
particle field at a fixed offset either side, so a short line pulls the frame in.
"""
import sys
from PIL import Image

src, cols, rows = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
im = Image.open(src).convert("RGBA")
# Flatten onto white so the dark logo reads as "ink".
bg = Image.new("RGBA", im.size, (255, 255, 255, 255))
im = Image.alpha_composite(bg, im).convert("L")
im = im.resize((cols, rows * 2), Image.LANCZOS)
px = im.load()
INK = 140  # darker than this counts as part of the mark
out = []
for r in range(rows):
    line = ""
    for c in range(cols):
        top = px[c, r * 2] < INK
        bot = px[c, r * 2 + 1] < INK
        line += "█" if top and bot else "▀" if top else "▄" if bot else " "
    out.append(line.rstrip())
print("\n".join(out))
