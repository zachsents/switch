"""bun run test:render: a full render (1600x1200, 160 samples, metered, a hero and a close detail, on the desk in a
glass candle jar) of a small part finishes, and its Blender never holds more than 7 GiB.

The regression it holds: on Dec 2 a 978-triangle wick holder's hero shot was stopped by the Mac's memory guard at
8.0 and 9.1 GB, because Cycles denoised while still holding its Metal path states (4-6 GB however small the scene),
OIDN's 3-4 GB of scratch on top. The mesh doesn't matter: any small part shows it, so the part here is made up.
Needs Blender and the Mac's GPU; takes about two minutes.
"""
import json
import os
import shutil
import struct
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
TMP = tempfile.mkdtemp(prefix="render-mem-")
os.environ["SB_HOME"] = TMP

import procguard  # noqa: E402
import render  # noqa: E402

CEILING = 7 * 2**30
"""Well under the 8 GB the Mac's guard allows one process (half of 16 GB)."""


def box_tris(lo, hi):
    (x0, y0, z0), (x1, y1, z1) = lo, hi
    v = [(x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0), (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1)]
    quads = [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)]
    return [(v[a], v[b], v[c]) for q in quads for a, b, c in ((q[0], q[1], q[2]), (q[0], q[2], q[3]))]


def holder_stl(path):
    """A bar across a 59 mm jar with a T at each end and a wick slot in the middle, as a wick holder is."""
    tris = []
    tris += box_tris((-33.5, -3.5, 0), (-1.2, 3.5, 3.5)) + box_tris((1.2, -3.5, 0), (33.5, 3.5, 3.5))
    tris += box_tris((-1.2, 1.0, 0), (1.2, 3.5, 3.5)) + box_tris((-1.2, -3.5, 0), (1.2, -1.0, 3.5))
    tris += box_tris((-33.5, -9.5, 0), (-30.5, 9.5, 7.0)) + box_tris((30.5, -9.5, 0), (33.5, 9.5, 7.0))
    with open(path, "wb") as f:
        f.write(b"\0" * 80 + struct.pack("<I", len(tris)))
        for t in tris:
            f.write(struct.pack("<12fH", 0, 0, 0, *t[0], *t[1], *t[2], 0))


def main():
    job_dir = os.path.join(TMP, "job")
    os.makedirs(os.path.join(job_dir, "out"))
    stl = os.path.join(job_dir, "holder.stl")
    holder_stl(stl)
    look, _ = render.look_dir()
    job = {"out_dir": os.path.join(job_dir, "out"), "scene": "desk",
           "parts": [{"path": stl, "name": "holder", "material": "petg", "color": "black"}],
           "props": [{"kind": "jar", "diameter": 59, "wicks": 1}], "place": {"down": "z+"}, "arrange": None,
           "shots": ["hero", {"name": "center", "around": [0, 0, 1], "radius": 7, "elevation": 65}],
           "size": [1600, 1200], "preview": False, "samples": None, "exposure": "auto", "light": None, "dof": True,
           "look_dir": look}
    job_path = os.path.join(job_dir, "job.json")
    with open(job_path, "w") as f:
        json.dump(job, f)

    peak, over, done = [0], [False], threading.Event()

    def watch():  # everything this test started (Blender), measured as the Mac's guard measures it
        while not done.is_set():
            kids = [p for p in procguard.tree_pids(os.getpid()) if p != os.getpid()]
            used = sum(b for b in (procguard.footprint(p) for p in kids) if b)
            peak[0] = max(peak[0], used)
            if used > CEILING:
                over[0] = True
                for p in kids:
                    with __import__("contextlib").suppress(OSError):
                        os.kill(p, 9)
            done.wait(0.2)

    t = threading.Thread(target=watch, daemon=True)
    t.start()
    try:
        res = render.run_blender(job_path, None)
        err = None
    except RuntimeError as e:
        res, err = None, str(e)
    finally:
        done.set()
        t.join()
    print(f"peak {peak[0] / 2**30:.2f} GiB")
    assert not over[0], f"render: Blender passed {CEILING / 2**30:.0f} GiB ({peak[0] / 2**30:.1f} GiB)"
    assert res and not err, f"render: {err}"
    assert [s["name"] for s in res["shots"]] == ["hero", "center"], "render: both shots"
    for s in res["shots"]:
        assert os.path.getsize(s["png"]) > 100_000, f"render: {s['name']} has a picture"
        assert s["stats"]["holder"]["coverage"] > 0.01, f"render: the holder is in {s['name']}"
    print("render: a full two-shot render held under", CEILING // 2**30, "GiB")


if __name__ == "__main__":
    try:
        main()
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
