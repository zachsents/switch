"""Tests for the check's trapped-support warning (bambu.py's trapped_supports), on plates built here as G-code layers.
Needs numpy, scipy and Pillow, as bambu.py runs:
  cd lib && uv run --with numpy --with scipy --with pillow python -m unittest test_trapped
"""

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import bambu  # noqa: E402

try:
    import numpy, scipy, PIL  # noqa: E401, F401
    HAVE = True
except ImportError:  # the stdlib-only run of test_bambu (library.test.ts runs this one with them)
    HAVE = False

W = 0.42
H = 0.2


def loop(x0, y0, x1, y1, feature="Outer wall"):
    return (feature, W, 1, [(x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0)])


def walls(x0, y0, x1, y1, thick=2.0):
    """Concentric loops filling a wall `thick` mm in from the rectangle."""
    out, d = [], W / 2
    while d < thick:
        out.append(loop(x0 + d, y0 + d, x1 - d, y1 - d, "Outer wall" if d < W else "Inner wall"))
        d += W
    return out


def fill(x0, y0, x1, y1, feature="Internal solid infill", step=W, hole=None):
    """Lines across a rectangle every `step` mm, skipping a square hole (cx, cy, half side)."""
    out, y = [], y0 + step / 2
    while y < y1:
        if hole and abs(y - hole[1]) < hole[2]:
            out += [(feature, W, 1, [(x0, y), (hole[0] - hole[2], y)]), (feature, W, 1, [(hole[0] + hole[2], y), (x1, y)])]
        else:
            out.append((feature, W, 1, [(x0, y), (x1, y)]))
        y += step
    return out


def support(x0, y0, x1, y1, step=2.0):
    return fill(x0, y0, x1, y1, "Support", step) + [loop(x0, y0, x1, y1, "Support")]


def plate(layer_fn, top):
    layers, z = [], H
    while z <= top + 1e-9:
        layers.append({"z": round(z, 3), "height": H, "strokes": layer_fn(z)})
        z += H
    return layers


def bottle(mouth):
    """A 30 mm box, 2 mm walls, solid floor, solid roof at 28-30 mm with a square mouth `mouth` mm wide in its middle,
    and support filling the inside from the floor up to the roof."""
    def at(z):
        s = walls(0, 0, 30, 30)
        if z <= 2:
            s += fill(2, 2, 28, 28)
        elif z > 28:
            s += fill(2, 2, 28, 28, hole=(15, 15, mouth / 2))
        elif z <= 27.6:
            s += support(4, 4, 26, 26)
        return s
    return plate(at, 30)


def shelf():
    """An L: a 10 x 30 mm column 30 mm tall with a 20 mm shelf sticking out of it at the top (z 26-30), and support under
    the shelf from the bed: an open overhang."""
    def at(z):
        s = walls(0, 0, 10, 30) + fill(2, 2, 8, 28, "Sparse infill", step=2.5)
        if z > 26:
            s += walls(10, 0, 30, 30) + fill(10, 2, 28, 28)
        elif z <= 25.6:
            s += support(12, 2, 28, 28)
        return s
    return plate(at, 30)


def cup_without_support():
    def at(z):
        return walls(0, 0, 30, 30) + (fill(2, 2, 28, 28) if z <= 2 else [])
    return plate(at, 30)


@unittest.skipUnless(HAVE, "needs numpy, scipy and Pillow")
class Synthetic(unittest.TestCase):
    def test_support_sealed_in_a_bottle_warns(self):
        found, _ = bambu.trapped_supports(bottle(mouth=2))
        self.assertEqual(len(found), 1, found)
        f = found[0]
        self.assertGreater(f["mm3"], 1000)
        self.assertLess(f["box"][0], 6)
        self.assertGreater(f["box"][2], 24)

    def test_support_in_a_wide_mouthed_cup_comes_out(self):
        self.assertEqual(bambu.trapped_supports(bottle(mouth=18))[0], [])

    def test_an_open_overhang_is_clean(self):
        self.assertEqual(bambu.trapped_supports(shelf())[0], [])

    def test_no_support_nothing_to_find(self):
        self.assertEqual(bambu.trapped_supports(cup_without_support()), ([], None))

    def test_a_room_behind_a_window_is_heavy_though_not_trapped(self):
        burden = {}
        self.assertEqual(bambu.trapped_supports(bottle(mouth=10), None, burden)[0], [])
        self.assertGreater(burden["inside_mm3"], bambu.TRAP_HEAVY_MM3)
        self.assertGreater(burden["inside_share"], 0.8)
        self.assertTrue(burden["bands"])

    def test_an_open_overhang_is_not_heavy(self):
        burden = {}
        bambu.trapped_supports(shelf(), None, burden)
        self.assertLess(burden["inside_mm3"], bambu.TRAP_HEAVY_MM3)

    def test_the_picture_is_drawn(self):
        found, grid = bambu.trapped_supports(bottle(mouth=2), {1: "bottle"})
        self.assertEqual(found[0]["objects"], ["bottle"])
        with tempfile.TemporaryDirectory() as tmp:
            out = bambu.draw_trapped(found, grid, Path(tmp) / "t.png", "bottle.gcode.3mf")
            self.assertGreater(out.stat().st_size, 1000)


if __name__ == "__main__":
    unittest.main()
