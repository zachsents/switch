"""cadpy test_yup_export.py: the .glb a plate's supports are written as stands upright. A plate is Z-up (printing files
are), glTF is Y-up, so a part 10 x 20 x 50 mm (50 tall) must read back 50 mm along +Y with its base on the same Y floor.
Skipped when trimesh isn't installed (the plain python3 of bun run check)."""
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
try:
    import numpy as np
    import trimesh
except ImportError:
    print("skipped: no trimesh")
    sys.exit(0)

import support_3d  # noqa: E402

box = trimesh.creation.box(extents=(10, 20, 50), transform=trimesh.transformations.translation_matrix((5, 10, 25)))
sup = trimesh.creation.box(extents=(4, 4, 8), transform=trimesh.transformations.translation_matrix((5, 10, 4)))
with tempfile.TemporaryDirectory() as d:
    path = os.path.join(d, "plate.glb")
    support_3d.glb([("part", box), ("support", sup)], path)
    lo, hi = trimesh.load(path).bounds
ext = hi - lo
assert np.allclose(ext, [10, 50, 20], atol=1e-3), f"glb extents {ext}: the 50 mm height should run along +Y"
assert abs(lo[1]) < 1e-3, f"the base should sit on Y=0, not {lo[1]}"
print("ok: glb height runs along +Y", ext)
