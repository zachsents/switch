"""part: a parametric model live in a widget. Its params file's knobs are the widget's controls (sliders, toggles,
choices), and each change is built by its build script on this machine and swapped into the 3D view in place.

The convention: one params file (JSON) and one build script beside it, run as `<python> build.py params.json out.stl`.
A param is a number, a boolean or a word, or an object {"value": …} that may also say how it's set:

    "chamfer_mm": {"value": 1.5, "min": 0.5, "max": 3, "step": 0.5}      a slider (its unit from _mm, _deg or "unit")
    "taper_deg":  {"value": 6, "min": 0, "max": 12, "step": 0.5, "label": "Taper"}
    "handle":     true                                                    a toggle
    "finish":     {"value": "matte", "choices": ["matte", "silk"]}        a choice

A number without min and max, and keys starting with "_", stay as they are. "_title", "_material" (pla, petg, silk,
resin, clay, terracotta, ceramic, aluminum, steel, brass, copper, rubber, wax), "_color" and "_layer_mm" say how the
model is shown. "_preview": true says the script builds a quick, coarser look (fewer layers, no measuring) when its
environment has PART_PREVIEW=1, for a widget's drag.

Each set of values is built once: its model is kept by what built it (the script, the params file but how the model is
shown, and the values), the most recently used up to a size cap (CACHE_BYTES), and in the core's blobs, sent gzipped so
the core keeps it as viewers' copy. One build runs at a time per part, the newest values first; a call whose values were
overtaken answers `stale`. Builds run in a warm builder (part_zygote.py) that has the script's modules imported already,
so a script builds in its own process (runpy, not a subprocess of a fresh Python, which pays for its imports every
build). A widget's values not built yet answer a quick look (`draft`) when the script makes one; the same values asked
again (they rested) build exactly. Once a set is built for the user, each slider's next step either way (and each toggle
flipped) is built ahead in a second builder, so a step from where it rests is already there; each part open keeps its
own sets to build ahead, and the parts take turns in that builder. The values the user lands on are told as
`analysis.part` once they've rested a moment; the agent's own (part_set) at once. Kept to Python 3.9.
"""

import copy
import gzip
import hashlib
import json
import math
import os
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request

import sbmcp
from server import app, config, part_home

HERE = os.path.dirname(os.path.abspath(__file__))
BASIC = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json"
UNITS = (("_mm", "mm"), ("_deg", "°"), ("_pct", "%"), ("_cm", "cm"), ("_in", "in"))
REST_S = 1.5
"""How long the user's values rest before they're told."""
TIMEOUT_S = 180
KEEP = 400
"""Built models kept, at most, the most recently used first."""
CACHE_BYTES = 2 * 1024**3
"""Built models kept, at most this many bytes all told (config's part_cache_gb otherwise). 2 GB: a model is 1-20 MB, so
this holds a hundred or more of the largest, several parts' worth of their sets built ahead; each is in the core's
blobs too, so one swept costs only a rebuild of a second or so; and it shares a Mac's disk with everything else."""
SHOWN = ("_title", "_material", "_color", "_layer_mm")
"""Params-file keys that only say how the model is shown: a change to one alone builds nothing new."""
AHEAD = 16
"""Sets of values built ahead of the user, at most, around where they rest."""
LIGHT_GZ = 4 * 1024 * 1024
"""A model's gzip the core keeps as viewers' copy, at most (the core's light-size.ts)."""

app.event("part", "A parametric part's values: what the user landed on in its widget, or the agent set",
          stream="parts", kind="observation")


def _python():
    """The build's Python: config's part_python, else mesh-python, else python3."""
    given = config().get("part_python")
    if given:
        return [os.path.expanduser(given)]
    found = shutil.which("mesh-python") or os.path.expanduser("~/.local/bin/mesh-python")
    return [found] if os.access(found, os.X_OK) else ["python3"]


# The script's knobs


