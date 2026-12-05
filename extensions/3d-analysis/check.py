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

# capacity: a rent refused for the account's core limit falls back to the same cores and memory in the other pool, else
# the study waits (not a failure) and rents itself once there's room; a waiting study deletes with nothing billed
import fea  # noqa: E402

_types = [{"name": "cpx31", "cores": 4, "memory": 8.0, "cpu_type": "shared", "architecture": "x86"},
          {"name": "ccx23", "cores": 4, "memory": 16.0, "cpu_type": "dedicated", "architecture": "x86"},
          {"name": "cpx41", "cores": 8, "memory": 16.0, "cpu_type": "shared", "architecture": "x86"},
          {"name": "ccx33", "cores": 8, "memory": 32.0, "cpu_type": "dedicated", "architecture": "x86"}]
_full = {"shared": True, "dedicated": True}
_posts = []


def _hapi(method, path, body=None, timeout=30):
    if path.startswith("/server_types?name="):
        return {"server_types": [t for t in _types if t["name"] == path.split("=", 1)[1]]}
    if path.startswith("/server_types"):
        return {"server_types": _types}
    if path == "/pricing":
        return {"pricing": {"currency": "USD", "server_types": [
            {"name": t["name"], "prices": [{"location": "hil", "price_hourly": {"gross": str(t["cores"] * 0.03)}}]} for t in _types]}}
    if path.startswith("/servers") and method == "GET":
        return {"servers": []}
    if method == "POST" and path == "/servers":
        _posts.append(body["server_type"])
        pool = next(t for t in _types if t["name"] == body["server_type"])["cpu_type"]
        if _full[pool]:
            raise hetzner.HetznerError(403, "resource_limit_exceeded", f"{pool} core limit exceeded")
        return {"server": {"id": 900 + len(_posts), "name": body["name"], "labels": body["labels"],
                           "public_net": {"ipv4": {"ip": "192.0.2.9"}}}}
    if method == "PUT":
        return {"server": {}}
    raise AssertionError(f"check: unexpected Hetzner call {method} {path}")


hetzner.api = _hapi
assert hetzner.alternates("cpx41", "hil") == ["ccx33"] and hetzner.alternates("ccx23", "hil") == [], "check: alternates keep cores and memory"
assert hetzner.over_limit(hetzner.HetznerError(403, "resource_limit_exceeded", "shared core limit exceeded")), "check: over_limit"
assert not hetzner.over_limit(hetzner.HetznerError(422, "invalid_input", "bad")), "check: over_limit only for limits"
for _mod in (cfd, fea):
    _mod.api, _mod.emit_study, _mod.HOME = _hapi, lambda st, force=False: None, tempfile.mkdtemp()
    _mod.keypair, _mod.hetzner_key = (lambda: (None, "ssh-ed25519 AAAA t")), (lambda: 1)
    _mod.now_ms = lambda: _ms
    _mod.state["failed"] = 0
    _full.update(shared=True, dedicated=True)
    _st = {"id": "q", "name": "q", "state": "waiting", "round": 1, "created": _ms, "requested": _ms, "delete_by": None,
           "hours": 2.0, "server_type": "cpx41", "location": "hil", "wait_hours": 6.0, "max_usd": 3.0,
           "waiting_until": _ms + 6 * 3_600_000, "keep_minutes": 10, "cases": {}, "box": None, "results": "/tmp/x"}
    _posts.clear()
    assert _mod.try_rent(_st) is False and _posts == ["cpx41", "ccx33"], f"check: {_mod.NAME} tries the other pool, then waits"
    assert _st["state"] == "waiting" and "core limit" in _st["waiting_why"] and _st["box"] is None, f"check: {_mod.NAME} waiting"
    _mod.save(_st)
    _mod.step("q")
    assert _mod.load("q")["state"] == "waiting", f"check: {_mod.NAME} asks again only after QUEUE_RETRY_S"
    _mod.now_ms = lambda: _ms + 61_000
    _full["dedicated"] = False
    _mod.step("q")
    _q = _mod.load("q")
    assert _q["state"] == "booting" and _q["box"]["type"] == "ccx33" and _q.get("fell_back"), f"check: {_mod.NAME} rents once there's room"
    assert _q["delete_by"] == _ms + 61_000 + 2 * 3_600_000 or _mod is fea, f"check: {_mod.NAME} delete-by counts from the rent"
    assert _mod.state["failed"] == 0, f"check: {_mod.NAME} counts waiting as no failure"
    _full.update(shared=True, dedicated=True)
    _mod.save(dict(_st, id="q2", name="q2", tried_at=_ms))
    assert _mod.delete("q2")["cost"] == 0 and _mod.load("q2")["state"] == "deleted", f"check: {_mod.NAME} deletes a waiting study"
    _mod.save(dict(_st, id="q3", name="q3", tried_at=_ms, waiting_until=_ms + 1000, waiting_why="shared core limit exceeded"))
    _mod.step("q3")
    assert _mod.load("q3")["state"] == "failed" and _mod.load("q3")["cost"] == 0, f"check: {_mod.NAME} gives up past its wait"
print("capacity: fallback, queue, rent once there's room")
