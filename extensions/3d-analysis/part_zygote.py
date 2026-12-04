"""part's builder: one Python that imports a build script's modules once and forks a child for each build, so a
build pays for its geometry and not for importing numpy, trimesh or manifold3d again (about a second each time).

Run in the build's Python (`python part_zygote.py`). It reads one job a line on stdin, {"id", "script", "args", "cwd",
"env"}, and answers one line on stdout, {"id", "code", "ms", "out", "err"}: the script run as __main__ with sys.argv
[script, *args] in a forked child, in cwd with env added to its environment, its output in files there. Kept to
Python 3.9.
"""

import ast
import importlib
import json
import os
import runpy
import sys
import time
import traceback

WARM = ("numpy", "trimesh", "manifold3d", "shapely", "scipy")
"""Imported before the first job: what most build scripts reach for."""

warmed = set()


def warm(names):
    for name in names:
        if name in warmed:
            continue
        warmed.add(name)
        try:
            importlib.import_module(name)
        except BaseException:  # noqa: BLE001 - a module that fails here fails in the child, where it's said
            pass


def imports_of(script):
    """The top-level modules a script imports, so the next fork has them warm."""
    try:
        with open(script, encoding="utf-8") as f:
            tree = ast.parse(f.read())
    except (OSError, SyntaxError, ValueError):
        return []
    names = []
    for node in tree.body:
        if isinstance(node, ast.Import):
            names.extend(a.name for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            names.append(node.module)
    return names


def run(job):
    script, cwd = job["script"], job["cwd"]
    out, err = os.path.join(cwd, "out.log"), os.path.join(cwd, "err.log")
    started = time.monotonic()
    pid = os.fork()
    if pid == 0:
        code = 1
        try:
            os.chdir(cwd)
            fd_out = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            fd_err = os.open(err, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            sys.stdout.flush()
            sys.stderr.flush()
            os.dup2(fd_out, 1)
            os.dup2(fd_err, 2)
            os.environ.update(job.get("env") or {})
            sys.argv = [script, *job.get("args", [])]
            sys.path.insert(0, os.path.dirname(script))
            try:
                runpy.run_path(script, run_name="__main__")
                code = 0
            except SystemExit as e:
                code = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
            except BaseException:  # noqa: BLE001
                traceback.print_exc()
                code = 1
        finally:
            sys.stdout.flush()
            sys.stderr.flush()
            os._exit(code)
    _, status = os.waitpid(pid, 0)
    code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else status >> 8
    return {"id": job["id"], "code": code, "ms": round((time.monotonic() - started) * 1000), "out": out, "err": err}


def main():
    warm(WARM)
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        job = json.loads(line)
        try:
            answer = run(job)
        except Exception as e:  # noqa: BLE001
            answer = {"id": job.get("id"), "code": -1, "ms": 0, "error": f"{type(e).__name__}: {e}"}
        print(json.dumps(answer), flush=True)
        # What this script imports is warm for its next build (after this one, so the first isn't held up by it).
        warm(imports_of(job["script"]))


if __name__ == "__main__":
    main()
