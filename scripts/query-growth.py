"""Hosted only. Compare work, not runner speed, with ten times the unrelated data."""
from math import ceil
from pathlib import Path
import re
import sqlite3
from time import perf_counter


def statement(file, prefix):
    source = Path("packages", file).read_text()
    (sql,) = re.findall('"(SELECT ' + re.escape(prefix) + '[^"]+)"', source)
    return sql


usage = statement("core/src/usage.ts", "time, payload FROM events INDEXED BY ")
rule = statement("autonomy/src/memory.ts", "id, description, body, scope FROM memories ")
brain = Path("packages/brain/src/brain.ts").read_text()
db = sqlite3.connect(":memory:")
db.executescript("""
CREATE TABLE events(seq INTEGER PRIMARY KEY, time INTEGER, type TEXT, payload TEXT);
CREATE TABLE memories(id TEXT PRIMARY KEY, description TEXT, body TEXT,
                      scope TEXT, type TEXT, status TEXT);
""")
for name in ("events_time_type", "events_type"):
    db.execute(re.search("CREATE INDEX IF NOT EXISTS " + name + " [^;]+;", brain)[0])
db.executemany("INSERT INTO events(time,type,payload) VALUES(?,'account.state',?)",
               ((i % 40, str(i)) for i in range(256)))
ids = [(str(i),) for i in range(32)]
db.executemany("INSERT INTO memories VALUES(?, '', 'match', 'global', ?, ?)",
               ((key, 'project' if key == '2' else 'user',
                 'held' if key == '1' else 'live') for key, in ids))


def before_rules():
    rows = {r[0]: r for r in db.execute("SELECT * FROM memories WHERE status='live' ORDER BY id")}
    return [rows[k][:4] for k, in ids if k in rows and rows[k][4] in ('user', 'feedback')]


def after_rules():
    return [row for key in ids for row in db.execute(rule, key)]


def measure(label, fn):
    # Count VM instructions in addition to timing. Do not include callbacks in timings.
    steps = 0

    def count():
        nonlocal steps
        steps += 1
        return 0

    db.set_progress_handler(count, 1)
    result = fn()
    db.set_progress_handler(None, 0)
    times = []
    for _ in range(24):
        start = perf_counter()
        fn()
        times.append(1000 * (perf_counter() - start))
    times.sort()
    print(label, "instructions", steps, "p50/p95/max ms",
          *(round(times[ceil(len(times)*p)-1], 3) for p in (.5, .95, 1)),
          "ops/s", round(1000 * len(times) / sum(times), 1))
    return result, steps


limits = {}
previous = 0
for size in (10000, 100000):
    print("Unrelated events:", size)
    db.executemany("INSERT INTO events(time,type,payload) VALUES(20,'other','')",
                   (() for _ in range(previous, size)))
    db.executemany("INSERT INTO memories VALUES(?, '', zeroblob(512), 'global','user','live')",
                   (("other" + str(i),) for i in range(previous//10, size//10)))
    previous = size
    for name, old, new in (
        ("usage", lambda: db.execute("SELECT time,payload FROM events INDEXED BY events_time_type "
                                     "WHERE time>=? AND type='account.state' ORDER BY time", (10,)).fetchall(),
         lambda: db.execute(usage, (10,)).fetchall()),
        ("rule lookup", before_rules, after_rules),
    ):
        expected, baseline = measure(name + " original", old)
        actual, work = measure(name + " current", new)
        assert actual == expected and actual, name
        assert work < baseline, name
        assert work <= limits.setdefault(name, work * 1.1), name
