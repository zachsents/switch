// The wake rules are read by name from the `memories_name` index, never by reading every live
// memory's row (Nov 25: ~1,500 pages a call, 7 to 55 s once a deploy's read of a brain-sized file
// had pushed them out of the disk cache).
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { spacesConfig } from "@switch/brain"

import { memories } from "./memory.ts"
import { LIVE_RULES } from "./rules.ts"

const brain = () => {
  const db = new Database(":memory:", { strict: true })
  for (const p of spacesConfig.projections) {
    db.run(p.create)
  }
  db.run(memories.create)
  db.run(memories.indexes ?? "")
  return db
}

test("they're found from the name index, not a read of every live memory", () => {
  const db = brain()
  const plan = db
    .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${LIVE_RULES}`)
    .all()
    .map((r) => r.detail)
  expect(plan).toContain(
    "SEARCH memories USING INDEX memories_name (status=? AND name>? AND name<?)",
  )
})
