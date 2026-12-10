"""bun run test:verify: verify lays each model only on plate objects its size, measures surface distance in steps
that can't run a machine out of memory, and reads a feature's part as the model it names.

The regression it holds: on Dec 10 a three-part plate (an egg, a duck with a pocket, a peg) ran a 30 GB box out of
memory (exit 137). verify laid every model on every object, so the 300k-triangle egg on the 195k-triangle duck, and
trimesh's closest_point weighed every far point's candidate triangles at once: 250 million, 16.8 GiB. And a feature on
part "duck" meant both duck-flat-pocket and duck-peg, so its hole was looked for in the peg too. And every verify
with a feature or a sheet stopped on "No module named 'worker'". Then, with mismatched pairs skipped, boxes still ran
out eight times (15 to 17 GiB) in registration's fallback, trimesh's icp and mesh_other, which call closest_point
whole; registration now goes through nearest too, and nearest searches a ball, not a box. Needs uv (the worker's environment); takes under a minute.
"""
import os
import resource
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

try:
    import numpy as np
    import trimesh
except ImportError:  # run again in the worker's environment
    import pyenv
    sys.exit(subprocess.call(pyenv.command(["-I", os.path.abspath(__file__)])))

import verify  # noqa: E402

CEILING = 1.5 * 2**30


def rss():
    got = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return got if sys.platform == "darwin" else got * 1024


# nearest is closest_point's distance, whatever its step.
ball = trimesh.creation.icosphere(subdivisions=3, radius=10)
pts = np.random.default_rng(1).uniform(-25, 25, (500, 3))
want = trimesh.proximity.closest_point(ball, pts)[1]
for budget in (verify.NEAREST_BUDGET, len(ball.faces), 1):
    got = verify.nearest(ball, pts, budget=budget)
    assert np.allclose(got, want, atol=1e-9), f"nearest (budget {budget}) differs from closest_point by {np.abs(got - want).max()}"
assert len(verify.nearest(ball, np.empty((0, 3)))) == 0
d, at = verify.nearest(ball, pts, budget=50, points=True)
assert np.allclose(np.linalg.norm(at - pts, axis=1), want, atol=1e-9), "nearest's closest points aren't at its distances"
assert np.allclose(np.linalg.norm(at, axis=1), 10, atol=0.1), "nearest's closest points aren't on the surface"

# Points far off a dense mesh (a long egg's surface around a round duck-sized ball of ~330k triangles) stay in budget:
# closest_point weighs about 150 million candidates for these (over 10 GiB).
dense = trimesh.creation.icosphere(subdivisions=7, radius=15)
egg = trimesh.creation.icosphere(subdivisions=4, radius=1)
egg.apply_scale([30, 12, 12])
far = trimesh.sample.sample_surface(egg, 3000, seed=2)[0]
before = rss()
d = verify.nearest(dense, far)
grew = rss() - before
assert grew < CEILING, f"nearest grew {grew / 2**30:.2f} GiB on far points (ceiling {CEILING / 2**30:.1f})"
r = np.linalg.norm(far, axis=1)
assert np.all(np.abs(d - np.abs(r - 15)) < 0.02), "nearest's far distances are off"

# Registration that falls back past the quarter turns (a part that is its model's size but not its shape: a cube on
# a dense ball) stays in budget too: it went through trimesh's icp and mesh_other, which call closest_point whole,
# and those were what a box ran out of memory on (240 million candidates, 15 to 17 GiB, eight times).
cube = trimesh.creation.box([30, 30, 30]).subdivide_to_size(0.4)
before = rss()
cmp, _ = verify.compare(cube, dense, 0.05)
grew = max(grew, rss() - before)
assert grew < CEILING, f"compare of a cube on a dense ball grew {grew / 2**30:.2f} GiB (ceiling {CEILING / 2**30:.1f})"
assert not cmp["same"] and cmp["max_mm"] > 5, cmp

# A turned copy is found again, exactly enough to call it the same part.
part = trimesh.creation.box([40, 20, 10]).union(trimesh.creation.cylinder(radius=4, height=14).apply_translation([12, 0, 0]))
moved = part.copy().apply_transform(trimesh.transformations.rotation_matrix(0.3, [0.2, 1, 0.4]))
moved.apply_translation([5, -3, 2])
cmp, _ = verify.compare(part, moved, 0.05)
assert cmp["same"], cmp

# Sizes: a part turned on another side is its size; a part 3 mm longer (past 5% of 40), or another part, isn't.
box = trimesh.creation.box([40, 20, 10])
turned = box.copy()
turned.apply_transform(trimesh.transformations.rotation_matrix(np.pi / 2, [1, 0, 0]))
assert not verify.size_apart(turned, box)
assert verify.size_apart(trimesh.creation.box([43, 20, 10]), box)
assert not verify.size_apart(trimesh.creation.box([40.4, 20, 10]), box)
assert verify.size_apart(egg, dense)

# A feature's part: the model it names, extension aside; else the one it's part of; never two.
names = ["egg-flat25-300k.stl", "duck-flat-pocket.stl", "duck-peg.stl"]
assert verify.pick_part("duck-flat-pocket", names) == (["duck-flat-pocket.stl"], [])
assert verify.pick_part("Duck-Peg.STL", names) == (["duck-peg.stl"], [])
assert verify.pick_part("egg", names) == (["egg-flat25-300k.stl"], [])
assert verify.pick_part("duck", names) == ([], ["duck-flat-pocket.stl", "duck-peg.stl"])
assert verify.pick_part("frog", names) == ([], [])
assert verify.pick_part(None, names + names) == (names + names, [])
objs = [{"name": "Object 1", "model": {"name": "duck-peg.stl"}}, {"name": "Object 2", "model": {"name": "duck-flat-pocket.stl"}},
        {"name": "Object 3", "model": {"name": "duck-flat-pocket.stl"}}, {"name": "duck-flat-pocket-old", "model": None}]
got, _ = verify.part_targets("duck-flat-pocket", objs)
assert [o["name"] for o in got] == ["Object 2", "Object 3"], [o["name"] for o in got]

# The worker's helpers verify draws on are found (they were imported as `worker`, a module that isn't there).
assert callable(verify.worker().align_to_gcode) and callable(verify.worker().plt)

print(f"verify pairs: ok (grew at most {grew / 2**20:.0f} MiB)")
