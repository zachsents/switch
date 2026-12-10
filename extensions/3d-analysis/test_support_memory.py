"""bun run test:support: support_model on a plate whose part is a scanned-figure-sized mesh (1.3 million faces) and
whose support is a plate-wide block finishes, under 1.5 GiB, with the part and the support thinned to what a phone
opens.

The regression it holds: on Dec 9 and 10 support_model was stopped at 5.4 GB on ordinary print plates, and ran past
8 GB on a four-figure plate (4.5 million faces in 375 MB of 3MF XML), because it loaded every mesh of the 3MF
through trimesh's XML tree (the quick reader's check counted <triangles> as a triangle, so it always fell back to the
tree), kept every face, read the G-code whole and twice (once for the beads, once more for the analysis), rastered a
whole layer at once, and voxelized the support into millions of faces in a dense grid that the pictures and exports
then held again. The plate here is made up: a sphere fine enough to weigh what a scan does, a 60 mm square of
support under a slab. Needs uv (the worker's environment); takes about a minute.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import procguard  # noqa: E402
import pyenv  # noqa: E402

CEILING = int(1.5 * 2**30)
PART_MOST = 400_000
SUPPORT_MOST = 800_000


def sphere_xml(path, n=820):
    """A UV sphere of radius 15 with about 2*n*n faces, as a Bambu object file."""
    import numpy as np
    th = np.linspace(0, np.pi, n)[1:-1]
    ph = np.linspace(0, 2 * np.pi, n, endpoint=False)
    T, P = np.meshgrid(th, ph, indexing="ij")
    V = np.c_[(15 * np.sin(T) * np.cos(P)).ravel(), (15 * np.sin(T) * np.sin(P)).ravel(), (15 * np.cos(T)).ravel() + 15]
    V = np.r_[V, [[0, 0, 30], [0, 0, 0]]]
    rows, cols = len(th), n
    i, j = np.meshgrid(np.arange(rows - 1), np.arange(cols), indexing="ij")
    a, b = i * cols + j, i * cols + (j + 1) % cols
    c, d = a + cols, b + cols
    F = np.r_[np.c_[a.ravel(), c.ravel(), b.ravel()], np.c_[b.ravel(), c.ravel(), d.ravel()]]
    top, bot = len(V) - 2, len(V) - 1
    F = np.r_[F, np.c_[np.full(cols, top), np.arange(cols), (np.arange(cols) + 1) % cols]]
    last = (rows - 1) * cols
    F = np.r_[F, np.c_[np.full(cols, bot), last + (np.arange(cols) + 1) % cols, last + np.arange(cols)]]
    with open(path, "w") as f:
        f.write('<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" '
                'xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n <resources>\n'
                '  <object id="1" type="model">\n   <mesh>\n    <vertices>\n')
        for x, y, z in V:
            f.write(f'     <vertex x="{x:.5f}" y="{y:.5f}" z="{z:.5f}"/>\n')
        f.write("    </vertices>\n    <triangles>\n")
        for p, q, s in F:
            f.write(f'     <triangle v1="{p}" v2="{q}" v3="{s}"/>\n')
        f.write("    </triangles>\n   </mesh>\n  </object>\n </resources>\n</model>\n")
    return len(F)


def gcode(path):
    """A 60 mm slab at z 6 over a block of support lines 0.4 mm apart from the bed up, and a column holding the slab."""
    L = ["; HEADER_BLOCK_START", "; HEADER_BLOCK_END", "G90", "M83"]
    z = 0.0
    while z < 6.0 - 1e-6:
        z = round(z + 0.2, 2)
        L += [";LAYER_CHANGE", f";Z:{z}", f"G1 Z{z}", "; FEATURE: Outer wall", "; LINE_WIDTH: 0.42",
              "; LAYER_HEIGHT: 0.2", "G1 X96 Y96", "G1 X104 Y96 E0.3", "G1 X104 Y104 E0.3", "G1 X96 Y104 E0.3",
              "G1 X96 Y96 E0.3"]
        if z <= 5.6 + 1e-6:
            L.append("; FEATURE: Support interface" if z > 5.0 else "; FEATURE: Support")
            for k in range(150):
                y = 70 + k * 0.4
                L += [f"G1 X70 Y{y:.2f}", f"G1 X130 Y{y:.2f} E1.8"]
    for zz in (6.2, 6.4):
        L += [";LAYER_CHANGE", f"G1 Z{zz}", "; FEATURE: Bottom surface", "; LAYER_HEIGHT: 0.2"]
        for k in range(150):
            y = 70 + k * 0.4
            L += [f"G1 X70 Y{y:.2f}", f"G1 X130 Y{y:.2f} E1.8"]
    with open(path, "w") as f:
        f.write("\n".join(L) + "\n")


def plate(dir_):
    obj = os.path.join(dir_, "object_1.model")
    faces = sphere_xml(obj)
    g = os.path.join(dir_, "plate_1.gcode")
    gcode(g)
    out = os.path.join(dir_, "scan.gcode.3mf")
    main = ('<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" '
            'xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" '
            'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">\n'
            ' <resources>\n  <object id="2" type="model">\n   <components>\n'
            '    <component p:path="/3D/Objects/object_1.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>\n'
            '   </components>\n  </object>\n </resources>\n'
            ' <build>\n  <item objectid="2" transform="1 0 0 0 1 0 0 0 1 100 100 0" printable="1"/>\n </build>\n</model>\n')
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as z:
        z.writestr("3D/3dmodel.model", main)
        z.write(obj, "3D/Objects/object_1.model")
        z.write(g, "Metadata/plate_1.gcode")
    os.remove(obj)
    os.remove(g)
    return out, faces


def main():
    tmp = tempfile.mkdtemp(prefix="support-mem-")
    try:
        path, faces = plate(tmp)
        job = {"op": "support_model", "file": path, "plate": None, "out": os.path.join(tmp, "out"),
               "sheet": os.path.join(tmp, "out.png"), "title": "scan", "hidden": None,
               "progress_file": os.path.join(tmp, "progress.txt")}
        with open(os.path.join(tmp, "job.json"), "w") as f:
            json.dump(job, f)
        result = os.path.join(tmp, "result.json")
        cmd = pyenv.command(["-I", os.path.join(HERE, "mesh_worker.py"), os.path.join(tmp, "job.json"), result])
        p = subprocess.Popen(cmd, cwd=tmp, start_new_session=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             text=True, env={**os.environ, "MPLBACKEND": "Agg"})
        watch = procguard.Watch(p, CEILING, every=0.2)
        over = False
        started = time.monotonic()
        while p.poll() is None:
            if watch.check():
                over = True
                break
            time.sleep(0.1)
        procguard.kill_tree(p)
        _, err = p.communicate()
        assert not over, f"support_model on a {faces}-face part {watch.message('it')} (ceiling {CEILING / 2**30:.1f} GiB)"
        assert os.path.exists(result), f"the worker stopped (exit {p.returncode}): {err[-1500:]}"
        with open(result) as f:
            res = json.load(f)
        assert res.get("ok"), f"support_model failed: {res.get('error')}\n{res.get('traceback', '')[-1500:]}"
        tri = res["triangles"]
        assert tri["part"] <= PART_MOST * 1.05, f"the part kept {tri['part']} of its {faces} faces (at most {PART_MOST})"
        for name in ("support", "interface"):
            assert tri.get(name, 0) <= SUPPORT_MOST, f"the {name} is {tri[name]} triangles (at most {SUPPORT_MOST})"
        assert tri.get("support"), "no support drawn"
        print(f"support_model: a {faces}-face part in {time.monotonic() - started:.0f} s, peak "
              f"{watch.peak / 2**30:.2f} GiB, triangles {tri}")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
