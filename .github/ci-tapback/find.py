# find.py <label> [type]: the center "x y" of the last element with this label (and type) in the AX
# tree on stdin; exits 1 when there's none.
import json, sys
label, want = sys.argv[1], (sys.argv[2] if len(sys.argv) > 2 else None)
hits = []
def walk(n):
    if isinstance(n, list):
        for c in n: walk(c)
    elif isinstance(n, dict):
        f = n.get("frame")
        if n.get("AXLabel") == label and f and (want is None or n.get("type") == want):
            hits.append(f)
        walk(n.get("children") or [])
try:
    walk(json.load(sys.stdin))
except Exception:
    sys.exit(1)
if not hits: sys.exit(1)
f = hits[-1]
print(round(f["x"] + f["width"] / 2), round(f["y"] + f["height"] / 2))
