import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

import { prepare, run } from "./records-query.ts"

// The log's own indexes, as the brain creates them.
const brain = readFileSync(new URL("../../brain/src/brain.ts", import.meta.url), "utf8")
const index = (name: string) =>
  brain.match(new RegExp(`CREATE INDEX IF NOT EXISTS ${name} [^;]+;`, "u"))?.[0] ?? ""

const RECENT = 10_000_000

/** `old` records long before the bound, then the same 40 recent ones. */
const log = (old: number) => {
  const db = new Database(":memory:")
  db.run(
    "CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT, time INTEGER, type TEXT, source TEXT, payload TEXT)",
  )
  db.run(index("events_type"))
  db.run(index("events_time_type"))
  const add = db.query(
    "INSERT INTO events (id, time, type, source, payload) VALUES (?, ?, ?, ?, ?)",
  )
  const record = (i: number, time: number, n = i) =>
    add.run(
      `e${i}`,
      time,
      "probe.reading",
      "ext",
      JSON.stringify({
        kind: "reading",
        stream: i % 2 === 0 ? "probe/a" : "other/b",
        data: { n },
      }),
    )
  db.transaction(() => {
    for (let i = 0; i < old; i += 1) {
      record(i, 1 + (i % 1000))
    }
    for (let i = 0; i < 40; i += 1) {
      record(old + i, RECENT + 1 + i, i)
    }
  })()
  return db
}

const query = prepare(`stream("probe/**") | where at > ${RECENT}`, "UTC")
const timed = (db: Database) => {
  const times: number[] = []
  let rows: (readonly unknown[])[] = []
  for (let i = 0; i < 9; i += 1) {
    const start = performance.now()
    rows = run(db, query, RECENT * 2, "UTC").rows.map((r) => [r.at, r.stream, r.body])
    times.push(performance.now() - start)
  }
  return { rows, median: times.toSorted((a, b) => a - b)[4] ?? 0 }
}

test("a time-bounded read reads its range, not every record of its types", () => {
  expect(index("events_time_type")).not.toBe("")
  const small = timed(log(10_000))
  const large = timed(log(100_000))
  // The same 20 recent records on probe/…, oldest first, however much history comes before.
  expect(small.rows).toHaveLength(20)
  expect(large.rows).toEqual(small.rows)
  // Ten times the history: a walk of every record of the type would be about ten times slower.
  expect(large.median).toBeLessThan(Math.max(4 * small.median, 2))
})
