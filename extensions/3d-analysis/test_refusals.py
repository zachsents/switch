"""python3 test_refusals.py (in bun run check): a tool's no to what its caller sent comes back marked refused (the kit's
REFUSED), so the gateway never counts it toward the extension failing; a fault of its own stays a plain error.

The regression it holds: support_model handed a Mac's path while running on intel-nuc answered "no such file" as an
ordinary error, three of those in a row raised "analysis is failing" and an errors row, though the tool had worked.
"""
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
TMP = tempfile.mkdtemp(prefix="refusals-")
os.environ["SB_HOME"] = os.path.join(TMP, "home")
os.environ["SWITCH_MACHINE"] = "test-box"

import main  # noqa: E402,F401 - declares every tool on the one server
import refusal  # noqa: E402
import sbmcp  # noqa: E402
from server import app  # noqa: E402

gone = os.path.join(TMP, "nowhere", "KF-TEST-slab1.gcode.3mf")


@app.tool(name="test_fault", schema={"type": "object", "properties": {}})
def _fault():
    raise RuntimeError("the solver crashed")


import mesh  # noqa: E402


def _guard_stops(job, ctx=None, timeout=None, extra=None):
    raise mesh.TooBig("stopped the report at 5.4 GB: past the 5 GB one may use on this Mac; a bigger one runs on a "
                      "rented box (box_start, box_send, box_run)")


def _killed(job, ctx=None, timeout=None, extra=None):
    raise RuntimeError("the worker stopped (exit -9): Killed")


@app.tool(name="test_too_big", schema={"type": "object", "properties": {}})
def _too_big():
    mesh.run_here = _guard_stops
    return mesh.run_worker({"op": "report", "files": []})


@app.tool(name="test_killed", schema={"type": "object", "properties": {}})
def _worker_killed():
    mesh.run_here = _killed
    return mesh.run_worker({"op": "report", "files": []})


def words(result):
    return "\n".join(b.get("text", "") for b in result.get("content", []))


def refused(result):
    return result.get("isError") is True and (result.get("_meta") or {}).get(sbmcp.REFUSED) is True


with sbmcp.Client(app) as mcp:
    # A path that isn't on this machine, to each tool that reads one: refused, naming the machine.
    for tool, args in (("support_model", {"file": gone}), ("supports", {"files": [gone]}),
                       ("supports", {"folder": os.path.dirname(gone)}), ("render", {"files": [gone], "preview": True})):
        r = mcp.result(tool, **args)
        assert refused(r), f"{tool} {args}: a missing path should be refused, got {r}"
        assert "test-box" in words(r) and "where this tool runs" in words(r), f"{tool}: the words name the machine: {words(r)}"
    # A bad argument the tool checks itself: refused.
    r = mcp.result("cfd_status", study="no-such-study")
    assert refused(r), f"cfd_status of an unknown study should be refused, got {r}"
    # A fault of the tool's own stays an error, unmarked.
    r = mcp.result("test_fault")
    assert r.get("isError") is True and not refused(r), f"a crash is an error, not a refusal: {r}"
    # The memory guard stopping a job too big for this Mac (one not sent to a box by itself): refused, saying where a
    # bigger one runs (Dec 10: a verify stopped at 5.4 GB counted toward "3 calls in a row failed" and an errors row).
    r = mcp.result("test_too_big")
    assert refused(r), f"a job the memory guard stopped is a refusal: {r}"
    assert "rented box" in words(r), f"it says where a bigger one runs: {words(r)}"
    # A worker killed some other way (out of memory, a crash) stays an error.
    r = mcp.result("test_killed")
    assert r.get("isError") is True and not refused(r), f"a killed worker is an error, not a refusal: {r}"

# fea_run handed what it can't take (a part of three bodies, a file that isn't here, a load it can't read): refused,
# and the heartbeat's last error (which the core reads as the extension failing) stays clear. The regression: Dec 18,
# a task's 3-body wingL_pull.stl turned analysis's heartbeat failing. A fault of its own in a run still sets it.
import fea  # noqa: E402

fea.hetzner.token = lambda: "test-key"
fea.server_type_info = lambda server_type: (16, 32)
fea.study_dir = lambda sid: os.path.join(TMP, "fea", sid)


def tetra(x):
    p = [(x, 0, 0), (x + 1, 0, 0), (x, 1, 0), (x, 0, 1)]
    return [(p[0], p[2], p[1]), (p[0], p[1], p[3]), (p[0], p[3], p[2]), (p[1], p[2], p[3])]


three = os.path.join(TMP, "wing_pull.stl")
with open(three, "w") as out:
    out.write("solid three\n")
    for t in tetra(0) + tetra(5) + tetra(10):
        out.write("facet normal 0 0 0\nouter loop\n" + "".join(f"vertex {v[0]} {v[1]} {v[2]}\n" for v in t) + "endloop\nendfacet\n")
    out.write("endsolid three\n")
press = {"type": "press", "fix": {"side": "-z", "depth": 0.2}, "move": {"side": "+z", "depth": 0.2}, "direction": "-z", "travel": 0.1}
with sbmcp.Client(app) as mcp:
    for args, says in (({"parts": {"wing": three}, "load": press}, "separate bodies"),
                       ({"parts": {"wing": gone}, "load": press}, "isn't a file here"),
                       ({"parts": {"wing": three}, "load": press, "hours": 999}, "delete-by")):
        fea.state["last_error"] = None
        r = mcp.result("fea_run", **args)
        assert refused(r), f"fea_run {args}: should be refused, got {r}"
        assert says in words(r), f"fea_run {args}: says why: {words(r)}"
        assert fea.state["last_error"] is None, f"a refusal isn't a failure: last_error {fea.state['last_error']!r}"
    real_plan = fea.plan

    def _crash(*a, **k):
        raise RuntimeError("gmsh crashed meshing the part")

    fea.plan = _crash
    r = mcp.result("fea_run", parts={"wing": three}, load=press)
    fea.plan = real_plan
    assert r.get("isError") is True and not refused(r), f"a crash in a run is an error, not a refusal: {r}"
    assert "gmsh crashed" in (fea.state["last_error"] or ""), f"a crash in a run sets the heartbeat failing: {fea.state}"

# The worker: a ValueError its own code raised is a refusal; one from a library under it is a fault.
try:
    raise ValueError("box is [x0, y0, z0, x1, y1, z1]")
except ValueError as e:
    assert refusal.raised_here(e), "the worker's own ValueError is a refusal"
try:
    import json
    json.loads("{")
except ValueError as e:
    assert not refusal.raised_here(e), "a library's ValueError is a fault"

print("refusals: missing paths, bad arguments, fea_run inputs and memory-guard stops refused; faults and killed workers kept as errors")
