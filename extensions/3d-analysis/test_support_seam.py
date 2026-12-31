"""bun run test:support: a plate with sloped (scarf) seams has the layers it was sliced in, and its walls sit on the
layers under them. Needs uv (the worker's environment).

The regression it holds: each wall's start ramps up through its layer, and every step of the ramp was read as a level
of its own: a 508-layer plate had 11,842, and its supports took over a minute to build.
"""
import json
import os
import shutil
import subprocess
import tempfile

import pyenv

HERE = os.path.dirname(os.path.abspath(__file__))


def gcode(path, layers=20):
    L = ["G90", "M83"]
    for n in range(1, layers + 1):
        z = round(n * 0.2, 2)
        L += ["; CHANGE_LAYER", f"; Z_HEIGHT: {z:g}", "; LAYER_HEIGHT: 0.2", f"G1 Z{z:g}", "; LINE_WIDTH: 0.42"]
        if z <= 2:
            L += ["; FEATURE: Support", "G1 X40 Y10", "G1 X60 Y10 E1"]
        L += ["; FEATURE: Outer wall", f"G1 X10 Y10 Z{z - 0.18:.3f}"]
        L += [f"G1 X{10 + k} Y10 Z{z - 0.18 + 0.018 * k:.3f} E.02" for k in range(1, 11)]
        L += [f"G1 X30 Y10 Z{z:g} E.6", "G1 X30 Y30 E.6", "G1 X10 Y30 E.6", "G1 X10 Y10 E.6", "G1 X20 Y10 E.1"]
    with open(path, "w") as f:
        f.write("\n".join(L) + "\n")


tmp = tempfile.mkdtemp(prefix="support-seam-")
try:
    plate, job, result = (os.path.join(tmp, n) for n in ("seam.gcode", "job.json", "result.json"))
    gcode(plate)
    with open(job, "w") as f:
        json.dump({"op": "supports", "files": [{"path": plate, "name": "seam"}]}, f)
    p = subprocess.run(pyenv.command(["-I", os.path.join(HERE, "mesh_worker.py"), job, result]), cwd=tmp,
                       capture_output=True, text=True)
    assert os.path.exists(result), p.stderr[-1500:]
    with open(result) as f:
        res = json.load(f)
    assert res.get("ok"), res
    got = res["plates"][0]
    assert not got.get("error"), got
    layers = got["layers"]
    assert layers["model_layers"] == 20, f"20 layers read as {layers['model_layers']}"
    assert layers["model"] == [{"height": 0.2, "from_z": 0.2, "to_z": 4.0, "layers": 20}], layers["model"]
    print("sloped seams: 20 layers read as 20")
finally:
    shutil.rmtree(tmp, ignore_errors=True)
