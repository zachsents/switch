// Opening a populated brain is in the deploy's outage window. Even IF NOT EXISTS
// builds an absent index in one writer transaction over the entire event log.
import { Database } from "bun:sqlite"

const source = await Bun.file(new URL("../packages/brain/src/brain.ts", import.meta.url)).text()
const schema = /const SCHEMA = `(?<sql>[^\u0060]+)`/u.exec(source)?.groups?.sql
if (schema === undefined || schema === "") {
  throw new Error("Cannot check the brain's startup schema")
}
const existing = new Set([
  "events_type",
  "events_time",
  "events_time_type",
  "events_permissions",
  "events_attention",
  "events_ended_spend",
  "events_woken_turns",
])
const db = new Database(":memory:")
db.run(schema)
const indexes = db.query<{ name: string }, []>(
  "SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='events' AND sql IS NOT NULL",
)
for (const { name } of indexes.all()) {
  if (!existing.has(name)) {
    throw new Error(
      `${name}: no new full event index at startup. Reuse an index or backfill a separate lookup in batches while sends continue.`,
    )
  }
}
db.close()
