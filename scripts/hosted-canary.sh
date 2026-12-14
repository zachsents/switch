#!/bin/bash
# Exercise the compiled release on generated data only. The large replay stays on
# the runner. Only a small synthetic log goes in the artifact for the on-host boot.
set -euo pipefail
root=$(mktemp -d)
trap 'if [ -n "${child:-}" ]; then kill "$child" 2>/dev/null || true; fi; rm -rf "$root"' EXIT
export SWITCH_DIR="$root/core" SWITCH_MACHINE=fixture SWITCH_HOST=127.0.0.1 SWITCH_PORT=18761 SWITCH_CANARY=true
mkdir -p "$SWITCH_DIR"
export SWITCH_BRAIN="$SWITCH_DIR/brain.db"
bin=$PWD/out/host-linux-x64/switch
python3 - "$SWITCH_BRAIN" out/canary.db <<'PY'
import sqlite3, sys, time
for path, batches in zip(sys.argv[1:], (50000, 128)):
    db = sqlite3.connect(path)
    db.execute("""CREATE TABLE events (
      seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, time INTEGER NOT NULL,
      type TEXT NOT NULL, v INTEGER NOT NULL, source TEXT NOT NULL, payload TEXT NOT NULL)""")
    now = int(time.time()*1000)
    import json
    def add(t, payload):
        n = db.execute("SELECT coalesce(max(seq),0)+1 FROM events").fetchone()[0]
        db.execute("INSERT INTO events VALUES(?,?,?,?,1,?,?)",
                   (n, "fixture-"+str(n), now-batches*3+n, t, "agent", json.dumps(payload)))
        return n
    for i in range(32):
        add("space.created", dict(id="room"+str(i), name="Room "+str(i), parent="home", ephemeral=False, about=""))
    for i in range(batches):
        seq = add("message.posted", dict(space="room"+str(i%32), text="Synthetic update "+str(i)))
        add("triage.decided", dict(rule="example", at=0.75, records=[dict(seq=seq,p=0.1)], verdict="rest", ms=1, cost=0))
    db.commit()
    db.close()
PY
"$bin" prepare
"$bin" >"$root/serve.log" 2>&1 &
child=$!
# Same snapshot and widget probe as the on-host gate. No subscriptions, no turns.
started=$SECONDS
for attempt in {1..75}; do
  if bun scripts/health.ts "http://127.0.0.1:$SWITCH_PORT" >"$root/report" 2>&1; then
    cat "$root/report"
    grep -Eq 'snapshot at seq [1-9][0-9]{5,} ' "$root/report"
    [ "$((SECONDS-started))" -le 15 ]
    exit 0
  fi
  kill -0 "$child" 2>/dev/null || break
  sleep 0.2
done
tail -20 "$root/serve.log"
cat "$root/report"
exit 1
