"""Which piece of work a folder of outputs is for: `.sb-work` in it names the work (a task's thread) that asked for it, so
the Mac's disk upkeep (the macOS extension's) counts it against that work's budget and tells the work when what it keeps
grows past it."""

import contextlib
import os

CALLER = "ax.switch/caller"
MARK = ".sb-work"


def work_of(ctx):
    """The work that asked for a tool call: Switch's caller in its meta, else the shim's."""
    meta = getattr(ctx, "meta", None) or {}
    caller = meta.get(CALLER) or {}
    return caller.get("thread") or getattr(ctx, "work", None)


def mark(folder, work):
    """Names `work` in `folder`. Nothing when no work asked (a test, a widget)."""
    if not work or not os.path.isdir(folder):
        return
    with contextlib.suppress(OSError):
        with open(os.path.join(folder, MARK), "w") as f:
            f.write(work)
