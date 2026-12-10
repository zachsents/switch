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

print("refusals: missing paths and bad arguments refused, faults kept as errors")