def _paths(script, params=None):
    script = os.path.abspath(os.path.expanduser(script))
    if os.path.isdir(script):
        script = os.path.join(script, "build.py")
    params = os.path.abspath(os.path.expanduser(params)) if params else os.path.join(os.path.dirname(script), "params.json")
    if not os.path.isfile(script):
        raise sbmcp.Refused(f"No build script at {script}")
    if not os.path.isfile(params):
        raise sbmcp.Refused(f"No params file at {params}")
    return script, params


def _read(params):
    with open(params, encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise sbmcp.Refused(f"{params} isn't a JSON object")
    return data


def _words(key):
    for suffix, _ in UNITS:
        if key.endswith(suffix):
            key = key[: -len(suffix)]
    words = key.replace("_", " ").strip()
    return words[:1].upper() + words[1:]


def _unit(key, meta):
    if meta.get("unit") is not None:
        return str(meta["unit"])
    return next((u for suffix, u in UNITS if key.endswith(suffix)), "")


def controls(data):
    """The params file's knobs: (sliders, toggles, choices), each in the file's order, with its value."""
    sliders, toggles, choices = [], [], []
    for key, raw in data.items():
        if key.startswith("_"):
            continue
        meta = raw if isinstance(raw, dict) else {}
        value = raw.get("value") if isinstance(raw, dict) else raw
        label = str(meta.get("label") or _words(key))
        if isinstance(value, bool):
            toggles.append({"key": key, "label": label, "value": value})
        elif isinstance(meta.get("choices"), list) and meta["choices"]:
            options = [{"label": str(c), "value": str(c)} for c in meta["choices"]]
            choices.append({"key": key, "label": label, "value": [str(value)], "options": options})
        elif isinstance(value, (int, float)) and meta.get("min") is not None and meta.get("max") is not None:
            lo, hi = float(meta["min"]), float(meta["max"])
            step = float(meta.get("step") or 0) or _step(lo, hi)
            steps = max(1, round((hi - lo) / step))
            sliders.append({"key": key, "label": label, "value": value, "min": lo, "max": hi, "steps": steps,
                            "unit": _unit(key, meta), "whole": isinstance(value, int) and float(step).is_integer()})
    return sliders, toggles, choices


def _step(lo, hi):
    """A round step, about a hundredth of the range: 1, 2 or 5 times a power of ten."""
    span = max(hi - lo, 1e-9) / 100
    power = 10 ** int(f"{span:e}".split("e")[1])
    return next(m * power for m in (1, 2, 5, 10) if m * power >= span)


def defaults(data):
    """Every knob's value as the params file has it."""
    sliders, toggles, choices = controls(data)
    values = {s["key"]: s["value"] for s in sliders}
    values.update({t["key"]: t["value"] for t in toggles})
    values.update({c["key"]: c["value"][0] for c in choices})
    return values


def _coerce(key, value, data):
    """A value as its param holds one: a slider's number (whole when it was), a toggle's boolean, a choice as written."""
    raw = data.get(key)
    meta = raw if isinstance(raw, dict) else {}
    was = meta.get("value") if isinstance(raw, dict) else raw
    if isinstance(was, bool):
        return bool(value)
    if isinstance(meta.get("choices"), list):
        if isinstance(value, list):
            value = value[0] if value else was
        for c in meta["choices"]:
            if str(c) == str(value):
                return c
        raise sbmcp.Refused(f"{key}: {value!r} isn't one of {meta['choices']}")
    if isinstance(was, (int, float)):
        v = float(value)
        if meta.get("min") is not None:
            v = max(float(meta["min"]), v)
        if meta.get("max") is not None:
            v = min(float(meta["max"]), v)
        return int(round(v)) if isinstance(was, int) and float(v).is_integer() else round(v, 6)
    return value


def _merge(data, values):
    """The params file with these values in it, as the script reads one."""
    out = copy.deepcopy(data)
    for key, value in values.items():
        if key not in out:
            raise sbmcp.Refused(f"No param {key}")
        value = _coerce(key, value, data)
        if isinstance(out[key], dict):
            out[key]["value"] = value
        else:
            out[key] = value
    return out


# State: each part's values, by its script


_lock = threading.Lock()
_parts = {}  # script -> {"values", "want", "lock", "rest"}


def _state_file():
    return os.path.join(part_home("part"), "parts.json")


def _load_state():
    try:
        with open(_state_file(), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def _save_state():
    kept = {s: {"values": p["values"]} for s, p in _parts.items() if p.get("values") is not None}
    tmp = _state_file() + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(kept, f)
    os.replace(tmp, _state_file())


def _part(script):
    with _lock:
        if not _parts:
            for s, p in _load_state().items():
                _parts[s] = _fresh(p.get("values"))
        return _parts.setdefault(script, _fresh(None))


def _fresh(values):
    """A part's state: its values, the newest call's stamp, its build's lock, its told timer, the values the widget
    last asked for, its generation (each user's call moves it, so builds ahead stop) and the knob the user last moved."""
    return {"values": values, "want": None, "lock": threading.Lock(), "rest": None, "asked": None, "gen": 0,
            "moved": None}


def _current(script, data):
    """The part's values now: the file's, with those set since that the file still has."""
    values = defaults(data)
    kept = _part(script)["values"] or {}
    for key, value in kept.items():
        if key in values:
            try:
                values[key] = _coerce(key, value, data)
            except ValueError:
                pass
    return values


# Building


class _Builder:
    """A warm builder for one Python: started on its first build, again if it died. `nice` is how far it gives way
    to the machine's own work."""

    def __init__(self, nice):
        self.nice = nice
        self.proc = None
        self.lock = threading.Lock()
        self.seq = 0

    def _start(self):
        env = dict(os.environ, OBJC_DISABLE_INITIALIZE_FORK_SAFETY="YES", PYTHONUNBUFFERED="1")
        self.proc = subprocess.Popen([*_python(), "-u", os.path.join(HERE, "part_zygote.py")], stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=env,
                                     preexec_fn=lambda: os.nice(self.nice))
        first = self.proc.stdout.readline()
        if '"ready"' not in first:
            raise RuntimeError("The builder didn't start")

    def run(self, script, args, cwd, env=None):
        with self.lock:
            if self.proc is None or self.proc.poll() is not None:
                self._start()
            self.seq += 1
            job = {"id": self.seq, "script": script, "args": args, "cwd": cwd, "env": env or {}}
            self.proc.stdin.write(json.dumps(job) + "\n")
            self.proc.stdin.flush()
            self._killed = False
            timer = threading.Timer(TIMEOUT_S, self._kill)  # periodic: a one-shot deadline on one build
            timer.start()
            try:
                line = self.proc.stdout.readline()
            finally:
                timer.cancel()
            if not line:
                self.proc = None
                raise RuntimeError(f"The build ran past {TIMEOUT_S} s" if self._killed else "The builder stopped")
            return json.loads(line)

    _killed = False

    def _kill(self):
        self._killed = True
        if self.proc and self.proc.poll() is None:
            self.proc.kill()


_now = _Builder(nice=5)
"""The user's and the agent's builds."""
_ahead = _Builder(nice=15)
"""Builds ahead of the user, out of the way of theirs."""


def _key(script, data, values, preview):
    """A set's key: the script, the params file but how it's shown (SHOWN), the values, the build's Python."""
    h = hashlib.sha256()
    with open(script, "rb") as f:
        h.update(f.read())
    h.update(json.dumps({k: v for k, v in data.items() if k not in SHOWN}, sort_keys=True).encode())
    h.update(json.dumps(values, sort_keys=True).encode())
    h.update(json.dumps(_python()).encode())
    if preview:
        h.update(b"preview")
    return h.hexdigest()[:32]


def _cache():
    return part_home(os.path.join("part", "cache"))


def _viewed(stl):
    """A binary STL as viewers get it: its facets' normals zero, as STL allows (each viewer works them out from the
    corners), so it zips to about three quarters. Anything else as it is."""
    n = int.from_bytes(stl[80:84], "little") if len(stl) >= 84 else -1
    if len(stl) != 84 + 50 * n:
        return stl
    out = bytearray(stl)
    zero = bytes(12)
    for at in range(84, len(out), 50):
        out[at:at + 12] = zero
    return bytes(out)


def _put_blob(path):
    """The core's blob of a model, the viewers' copy (_viewed), sent gzipped (kept by the core as viewers' copy too)
    when that's small enough: its route, /blobs/<hash>. The model itself stays as built, at its path."""
    core = os.environ.get("SWITCH_CORE") or "http://127.0.0.1:4871"
    token = os.environ.get("SWITCH_TOKEN")
    url = urllib.parse.urljoin(core, "/blobs") + (f"?token={urllib.parse.quote(token)}" if token else "")
    with open(path, "rb") as f:
        body = _viewed(f.read())
    headers = {"content-type": "application/octet-stream"}
    zipped = gzip.compress(body, compresslevel=1, mtime=0)
    if len(zipped) <= LIGHT_GZ:
        body = zipped
        headers["content-encoding"] = "gzip"
    request = urllib.request.Request(url, data=body, method="PUT", headers=headers)
    with urllib.request.urlopen(request, timeout=60) as r:
        said = json.loads(r.read())
    return f"/blobs/{said['hash']}"


def _facts(out):
    """The last JSON object the script printed (its volume, size, …), if any."""
    try:
        with open(out, encoding="utf-8", errors="replace") as f:
            lines = f.read().splitlines()
    except OSError:
        return None
    for line in reversed(lines):
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            try:
                return json.loads(line)
            except ValueError:
                continue
    return None


def _tail(path, n=1200):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()[-n:].strip()
    except OSError:
        return ""


_making = {}  # key -> threading.Event while it's being built
_making_lock = threading.Lock()


def _built(key):
    """A set's model as it was built before, or None."""
    folder = os.path.join(_cache(), key)
    try:
        with open(os.path.join(folder, "meta.json"), encoding="utf-8") as f:
            meta = json.load(f)
    except (OSError, ValueError):
        return None
    if not os.path.isfile(meta.get("model", "")):
        return None
    try:
        os.utime(folder)
    except OSError:
        pass
    return meta


def build(script, params, data, values, preview=False, builder=None):
    """This set of values built (or as it was built before): {model, src, ms, cached, facts}, or {error}. A preview
    is the script's quick look at them. A set being built already (ahead of the user) is waited for, not built
    twice."""
    key = _key(script, data, values, preview)
    # gap-filler: none at all: it waits on the Event the other build sets as it ends; TIMEOUT_S only bounds a stuck one
    while True:
        meta = _built(key)
        if meta:
            return {**meta, "cached": True}
        with _making_lock:
            making = _making.get(key)
            if making is None:
                _making[key] = threading.Event()
                break
        making.wait(TIMEOUT_S)
    try:
        return _make(key, script, data, values, preview, builder or _now)
    finally:
        with _making_lock:
            _making.pop(key).set()


def _make(key, script, data, values, preview, builder):
    folder = os.path.join(_cache(), key)
    work = folder + ".building"
    shutil.rmtree(work, ignore_errors=True)
    os.makedirs(work, mode=0o700)
    given = os.path.join(work, "params.json")
    with open(given, "w", encoding="utf-8") as f:
        json.dump(_merge(data, values), f, indent=1)
    out = os.path.join(work, "model.stl")
    started = time.monotonic()
    ran = builder.run(script, [given, out], work, {"PART_PREVIEW": "1"} if preview else None)
    built_ms = ran.get("ms", 0)
    if ran.get("code") != 0 or not os.path.isfile(out) or os.path.getsize(out) == 0:
        error = ran.get("error") or _tail(os.path.join(work, "err.log")) or _tail(os.path.join(work, "out.log")) or "No model came out"
        return {"error": error, "ms": built_ms}
    put_at = time.monotonic()
    src = _put_blob(out)
    total_ms = round((time.monotonic() - started) * 1000)
    put_ms = round((time.monotonic() - put_at) * 1000)
    meta = {"model": os.path.join(folder, "model.stl"), "src": src, "ms": built_ms, "put_ms": put_ms,
            "total_ms": total_ms, "preview": preview, "facts": _facts(os.path.join(work, "out.log"))}
    print(f"part: {_title(script, data)} {'preview' if preview else 'built'} in {built_ms} ms, "
          f"{os.path.getsize(out) // 1024} KB put in {put_ms} ms ({'ahead' if builder is _ahead else 'asked'})",
          file=sys.stderr, flush=True)
    with open(os.path.join(work, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f)
    shutil.rmtree(folder, ignore_errors=True)
    os.replace(work, folder)
    _sweep()
    return {**meta, "cached": False}


def _cap():
    try:
        return int(float(config()["part_cache_gb"]) * 1024**3)
    except (KeyError, TypeError, ValueError):
        return CACHE_BYTES


def _size(folder):
    total = 0
    for root, _, files in os.walk(folder):
        for n in files:
            try:
                total += os.path.getsize(os.path.join(root, n))
            except OSError:
                pass
    return total


def _sweep():
    """The most recently used builds stay, at most KEEP of them and _cap() bytes; the newest always. A build a restart
    cut off (its .building folder) goes once it's past TIMEOUT_S."""
    cache = _cache()
    try:
        names = os.listdir(cache)
    except OSError:
        return
    folders = []
    for n in names:
        path = os.path.join(cache, n)
        try:
            when = os.path.getmtime(path)
        except OSError:
            continue
        if n.endswith(".building"):
            with _making_lock:
                making = n[: -len(".building")] in _making
            if not making and time.time() - when > 2 * TIMEOUT_S:
                shutil.rmtree(path, ignore_errors=True)
            continue
        folders.append((when, path))
    folders.sort(reverse=True)
    cap, total = _cap(), 0
    for i, (_, path) in enumerate(folders):
        total += _size(path)
        if i and (i >= KEEP or total > cap):
            shutil.rmtree(path, ignore_errors=True)


# Ahead of the user


def _around(data, values, moved=None):
    """The sets one move from these: the slider last moved a step either way first (its next step is the likeliest),
    then each other slider's, each toggle flipped; then the slider last moved further out, a step at a time, as a drag
    goes on. Nearest first, at most AHEAD."""
    sliders, toggles, _ = controls(data)
    first, sets, further = [], [], []
    for s in sliders:
        # The slider's own stops either side (a value between two, as a params file may hold, goes to each).
        step = (s["max"] - s["min"]) / s["steps"]
        at = (values[s["key"]] - s["min"]) / step
        up, down = math.floor(at + 1e-6) + 1, math.ceil(at - 1e-6) - 1
        for k in (up, down):
            if 0 <= k <= s["steps"]:
                (first if s["key"] == moved else sets).append(
                    {**values, s["key"]: _coerce(s["key"], s["min"] + k * step, data)})
        if s["key"] == moved:
            for far in range(1, s["steps"]):
                for k in (up + far, down - far):
                    if 0 <= k <= s["steps"]:
                        further.append({**values, s["key"]: _coerce(s["key"], s["min"] + k * step, data)})
    for t in toggles:
        sets.append({**values, t["key"]: not values[t["key"]]})
    return (first + sets + further)[:AHEAD]


_plans = {}  # script -> {"gen", "params", "data", "sets"}: each part's sets still to build ahead
_turns = []  # the parts with sets to build, whose turn is next first
_plans_cv = threading.Condition()
_ahead_thread = []


def _plan(script, params, data, values):
    """Builds the sets around these values ahead, in place of any this part planned before. Each part keeps its own
    plan, and the parts take turns, a set each, so one being moved never starves another's; a new plan's first set
    goes next."""
    p = _part(script)
    sets = _around(data, values, p["moved"])
    with _plans_cv:
        _plans[script] = {"gen": p["gen"], "params": params, "data": data, "sets": sets}
        # Its nearest set goes next (the step the user is likeliest to take); then the parts take turns again.
        if script in _turns:
            _turns.remove(script)
        _turns.insert(0, script)
        _plans_cv.notify()
        if not _ahead_thread:
            _ahead_thread.append(threading.Thread(target=_build_ahead, daemon=True))
            _ahead_thread[0].start()


def _next_ahead():
    """The next set to build ahead: (script, plan, values) from the part whose turn it is, its turn passed on."""
    with _plans_cv:
        while True:
            for script in list(_turns):
                plan = _plans.get(script)
                if not plan or not plan["sets"] or _part(script)["gen"] != plan["gen"]:
                    # Done, or the user moved it since: its next plan comes with the build they asked for.
                    _turns.remove(script)
                    _plans.pop(script, None)
                    continue
                _turns.remove(script)
                _turns.append(script)
                return script, plan, plan["sets"].pop(0)
            _plans_cv.wait()


def _build_ahead():
    while True:
        script, plan, near = _next_ahead()
        try:
            built = build(script, plan["params"], plan["data"], near, builder=_ahead)
        except Exception as e:  # noqa: BLE001 - one that fails is built when it's asked for, and says why then
            print(f"part: ahead failed: {type(e).__name__}: {e}", file=sys.stderr, flush=True)
            built = {"error": str(e)}
        with _plans_cv:
            if _plans.get(script) is plan:
                if built.get("error"):
                    plan["sets"].clear()
                elif built.get("cached") and script in _turns:
                    # One built already cost nothing: the part keeps its turn.
                    _turns.remove(script)
                    _turns.insert(0, script)


# What the widget draws


def _show(data):
    material = str(data.get("_material") or "pla")
    layer = data.get("_layer_mm")
    return {"material": material, "color": str(data.get("_color") or ""),
            "layer": float(layer) if isinstance(layer, (int, float)) else None}


def _title(script, data):
    return str(data.get("_title") or os.path.basename(os.path.dirname(script)) or os.path.basename(script))


def state(script, params=None):
    """The part as its widget draws it, built for its values now."""
    script, params = _paths(script, params)
    data = _read(params)
    values = _current(script, data)
    sliders, toggles, choices = controls(data)
    for s in sliders:
        s["value"] = values[s["key"]]
    for t in toggles:
        t["value"] = values[t["key"]]
    for c in choices:
        c["value"] = [str(values[c["key"]])]
    p = _part(script)
    with p["lock"]:
        built = build(script, params, data, values)
    if not built.get("error"):
        _plan(script, params, data, values)
    title = _title(script, data)
    return {"script": script, "params": params, "title": title, "name": f"{title}.stl", "values": values,
            "sliders": sliders, "toggles": toggles, "choices": choices, "src": built.get("src", ""),
            "model": built.get("model"), "error": built.get("error", ""), "facts": built.get("facts"),
            "built_ms": built.get("ms"), **_show(data)}


def _told(script, title, values, model, by):
    app.emit("part", {"entity": f"part:{script}", "summary": f"{title}: " + ", ".join(f"{k} {v}" for k, v in values.items()),
                      "facts": {"script": script, "values": values, "model": model, "by": by}})


def change(script, values, params=None, by="user"):
    """Builds the part at these values (the rest as they are) and keeps them as its own: {src, model, ms} or {stale}.
    The user's values not built yet answer the script's quick look (draft) when it makes one, unless they're the
    values asked for last (they rested): those build exactly."""
    script, params = _paths(script, params)
    data = _read(params)
    now = _current(script, data)
    for key, value in values.items():
        if key not in now:
            raise sbmcp.Refused(f"No param {key} (its params: {', '.join(now)})")
        now[key] = _coerce(key, value, data)
    p = _part(script)
    stamp = time.monotonic()
    p["want"] = stamp
    asked = json.dumps(now, sort_keys=True)
    rested = p["asked"] == asked
    p["asked"] = asked
    if by == "user":
        p["gen"] += 1
        was = p["values"] or {}
        p["moved"] = next((k for k in now if k in was and was[k] != now[k]), p["moved"])
    draft = by == "user" and not rested and data.get("_preview") is True and not _built(_key(script, data, now, False))
    with p["lock"]:
        if p["want"] != stamp:
            return {"stale": True}
        built = build(script, params, data, now, preview=draft)
    if built.get("error"):
        return {"error": built["error"], "values": now}
    with _lock:
        p["values"] = now
        _save_state()
    title = _title(script, data)
    if draft:
        return {"src": built["src"], "name": f"{title}.stl", "values": now, "ms": built.get("ms"), "draft": True,
                "error": ""}
    if by == "user":
        if p["rest"]:
            p["rest"].cancel()
        # periodic: a one-shot debounce: told once the user's changes rest REST_S
        p["rest"] = threading.Timer(REST_S, _told, args=(script, title, now, built.get("model"), by))
        p["rest"].daemon = True
        p["rest"].start()
    else:
        _told(script, title, now, built.get("model"), by)
    _plan(script, params, data, now)
    return {"src": built["src"], "name": f"{title}.stl", "model": built["model"], "values": now, "ms": built.get("ms"),
            "cached": built.get("cached", False), "facts": built.get("facts"), "error": ""}


# Tools


@app.tool(name="part", read_only=True)
def part_tool(script: str, params: str = ""):
    """A parametric part: its controls and values now, and its model built at them (model: its STL here, src: its
    blob). script: its build script (or folder holding build.py); params: its params file (params.json beside it by
    default). Show it live with show_widget {app: "analysis", name: "part", input: {script}}: its knobs (params with
    min and max, booleans, choices) are sliders, toggles and choices, each change rebuilt here and swapped in place;
    what the user lands on comes as an analysis.part event."""
    return state(script, params or None)


@app.tool(name="part_set")
def part_set(script: str, values: dict, params: str = ""):
    """Sets a parametric part's values (by its params' keys; the rest stay), builds it and shows it in every widget of
    it: {src, model, values}. Its params file isn't changed."""
    return change(script, values, params or None, by="agent")


@app.tool(name="part_build")
def part_build(script: str, sliders: list = None, toggles: list = None, choices: list = None, params: str = ""):
    """The part widget's own: the values its controls hold, built and kept as the part's."""
    values = {}
    for c in [*(sliders or []), *(toggles or [])]:
        values[c["key"]] = c["value"]
    for c in choices or []:
        v = c.get("value")
        values[c["key"]] = v[0] if isinstance(v, list) and v else v
    return change(script, values, params or None, by="user")


app.widget("part", "Part", lambda: sbmcp.surface("part", [
    {"id": "root", "component": "Column", "catalogId": BASIC, "children": ["view", "sliders", "toggles", "choices"]},
    {"id": "view", "component": "Model", "src": {"@path": "/src"}, "name": {"@path": "/name"},
     "material": {"@path": "/material"}, "color": {"@path": "/color"}, "layer": {"@path": "/layer"},
     "error": {"@path": "/error"},
     "action": {"event": {"name": "part_build", "context": {
         "script": {"@path": "/script"}, "params": {"@path": "/params"}, "sliders": {"@path": "/sliders"},
         "toggles": {"@path": "/toggles"}, "choices": {"@path": "/choices"}}}}},
    {"id": "sliders", "component": "Column", "catalogId": BASIC, "children": {"componentId": "slider", "path": "/sliders"}},
    {"id": "slider", "component": "Slider", "catalogId": BASIC, "label": {"@path": "label"}, "value": {"@path": "value"},
     "min": {"@path": "min"}, "max": {"@path": "max"}, "steps": {"@path": "steps"}, "unit": {"@path": "unit"}},
    {"id": "toggles", "component": "Column", "catalogId": BASIC, "children": {"componentId": "toggle", "path": "/toggles"}},
    {"id": "toggle", "component": "CheckBox", "catalogId": BASIC, "label": {"@path": "label"}, "value": {"@path": "value"}},
    {"id": "choices", "component": "Column", "catalogId": BASIC, "children": {"componentId": "choice", "path": "/choices"}},
    {"id": "choice", "component": "ChoicePicker", "catalogId": BASIC, "label": {"@path": "label"},
     "value": {"@path": "value"}, "options": {"@path": "options"}, "variant": "mutuallyExclusive",
     "displayStyle": "chips"},
]), tool="part", refresh=["analysis.part"], jot="""
col gap:3
  model src:@src name:@name error:@error material:@material color:@color layer:@layer live !part_build args:script,params,sliders,toggles,choices
  col @sliders gap:2
    slider ^value min:^min max:^max steps:^steps unit:^unit "{^label}"
  col @toggles
    checkbox ^value "{^label}"
  col @choices
    segmented ^value options:^options "{^label}"
""")
