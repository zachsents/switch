// Replays the supervisor (packages/core/src/supervise-replay.ts) over a window of a whole brain's
// past and prints each raise. Slow on a full brain (minutes): check a matcher's change against
// packages/core/src/false-positives.test.ts and supervise-fixture.test.ts first, which replay the
// tasks it once flagged wrongly in seconds.
//   bun scripts/supervise-replay.ts <brain.db> [--from HH:MM] [--to HH:MM] [task-… …]
// The window is of the brain's last day, local time; by default, the last two hours.
import { Database } from "bun:sqlite"
import { copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"

import { replay } from "../packages/core/src/supervise-replay.ts"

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
  const raised = replay(db, from, to, only)
  for (const r of raised) {
    console.log(`${clock(r.at)} ${r.id}`)
  }
  console.log(`${clock(from)} to ${clock(to)}: ${raised.length} raised`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
