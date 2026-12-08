// Replays the supervisor's task findings over a brain's past, minute by minute, as if every task's
// goal showed as it goes (the decision model's call, taken as yes): what it would raise, and when.
// Each finding is raised once, and taken as settled at once: only the supervisor's own rules hold
// back another about the same task.
//   bun scripts/supervise-replay.ts <brain.db> [task-… …]
import { Database } from "bun:sqlite"
import { copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { factsOf, findingsOf } from "../packages/core/src/supervise.ts"

const clock = (t: number) => new Date(t).toTimeString().slice(0, 8)

const [source, ...only] = process.argv.slice(2)
if (source === undefined) {
  throw new Error("usage: bun scripts/supervise-replay.ts <brain.db> [task-… …]")
}
const dir = mkdtempSync(path.join(tmpdir(), "supervise-replay-"))
try {
  const file = path.join(dir, "brain.db")
  copyFileSync(source, file)
  const db = new Database(file)
  db.run("DELETE FROM surprises WHERE id LIKE 'task:%'")
  const spans = db
    .query<{ thread: string; title: string; a: number; b: number }, []>(
      `SELECT t.thread, t.title, min(e.time) AS a, max(e.time) AS b FROM threads t
         JOIN thread_items i ON i.thread = t.thread JOIN events e ON e.seq = i.seq GROUP BY t.thread`,
    )
    .all()
    .filter((s) => only.length === 0 || only.includes(s.thread))
  const uptoAt = db.query<{ s: number }, [number]>(
    "SELECT max(seq) AS s FROM events WHERE time <= ?",
  )
  const raise = db.query(
    `INSERT OR REPLACE INTO surprises (id, space, thread, kind, text, status, times, raised_at, seq)
       VALUES (?, '', ?, 'other', '', 'resolved', 1, ?, 0)`,
  )
  for (const s of spans) {
    const raised: string[] = []
    for (let now = s.a + 60_000; now <= s.b; now += 60_000) {
      const f = factsOf(db, now, uptoAt.get(now)?.s ?? 0, [s.thread])
      const shows = new Map(f.running.map((t) => [t.thread, 1]))
      for (const x of findingsOf(
        { ...f, pairs: [], polls: [], queued: [] },
        now,
        new Map(),
        shows,
      )) {
        const kind = x.id.split(":")[1] ?? ""
        if (kind !== "serial" && kind !== "batching") {
          continue
        }
        const seen = db.query<{ n: number }, [string]>(
          "SELECT count(*) AS n FROM surprises WHERE id = ?",
        )
        if ((seen.get(x.id)?.n ?? 0) > 0) {
          continue
        }
        raise.run(x.id, s.thread, now)
        raised.push(`${clock(now)} ${kind}`)
      }
    }
    if (raised.length > 0 || only.length > 0) {
      console.log(`${s.thread} ${s.title}: ${raised.length === 0 ? "nothing" : raised.join(", ")}`)
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
