"""verify's originals: every object on a plate must be one of the original files as it came. Turned and moved is no
change; cut, scaled, split or a part added is, each a difference with its measures.

The regression it holds: a customer's egg was cut 2.5 mm flat and their figure's peg split off and printed, and
nothing compared the plate with the files they sent.

Run: bun run test:originals (python3 test_originals.py; it runs itself again in mesh's worker environment).
"""
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

try:
    import numpy as np
    import trimesh
except ImportError:  # run again in the worker's environment
    import pyenv
    sys.exit(subprocess.call(pyenv.command(["-I", os.path.abspath(__file__)])))

import verify  # noqa: E402

TMP = tempfile.mkdtemp(prefix="originals-")


def egg():
    """An egg-ish solid, not symmetric enough to lay on itself turned."""
    m = trimesh.creation.icosphere(subdivisions=4, radius=20.0)
    v = m.vertices.copy()
    v[:, 2] *= 1.3
    v[:, 0] *= 1.0 + 0.004 * (v[:, 2] + 26)
    m.vertices = v
    return m


def figure():
    """A body with a peg under it, one solid."""
    body = trimesh.creation.box(extents=(30, 22, 26))
    peg = trimesh.creation.cylinder(radius=4.0, height=8.0, sections=48)
    peg.apply_translation((6, -3, -13 - 4 + 0.01))
    return trimesh.boolean.union([body, peg], engine="manifold")


def write(m, name):
    path = os.path.join(TMP, name)
    m.export(path)
    return {"path": path, "name": name}


def placed(m, name, turn=None, at=(120, 120, 0), scale=1.0):
    """A plate's object: the mesh turned, scaled and set on the bed, with the transform that did it."""
    T = np.eye(4)
    if turn is not None:
        T = trimesh.transformations.rotation_matrix(np.radians(turn[0]), turn[1])
    S = np.diag([scale, scale, scale, 1.0])
    T = S @ T
    mesh = m.copy()
    mesh.apply_transform(T)
    shift = np.eye(4)
    shift[:3, 3] = np.asarray(at) - np.array([*mesh.bounds.mean(axis=0)[:2], mesh.bounds[0][2]])
    mesh.apply_translation(shift[:3, 3])
    T = shift @ T
    frame = m.copy()  # as plate_objects has it: the mesh in its own coordinates, before the plate moved, turned or scaled it
    return {"name": name, "mesh": mesh, "frame": frame, "T": T}


EGG, FIG = egg(), figure()
ORIGINALS = [write(EGG, "Egg.stl"), write(FIG, "Character.stl")]


def cut(m, z):
    """The part with everything below z (in its own frame) cut away: a flat bottom."""
    return trimesh.intersections.slice_mesh_plane(m, plane_normal=(0, 0, 1), plane_origin=(0, 0, z), cap=True)


class Originals(unittest.TestCase):
    def check(self, objs):
        return verify.originals_check(objs, ORIGINALS)

    def test_as_it_came_turned_and_moved_passes(self):
        checks, diffs = self.check([placed(EGG, "egg", turn=(90, (1, 0, 0))), placed(FIG, "character", at=(60, 60, 0))])
        self.assertEqual(diffs, [], [c["words"] for c in checks])
        self.assertTrue(all(c["ok"] for c in checks))

    def test_a_cut_egg_is_a_changed_original(self):
        flat = cut(EGG, EGG.bounds[0][2] + 2.5)
        checks, diffs = self.check([placed(flat, "egg-flat25")])
        self.assertEqual([(d["kind"], d["original"]) for d in diffs], [("changed", "Egg.stl")])
        self.assertGreater(diffs[0]["max_mm"], 1.5)
        self.assertLess(sum(diffs[0]["size_mm"]), sum(verify.shape_of(EGG)["size_mm"]) - 2)
        self.assertFalse(checks[0]["ok"])

    def test_a_scaled_part_is_a_change(self):
        _, diffs = self.check([placed(EGG, "egg", scale=1.1)])
        self.assertEqual([(d["kind"], d["original"]) for d in diffs], [("scaled", "Egg.stl")])
        self.assertIn("×1.1", diffs[0]["words"])

    def test_a_split_off_peg_is_a_change(self):
        body = cut(FIG, -13.0)
        peg = trimesh.creation.cylinder(radius=4.0, height=8.0, sections=48)
        _, diffs = self.check([placed(body, "duck"), placed(peg, "duck-peg", at=(40, 40, 0))])
        kinds = {d["object"]: d["kind"] for d in diffs}
        self.assertIn(kinds.get("duck"), ("changed", "split"))
        self.assertIn(kinds.get("duck-peg"), ("extra", "split"))
        self.assertEqual(len(diffs), 2)

    def merged(self, *ms):
        """Several parts as one object, as a slicer may need them."""
        return placed(trimesh.util.concatenate(ms), "plate")

    def moved(self, m, x):
        m = m.copy()
        m.apply_translation((x, 0, 0))
        return m

    def test_whole_originals_merged_into_one_object_pass(self):
        checks, diffs = self.check([self.merged(EGG, self.moved(FIG, 80), self.moved(FIG, 160))])
        self.assertEqual(diffs, [], [c["words"] for c in checks])
        self.assertTrue(checks and all(c["ok"] for c in checks))

    def test_a_changed_part_in_a_merged_object_is_refused(self):
        _, diffs = self.check([self.merged(FIG, self.moved(cut(EGG, EGG.bounds[0][2] + 2.5), 80))])
        self.assertEqual(len(diffs), 1)

    def test_originals_pushed_into_each_other_are_refused(self):
        _, diffs = self.check([self.merged(FIG, self.moved(EGG, 20))])
        self.assertEqual(len(diffs), 1)


if __name__ == "__main__":
    unittest.main()
