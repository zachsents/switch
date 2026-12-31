"""python3 test_support_kept.py (in bun run check): support_model asked about the same plate again answers from what it
kept, files and all, and builds again when the plate or what was asked of it changed.

The regression it holds: one plate's supports were built again for every look at it, over a minute each time. The
worker is stubbed: no environment needed.
"""
import os
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
TMP = tempfile.mkdtemp(prefix="support-kept-")
os.environ["SB_HOME"] = os.path.join(TMP, "home")

import mesh  # noqa: E402

built = []


def worker(job, ctx=None, timeout=None, extra=None):
    built.append(job)
    for ext in (".usdz", ".glb", ".3mf", ".png"):
        with open(job["out"] + ext, "wb") as f:
            f.write(f"{ext} {len(built)}".encode())
    return {"ok": True, "plate": 1, "usdz": job["out"] + ".usdz", "usda": None, "glb": job["out"] + ".glb",
            "3mf": job["out"] + ".3mf", "sheet": job["sheet"], "marks": [{"zone": 1}], "words": ["one place"]}


class Ctx:
    def progress(self, text):
        pass


mesh.run_worker = worker
ask = getattr(mesh.support_model, "__wrapped__", mesh.support_model)
try:
    plate = os.path.join(TMP, "a.gcode")
    with open(plate, "w") as f:
        f.write("G1 X1 E1\n")
    one = ask(plate, Ctx(), show=False).structured
    two = ask(plate, Ctx(), show=False).structured
    assert len(built) == 1, f"the same plate was built {len(built)} times"
    assert two["marks"] == one["marks"] and two["glb"]["file"] != one["glb"]["file"]
    for k in ("usdz", "glb", "3mf", "picture"):
        with open(two[k]["file"], "rb") as f:
            assert f.read().endswith(b" 1"), f"{k} isn't the one built"
    ask(plate, Ctx(), hidden=[1], show=False)
    assert len(built) == 2, "marks said to be hidden weren't built"
    with open(plate, "a") as f:
        f.write("G1 X2 E1\n")
    ask(plate, Ctx(), show=False)
    assert len(built) == 3, "a changed plate was answered from the old one"
    kept = os.path.join(mesh.MODELS, sorted(os.listdir(mesh.MODELS))[0])
    for d in os.listdir(mesh.MODELS):
        os.remove(os.path.join(mesh.MODELS, d, "a-supports.glb"))
    ask(plate, Ctx(), show=False)
    assert len(built) == 4, "an answer whose files were gone was used"
    os.utime(kept, (0, 0))
    mesh.sweep()
    assert not os.path.exists(kept), "a kept answer past its days stayed"
    print("support_model keeps what it built, by the plate and what was asked")
finally:
    shutil.rmtree(TMP, ignore_errors=True)
