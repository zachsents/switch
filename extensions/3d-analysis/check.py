"""bun run check: every file compiles, and the server, as main.py makes it, serves MCP in-process (no loops run):
its tools, events and widgets listed, names unique, each widget fed by a read-only tool, the manifest whole."""
import compileall
import importlib
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault("SB_HOME", os.path.join(HERE, "home"))

if not compileall.compile_dir(HERE, quiet=1, rx=re.compile(r"node_modules|\.git|home")):
    sys.exit("check: a file doesn't compile")

pkg = json.load(open(os.path.join(HERE, "package.json")))
manifest = pkg["extension"]
assert manifest.get("name") and manifest.get("command") and manifest.get("shim") == "switchboard", "check: extension manifest"

import sbmcp  # noqa: E402
import hetzner  # noqa: E402

_ms = 1795475700000  # 2026-11-23T23:15Z
assert re.fullmatch(r"[A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?", hetzner.label_time(_ms)), "check: delete_by label isn't a valid Hetzner label value"
assert hetzner.label_time(_ms) == "20261123T2315Z", "check: delete_by label format"
assert hetzner.parse_label_time(hetzner.label_time(_ms)) == _ms, "check: delete_by label round trip"
assert hetzner.parse_label_time("20261123T2315+0000") == _ms, "check: old delete_by labels still read"
assert hetzner.parse_label_time("") is None and hetzner.parse_label_time(None) is None, "check: bad delete_by labels"

main = importlib.import_module("main")
app = next((v for v in vars(main).values() if isinstance(v, sbmcp.Server)), None)
assert app, "check: main.py makes no sbmcp.Server"
with sbmcp.Client(app) as mcp:
    tools = mcp.tools()
    events = mcp.events()
    widgets = mcp.request("resources/list").get("resources", []) if app._widgets else []
names = list(tools)
assert len(names) == len(set(names)) and names, "check: tools"
for w in widgets:
    fed = w["_meta"][sbmcp.WIDGET].get("tool")
    assert not fed or tools[fed]["annotations"]["readOnlyHint"], f"check: widget {w['name']} needs a read-only tool"
declared = set(manifest.get("widgets") or [])
assert declared == {w["_meta"][sbmcp.WIDGET]["name"] for w in widgets}, "check: manifest widgets"
speaks = [n for n, t in tools.items() if t["annotations"].get("speaksForPerson")]
print(f"{manifest['name']}: {len(names)} tools ({len(speaks)} speak for the user), {len(events)} events, {len(widgets)} widgets")

# cfd_keep: the box's delete_by label (other labels kept) and the study change together, within the 24 h cap
import tempfile  # noqa: E402
import cfd  # noqa: E402

_servers = {7: {"id": 7, "labels": {"temp": "true", "made_by": "cfd", "study": "s", "delete_by": "20261123T2315Z"}}}


def _api(method, path, body=None):
    sid = int(path.rsplit("/", 1)[1])
    if method == "PUT":
        _servers[sid]["labels"] = dict(body["labels"])
    return {"server": _servers[sid]}


cfd.api, cfd.emit_study, cfd.HOME = _api, lambda st, force=False: None, tempfile.mkdtemp()
_c = _ms - 3_600_000
cfd.save({"id": "s", "name": "s", "state": "done", "round": 2, "created": _c, "delete_by": _ms, "keep_minutes": 60,
          "done_at": _c, "box": {"id": 7}})
cfd.now_ms = lambda: _ms - 600_000
_r = cfd.keep("s", keep_minutes=240, delete_by="2026-11-24T08:15Z")
_s = cfd.load("s")
assert _r["label"] == "20261124T0815Z" == _servers[7]["labels"]["delete_by"], "check: keep relabels the box"
assert _servers[7]["labels"]["study"] == "s" and _servers[7]["labels"]["made_by"] == "cfd", "check: keep keeps the other labels"
assert _s["delete_by"] == hetzner.parse_label_time("20261124T0815Z") and _s["keep_minutes"] == 240, "check: keep saves the study"
assert _s["done_at"] == _ms - 600_000, "check: a kept study's keep counts from now"
assert cfd.keep("s", delete_by=2)["delete_by_ms"] == _ms - 600_000 + 7_200_000, "check: keep's delete_by in hours"
for _bad in ({"delete_by": 30}, {"delete_by": "2026-11-23T20:00Z"}, {}):
    try:
        cfd.keep("s", **_bad)
        raise AssertionError(f"check: keep took {_bad}")
    except ValueError:
        pass
assert cfd.load("s")["delete_by"] == _ms - 600_000 + 7_200_000, "check: a refused keep changes nothing"

# box: its first boot lets cfd's key in, runs the setup steps in turn, and says ready or which step failed
import box  # noqa: E402

_ci = box.cloud_init("ssh-ed25519 AAAA test", ["echo one", "echo 'two'"])
assert _ci.startswith("#cloud-config\n") and "  - ssh-ed25519 AAAA test" in _ci, "check: box cloud-init key"
assert "( echo one ) ||" in _ci and "setup step 2 failed" in _ci and "touch /root/box-ready" in _ci, "check: box setup steps"
_t = box.now_ms()
_boxes = [{"status": "running", "delete_by": _t + 3_600_000}, {"status": "running", "delete_by": _t - 1},
          {"status": "deleting", "delete_by": _t + 3_600_000}]
assert box.live(_boxes) == _boxes[:1], "check: box reuses only a live box before its delete-by"
_k = box.ssh({"id": 9, "ip": "192.0.2.1"})
assert _k[-1] == "root@192.0.2.1" and any(a.endswith("known_hosts-9") for a in _k), "check: box ssh"
assert box.cloud_init("k", ["x"]).index("export HOME=/root") < box.cloud_init("k", ["x"]).index("( x ) ||"), "check: box setup has HOME"

# render: a Blender that outgrows its budget is stopped by render itself, with what to ask for instead; and a frame too
# big to render in memory is refused before it starts
import subprocess as _sp  # noqa: E402
import render  # noqa: E402

_p = _sp.Popen([sys.executable, "-c", "import time; b = bytearray(400 * 2**20); b[::4096] = b'x' * len(b[::4096]); "
                "print('RENDER: rendering hero (1 of 1)', flush=True); time.sleep(30)"],
               stdout=_sp.PIPE, text=True, start_new_session=True)
_g = render.MemoryGuard(_p, ["rendering hero (1 of 1)"], limit=100 * 2**20, every=0.1)
_p.wait(timeout=20)
_g.stop()
assert _g.tripped and "rendering hero" in _g.message() and "smaller size" in _g.message(), "check: render's memory guard"
for _bad in ("4k", "3840x2160", [2000, 2000]):
    try:
        render.parse_size(_bad)
        raise AssertionError(f"check: render took size {_bad}")
    except ValueError:
        pass
assert render.parse_size("1600x1600") == [1600, 1600] and render.parse_size(None) == [1600, 1200], "check: render sizes"
print("render: memory guard and frame budget")
