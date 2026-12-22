import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { regressions } from "./measures.ts"

const NOW = Date.UTC(2026, 11, 22, 11, 0, 0)
const HOUR = 3600 * 1000

/** Deploys an hour apart, oldest first: how long after each stop its paused turns carried on. */
const store = (carriedOn: readonly number[]) => {
  const db = new Database(":memory:")
  db.run(
    "CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT UNIQUE, time INTEGER, type TEXT, v INTEGER, source TEXT, payload TEXT)",
  )
  db.run("CREATE INDEX events_time ON events (time)")
  let seq = 0
  const add = (time: number, type: string, payload: unknown) => {
    seq += 1
    db.query("INSERT INTO events VALUES (?, ?, ?, ?, 1, 'core', ?)").run(
      seq,
      `e${String(seq)}`,
      time,
      type,
      JSON.stringify(payload),
    )
  }
  for (const [i, s] of carriedOn.entries()) {
    const stoppedAt = NOW - (carriedOn.length - i) * HOUR
    const landed = {
      release: `release${String(i)}`,
      stoppedAt,
      servedAt: stoppedAt + 14_000,
      relinkedAt: stoppedAt + 12_000,
      paused: 4,
      steps: { stopped: 0.6 },
    }
    // The old core's last turn, as it stops: never the new one's first.
    add(stoppedAt + 100, "turn.started", { thread: "old" })
    const after = [
      { at: stoppedAt + s * 1000, type: "turn.started", payload: { thread: "carried" } },
      { at: stoppedAt + 17_000, type: "deploy.landed", payload: landed },
      { at: stoppedAt + 200_000, type: "turn.started", payload: { thread: "later" } },
    ]
    for (const e of after.toSorted((a, b) => a.at - b.at)) {
      add(e.at, e.type, e.payload)
    }
  }
  return db
}

const found = (carriedOn: readonly number[]) => regressions(store(carriedOn), NOW).map((r) => r.id)

test("paused turns carried on before the deploy's probe sees the core serve are its first turns", () => {
  expect(found([15, 15, 15, 15, 15, 15, 13, 13, 13, 13])).toEqual([])
})

test("turns carried on late, four deploys in a row, are a regression", () => {
  expect(found([13, 13, 13, 13, 13, 13, 90, 90, 90, 90])).toEqual(["regressed:deploy-first-turn"])
})
