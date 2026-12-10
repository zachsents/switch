"""python3 test_workers.py (in bun run check): every worker the extension launches under `python -I` finds the modules
beside it.

-I leaves the script's own folder off sys.path, so each worker puts it there itself before importing a sibling. The
regression it holds: 1c93964c imported refusal.py above that line in mesh_worker.py and photo_worker.py, and every mesh
and photo job failed with "No module named 'refusal'" (8db9a08f fixed the order). Two checks: each worker launched as
the extension launches it, from another folder, never stops on a sibling it can't find; and, since a machine without
the workers' packages (numpy...) stops earlier than some sibling imports, each sibling import in the source comes after
the line that puts the folder on the path.
"""
import ast
import os
import re
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
# What the extension starts with -I: mesh.py's run_worker, photo.py's worker, variants.py's run of one variant.
WORKERS = ["mesh_worker.py", "photo_worker.py", "variants.py"]
siblings = {f[:-3] for f in os.listdir(HERE) if f.endswith(".py")}


def path_line(tree):
    """The line of the first sys.path.insert(0, ...) at the top level, or None."""
    for node in tree.body:
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):
            f = node.value.func
            if isinstance(f, ast.Attribute) and f.attr == "insert" and ast.unparse(f.value) == "sys.path":
                return node.lineno
    return None


for name in WORKERS:
    path = os.path.join(HERE, name)
    tree = ast.parse(open(path).read(), name)
    local = []
    for node in tree.body:  # top-level imports run at launch; ones inside functions run once the path is set
        if isinstance(node, ast.Import):
            local += [(node.lineno, a.name) for a in node.names if a.name.split(".")[0] in siblings]
        elif isinstance(node, ast.ImportFrom) and node.module and node.module.split(".")[0] in siblings:
            local.append((node.lineno, node.module))
    if local:
        at = path_line(tree)
        assert at is not None, f"{name} imports {', '.join(m for _, m in local)} beside it but never puts its folder on sys.path"
        early = [f"{m} (line {n})" for n, m in local if n < at]
        assert not early, f"{name} imports {', '.join(early)} before putting its folder on sys.path (line {at})"

    with tempfile.TemporaryDirectory() as cwd:
        p = subprocess.run([sys.executable, "-I", path], cwd=cwd, input="", capture_output=True, text=True, timeout=120)
    said = p.stdout + p.stderr
    for missing in re.findall(r"No module named '([\w.]+)'", said):
        assert missing.split(".")[0] not in siblings, f"{name} under -I can't find {missing}.py beside it:\n{said[-1500:]}"

print(f"workers: {', '.join(WORKERS)} find their siblings under -I")
