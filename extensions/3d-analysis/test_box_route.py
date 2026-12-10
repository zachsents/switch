"""python3 test_box_route.py (in bun run check): a support_model too big for this Mac runs again on a rented box by
itself, and what the box made comes back where the caller looks for it.

The regression it holds: a support_model stopped by the memory guard answered "a bigger one runs on a rented box
(box_start, box_send, box_run)" and left the renting to the caller (Dec 9 and 10). The box here is
a stand-in: a folder for its disk, and a run that answers as the worker would.
"""
import json
import os
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
TMP = tempfile.mkdtemp(prefix="box-route-")
os.environ["SB_HOME"] = os.path.join(TMP, "home")

import box  # noqa: E402
import hetzner  # noqa: E402
import mesh  # noqa: E402

DISK = os.path.join(TMP, "box-disk")
calls = []


def on_disk(path):
    return os.path.join(DISK, path.lstrip("/"))


def fake_start(**kw):
    calls.append(("start", kw.get("setup")))
    return {"id": 7, "name": "temp-box-test", "setup_state": "ready"}


def fake_send(folder, to=None, box=None, **kw):
    calls.append(("send", to))
    shutil.copytree(folder, on_disk(to), dirs_exist_ok=True)
    return {"to": to}


def fake_run(command=None, cwd="/root", timeout_s=600, job=None, box=None):
    """The worker, as it answers on the box: its outputs beside its job, paths on the box."""
    calls.append(("run", command, cwd))
    assert "mesh_worker.py" in command and "uv run" in command, command
    with open(on_disk(cwd + "/job.json")) as f:
        j = json.load(f)
    assert os.path.exists(on_disk(j["file"])), "the plate went with the job"
    for ext in (".glb", ".3mf", ".usda"):
        with open(on_disk(j["out"] + ext), "w") as f:
            f.write("made on the box")
    with open(on_disk(j["sheet"]), "w") as f:
        f.write("png")
    with open(on_disk(cwd + "/result.json"), "w") as f:
        json.dump({"ok": True, "glb": j["out"] + ".glb", "3mf": j["out"] + ".3mf", "usda": j["out"] + ".usda",
                   "usdz": None, "sheet": j["sheet"], "marks": [], "words": ["ok"]}, f)
    return {"job": "j1", "exit": 0, "output": ""}


def fake_fetch(b, there, here, timeout=0):
    calls.append(("fetch", there))
    shutil.copytree(on_disk(there), here, dirs_exist_ok=True)


def too_big(job, ctx=None, timeout=None, extra=None):
    raise mesh.TooBig("stopped the support_model at 5.4 GB: past the 5 GB one may use on this Mac")


box.start, box.send, box.run, box.fetch = fake_start, fake_send, fake_run, fake_fetch
box.find = lambda b=None: {"id": 7, "name": "temp-box-test"}
hetzner.token = lambda: "test-token"
mesh.run_here = too_big

try:
    caller = os.path.join(TMP, "caller")
    os.makedirs(caller)
    plate = os.path.join(TMP, "KF-TEST-v2.gcode.3mf")
    with open(plate, "w") as f:
        f.write("plate")
    out = os.path.join(caller, "KF-TEST-v2-supports")
    res = mesh.run_worker({"op": "support_model", "file": plate, "plate": None, "out": out, "sheet": out + ".png",
                           "title": "t", "hidden": None})
    assert [c[0] for c in calls] == ["start", "send", "run", "fetch"], calls
    assert res["ran_on"] == "temp-box-test", res
    for k in ("glb", "3mf", "usda", "sheet"):
        assert res[k].startswith(caller + "/"), f"{k} should come back beside the caller's out: {res[k]}"
        assert open(res[k]).read(), f"{k} came back empty"

    # Another job too big for this Mac isn't sent anywhere by itself: its error says so.
    calls.clear()
    try:
        mesh.run_worker({"op": "verify", "file": plate})
        raise AssertionError("a verify too big for this Mac should fail here")
    except mesh.TooBig:
        pass
    assert not calls, calls

    # No Hetzner key: the error says what would let it run.
    hetzner.token = lambda: None
    try:
        mesh.run_worker({"op": "support_model", "file": plate, "out": out, "sheet": out + ".png"})
        raise AssertionError("with no Hetzner key it can't rent")
    except RuntimeError as e:
        assert "Hetzner" in str(e), e
finally:
    shutil.rmtree(TMP, ignore_errors=True)

print("box route: a support_model too big for this Mac runs on a rented box, its files back beside the caller's")
