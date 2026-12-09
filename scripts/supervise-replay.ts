// Replays the supervisor over a window of a brain's past, minute by minute, as its worker runs:
// each minute it closes what's over or gone, then raises each finding not already open, as if every
// task's goal showed as it goes (the decision model's call, taken as yes). Prints each raise. Check a
// matcher's change against packages/core/src/false-positives.test.ts first: it runs in a second.
//   bun scripts/supervise-replay.ts <brain.db> [--from HH:MM] [--to HH:MM] [task-… …]
// The window is of the brain's last day, local time; by default, the last two hours.
import { Database } from "bun:sqlite"
import { copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"

import { factsOf, findingsOf } from "../packages/core/src/supervise.ts"

const MIN = 60_000
const clock = (t: number) => new Date(t).toTimeString().slice(0, 5)

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { from: { type: "string" }, to: { type: "string" } },
})
const [source, ...only] = positionals
if (source === undefined) {
  throw new Error(
    "usage: bun scripts/supervise-replay.ts <brain.db> [--from HH:MM] [--to HH:MM] [task-…]",
  )
}
const dir = mkdtempSync(path.join(tmpdir(), "supervise-replay-"))
try {
  const file = path.join(dir, "brain.db")
  copyFileSync(source, file)
  const db = new Database(file)
  db.run("DELETE FROM surprises WHERE id LIKE 'task:%'")
  const last =
    db.query<{ t: number }, []>("SELECT max(time) AS t FROM events").get()?.t ?? Date.now()
  const on = (hhmm: string) => {
    const d = new Date(last)
    const [h = 0, m = 0] = hhmm.split(":").map(Number)
    d.setHours(h, m, 0, 0)
    return d.getTime()
  }
  const from = values.from === undefined ? last - 120 * MIN : on(values.from)
  const to = values.to === undefined ? last : on(values.to)
  const uptoAt = db.query<{ s: number | null }, [number]>(
    "SELECT max(seq) AS s FROM events WHERE time <= ?",
  )
  const raise = db.query<unknown, [string, string, number]>(
    `INSERT INTO surprises (id, space, thread, kind, text, status, times, raised_at, seq)
       VALUES (?, '', ?, 'other', '', 'open', 1, ?, 0)
     ON CONFLICT (id) DO UPDATE SET status = 'open', times = times + 1, raised_at = excluded.raised_at`,
  )
  const settle = db.query<unknown, [string]>(
    "UPDATE surprises SET status = 'resolved' WHERE id = ?",
  )
  // A task ran from its first entry to its last: running then, whatever its status says now.
  const spans = db
    .query<{ thread: string; a: number; b: number }, []>(
      `SELECT t.thread, min(e.time) AS a, max(e.time) AS b FROM threads t
         JOIN thread_items i ON i.thread = t.thread JOIN events e ON e.seq = i.seq
       WHERE t.thread LIKE 'task-%' GROUP BY t.thread`,
    )
    .all()
  let raised = 0
  for (let now = from; now <= to; now += MIN) {
    const running = spans.filter((s) => s.a <= now && now <= s.b).map((s) => s.thread)
    const f = factsOf(db, now, uptoAt.get(now)?.s ?? 0, running)
    for (const id of [...f.over, ...f.gone]) {
      settle.run(id)
    }
    const open = new Set(f.open)
    const shows = new Map(f.running.map((t) => [t.thread, 1]))
    for (const x of findingsOf({ ...f, pairs: [] }, now, new Map(), shows)) {
      if (open.has(x.id) || (only.length > 0 && !only.includes(x.task))) {
        continue
      }
      raise.run(x.id, x.task, now)
      raised += 1
      console.log(`${clock(now)} ${x.id}`)
    }
  }
  console.log(`${clock(from)} to ${clock(to)}: ${raised} raised`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
