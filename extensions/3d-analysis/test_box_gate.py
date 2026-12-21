"""python3 test_box_gate.py (in bun run check): what box_gate/gate.py takes for heavy work, and who it lets in.

The day it holds: several tasks' test suites, builds and a database container ran on one box at once, each having
looked at the free memory first, and the kernel killed 161 processes, other tasks' among them."""
import os
import sys
import tempfile
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "box_gate"))
import gate  # noqa: E402

HEAVY = {
    "cd /root/work/a/b && bun install 2>&1 | tail -1; bash .tools/shots.sh 'A B' x=/y": ["bash .tools/shots.sh", "bun install"],
    "export A=1; bun --version; (time bun run check) 2>&1 | tail": ["bun run check"],
    "nohup setsid bash -c 'date; nice -n 5 bun test --parallel=3 ./tests > x 2>&1'": ["bun test"],
    "timeout 120 env CI=1 bun run e2e": ["bun run e2e"],
    "docker run -d --name x some/db": ["docker run x"],
    "tar xf - -C /root/work/a; timeout 200 bash /root/x.sh": ["bash /root/x.sh"],
    "for f in a b; do bunx playwright test $f; done": ["bunx playwright test"],
    "node_modules/.bin/next build": ["next build"],
    "A=$(bun run build)": ["bun run build"],
}
LOOKS = [
    "free -m; uptime", "ps -eo pid | grep -E 'bun|node' | head", "pgrep -af 'chrome|bun'", "docker ps -a",
    "bash -lc 'cat x'", "cat > a.ts <<'EOF'\nbun test\nEOF\nls", "psql $DATABASE_URL -c 'select 1'",
    "cat e2e/{a.ts,e2e/b.ts}", "for p in $(ls /proc); do c=$(readlink /proc/$p/cwd 2>/dev/null); done",
    "diff $(ls a/b.ts) /dev/null", "which bun node; ls ~/.bun/bin/bun", "awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo", "/usr/bin/grep x y",
]
for command, want in HEAVY.items():
    assert gate.verbs(command) == want, (command, gate.verbs(command))
for command in LOOKS:
    assert gate.verbs(command) == [], (command, gate.verbs(command))
assert gate.kind("cd /root/work/a/b && bun test", "/root") == gate.kind("bun test", "/root/work/a/b") == "/root/work/a/b: bun test"

GB = gate.GB
holds = {}  # what each run's cgroup holds
gate.DIR = tempfile.mkdtemp()
gate.used = lambda cgroup: holds.get(cgroup, 0)
gate.meminfo = lambda key: available[0]
available = [14 * GB]


def rec(ident, need, said=True, **more):
    return {"id": ident, "need": int(need * GB), "said": said, "light": False, "since": time.time(), "limit": int(need * GB), "started": time.time(), **more}


# a run let in a moment ago holds nothing yet, but what it asked for is spoken for
a, b = rec("a", 8), rec("b", 8)
assert gate.turn(a, [a], [], gate.room([]))
assert not gate.turn(b, [b], [a], gate.room([a])), "both 8 GB runs would be let in"
# once it holds its 8 GB, that's gone from what's available, not counted twice
available[0], holds[gate.scope("a")] = 6 * GB, 8 * GB
assert gate.room([a]) == 5 * GB
# a small one may pass one that doesn't fit, until that one has waited too long
c = rec("c", 2)
assert gate.turn(c, [b, c], [a], gate.room([a]))
b["since"] -= gate.OVERTAKE_S + 1
assert not gate.turn(c, [b, c], [a], gate.room([a]))
# nobody knows its need: alone, it starts in what there is; beside another heavy run it waits
available[0], holds = 5 * GB, {}
d = rec("d", 6, said=False)
assert gate.turn(d, [d], [], gate.room([])) and not gate.turn(d, [d], [rec("e", 1)], gate.room([rec("e", 1)]))
# it had all the room; another let in holds it to its need, or a little over what it already holds
f = rec("f", 4, said=False, limit=12 * GB)
assert gate.share(f) == 4 * GB
holds[gate.scope("f")] = 8 * GB
assert gate.share(f) == 10 * GB
# a server left up counts for what it has held, not for its guess
holds = {gate.scope("g"): GB}
g = rec("g", 6, said=False)
assert gate.may_take(g) == 5 * GB and gate.may_take({**g, "started": time.time() - 400}) == GB * 3 // 4
gate.alive = lambda rec: rec.get("going", True)
said = {**rec("g", 6), "started": time.time() - 400}  # a said need counts in full while the run goes, not for what it left
assert gate.may_take(said) == 5 * GB and gate.may_take({**said, "going": False}) == GB * 3 // 4
assert gate.guess(["bun install", "bun run check"]) == gate.GUESS_TESTS and gate.guess(["bun run build", "bunx playwright test"]) == gate.GUESS
print("box gate: heavy work told from looks, and a run let in only when its memory is there")
