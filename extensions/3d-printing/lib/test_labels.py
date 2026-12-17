"""Every multi-object plate sliced here carries what skipping an object mid-print needs: the G-code labels each object
(M624 around it) under the identify_id slice_info.config lists, label_object_enabled, and the pick image the printer's
and Studio's skip views draw from. Slices with the real Bambu Studio CLI, so it runs only where Studio is installed:
  cd lib && uv run --with numpy --with scipy --with pillow python -m unittest test_labels
"""

import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import bambu  # noqa: E402

try:
    import numpy, scipy, PIL  # noqa: E401, F401
    HAVE = True
except ImportError:  # the stdlib-only run of test_bambu (library.test.ts runs this one with them)
    HAVE = False


def cube(path: Path, size: float) -> None:
    """An ASCII STL cube of `size` mm, sitting on z 0, its facets wound outward."""
    s = size
    v = [(0, 0, 0), (s, 0, 0), (s, s, 0), (0, s, 0), (0, 0, s), (s, 0, s), (s, s, s), (0, s, s)]
    faces = [((0, 2, 1), (0, 0, -1)), ((0, 3, 2), (0, 0, -1)), ((4, 5, 6), (0, 0, 1)), ((4, 6, 7), (0, 0, 1)),
             ((0, 1, 5), (0, -1, 0)), ((0, 5, 4), (0, -1, 0)), ((1, 2, 6), (1, 0, 0)), ((1, 6, 5), (1, 0, 0)),
             ((2, 3, 7), (0, 1, 0)), ((2, 7, 6), (0, 1, 0)), ((3, 0, 4), (-1, 0, 0)), ((3, 4, 7), (-1, 0, 0))]
    lines = ["solid cube"]
    for tri, n in faces:
        lines += [f"  facet normal {n[0]} {n[1]} {n[2]}", "    outer loop", *(f"      vertex {v[i][0]} {v[i][1]} {v[i][2]}" for i in tri),
                  "    endloop", "  endfacet"]
    path.write_text("\n".join([*lines, "endsolid cube", ""]))


@unittest.skipUnless(HAVE and bambu.STUDIO.exists() and shutil.which("uv"), "needs Bambu Studio, uv, numpy, scipy and Pillow")
class SlicedPlateLabels(unittest.TestCase):
    def test_a_multi_object_plate_labels_each_object(self):
        with tempfile.TemporaryDirectory() as d:
            work = Path(d)
            cube(work / "a.stl", 10)
            cube(work / "b.stl", 12)
            out = work / "plate.gcode.3mf"
            run = subprocess.run(["uv", "run", "--quiet", "--script", str(Path(bambu.__file__)), "slice", str(out),
                                  str(work / "a.stl"), str(work / "b.stl:2")],
                                 capture_output=True, text=True, timeout=900, env={**os.environ, "PRINTERS_WORK": str(work / "cache")})
            self.assertTrue(out.exists(), run.stdout + run.stderr)
            plate = bambu.plate_objects(out)
            self.assertTrue(plate["labels"])
            self.assertEqual(len(plate["objects"]), 3)
            self.assertTrue(all("where" in o for o in plate["objects"]))
            with zipfile.ZipFile(out) as z:
                gcode = z.read("Metadata/plate_1.gcode").decode(errors="ignore")
                self.assertIn("Metadata/pick_1.png", z.namelist())
            labelled = {int(m) for m in re.findall(r"; start printing object, unique label id: (\d+)\n(?:M624 )", gcode)}
            self.assertEqual(labelled, {o["id"] for o in plate["objects"]})
            self.assertNotIn("no object labels", "\n".join(bambu.check(out)["warnings"]))


if __name__ == "__main__":
    unittest.main()
