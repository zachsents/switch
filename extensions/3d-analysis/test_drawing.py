"""cadpy test_drawing.py: a drawing sheet's crowded dimension words slide without tripping on the other lines, and
units "in" shows inches with mm beside them while expect stays in mm. Skipped without the geometry packages (the plain
python3 of bun run check)."""
import os
import sys
import tempfile
import types

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
try:
    import matplotlib  # noqa: F401
    import shapely  # noqa: F401
    import trimesh
except ImportError:
    print("skipped: no trimesh, shapely or matplotlib")
    sys.exit(0)

import drawing  # noqa: E402

# Words that don't fit between their arrows (so their line has a run out to them) and sit on other words: they slide,
# and the run is dropped from among lines whose points are arrays of other shapes.
P = drawing.Sheet()
P.line([[0, 40], [5, 41], [10, 40]], role="edge")
P.line([[0, 0], [4, 0]], role="dim", owner=("dim", 0))
P.line([[4, 0], [12, 0]], role="dim", owner=("dim", 0))
t = P.text(5, 0.5, "12.00", 7, role="dim", owner=("dim", 0))
P.text(5, 0.5, "other", 7)
drawing.View.slide_crowded_words(types.SimpleNamespace(solid=None), P)
assert t["x"] != 5, "the crowded words should have slid"

with tempfile.TemporaryDirectory() as d:
    stl = os.path.join(d, "plate.stl")
    trimesh.creation.box(extents=(50.8, 25.4, 5)).export(stl)
    job = {"parts": [{"path": stl, "name": "plate"}], "pdf": os.path.join(d, "a.pdf"), "date": "today",
           "views": [{"look": "top", "dims": [
               {"from": [-25.4, -12.7], "to": [25.4, -12.7], "text": "{} wide", "expect": 50.8},
               {"from": [-25.4, -12.7], "to": [-25.4, 12.7], "expect": 30}]}]}
    titles = []
    frame = drawing.frame_parts

    def spy(*a):
        P, area = frame(*a)
        titles.append(" ".join(x["s"] for x in P.texts if x["role"] == "block"))
        return P, area

    drawing.frame_parts = spy
    for units, texts, title in ((None, ["50.80 wide", "25.40"], "Units mm · scale"),
                                ("in", ["2.000 [50.80] wide", "1.000 [25.40]"], "Inches, [mm] in brackets · scale")):
        out = drawing.op_drawing({**job, "units": units})
        got = [x["text"] for x in out["views"][0]["dims"]]
        assert got == texts, got
        assert title in titles[-1], titles[-1]
        assert len(out["warnings"]) == 1 and "measures 25.400" in out["warnings"][0], out["warnings"]
    try:
        drawing.op_drawing({**job, "units": "cm"})
    except ValueError as e:
        assert "units" in str(e)
    else:
        raise AssertionError("units cm should be refused")
print("ok: drawing sheet")
