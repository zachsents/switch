"""python3 test_part_cache.py (in bun run check): a part's built models stay under the cache's size cap, the least
recently used going first, and a params file changed only in how the model is shown (its title, material, color) builds
nothing new.

The regression it holds: a test loop renamed one part every round, so each rebuild of the same values kept another
~17 MB model (the key hashed the params file whole, title and all), and the cache, capped only at 400 models, took
3.8 GB in 19 minutes and left its Mac's disk 2.6 GB free. No builder or core is needed: builds are stubbed.
"""
import json
import os
import shutil
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
TMP = tempfile.mkdtemp(prefix="part-cache-")
os.environ["SB_HOME"] = os.path.join(TMP, "home")

import part  # noqa: E402

MB = 1024 * 1024
built = []


class Stub:
    """A builder that writes a 1 MB model and counts what it built."""

    def run(self, script, args, cwd, env=None):
        given, out = args
        with open(given, encoding="utf-8") as f:
            built.append(json.load(f))
        with open(out, "wb") as f:
            f.write(b"\0" * MB)
        return {"code": 0, "ms": 1}


part._put_blob = lambda path: "/blobs/stub"


def cache_bytes():
    total = 0
    for root, _, files in os.walk(part._cache()):
        total += sum(os.path.getsize(os.path.join(root, n)) for n in files)
    return total


try:
    folder = os.path.join(TMP, "brick")
    os.makedirs(folder)
    script = os.path.join(folder, "build.py")
    params = os.path.join(folder, "params.json")
    with open(script, "w") as f:
        f.write("# stub\n")

    def write(title, color="#9a9a9a"):
        data = {"_title": title, "_material": "pla", "_color": color,
                "depth_mm": {"value": 5, "min": 0, "max": 100, "step": 1}}
        with open(params, "w") as f:
            json.dump(data, f)
        return data

    # A new title (or color) over the same geometry is the same model.
    data = write("Fair a")
    first = part.build(script, params, data, {"depth_mm": 5}, builder=Stub())
    assert first.get("cached") is False, first
    data = write("Fair b", color="#ff0000")
    again = part.build(script, params, data, {"depth_mm": 5}, builder=Stub())
    assert again.get("cached") is True, f"check: a new title alone built the same values again ({len(built)} builds)"
    assert len(built) == 1, built

    # A size cap: 40 sets of 1 MB under a 10 MB cap keep at most 10 MB, the newest and the most recently used.
    part.CACHE_BYTES = 10 * MB
    data = write("Fair a")
    for depth in range(10, 50):
        out = part.build(script, params, data, {"depth_mm": depth}, builder=Stub())
        assert out.get("cached") is False and os.path.isfile(out["model"]), out
        if depth == 41:
            time.sleep(0.02)
            used = part.build(script, params, data, {"depth_mm": 33}, builder=Stub())  # 33 used again, so kept
        time.sleep(0.02)  # distinct mtimes
    size = cache_bytes()
    assert size <= part.CACHE_BYTES, f"check: the part cache holds {size / MB:.1f} MB over its {part.CACHE_BYTES / MB:.0f} MB cap"
    assert part._built(part._key(script, data, {"depth_mm": 49}, False)), "check: the newest build was swept"
    assert used.get("cached") is True, used
    assert part._built(part._key(script, data, {"depth_mm": 33}, False)), "check: a set used lately went before older ones"
    assert not part._built(part._key(script, data, {"depth_mm": 34}, False)), "check: an old set unused stayed"

    # A build left half done (a restart cut it off) goes once it's old.
    stale = os.path.join(part._cache(), "dead.building")
    os.makedirs(stale)
    with open(os.path.join(stale, "model.stl"), "wb") as f:
        f.write(b"\0" * MB)
    old = time.time() - 2 * 3600
    os.utime(stale, (old, old))
    part._sweep()
    assert not os.path.exists(stale), "check: an abandoned .building folder stayed"
    print(f"part cache: {cache_bytes() / MB:.1f} MB under a {part.CACHE_BYTES / MB:.0f} MB cap, a retitle cached")
finally:
    shutil.rmtree(TMP, ignore_errors=True)
