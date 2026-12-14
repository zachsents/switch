import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { repairCodexUsage, repairCodexUsageOnce } from "./usage-repair.ts"

const brain = () => {
  const db = new Database(":memory:")
  db.run(`CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, time INTEGER NOT NULL,
    type TEXT NOT NULL, payload TEXT NOT NULL)`)
  db.run("CREATE INDEX events_type ON events (type, seq)")
  db.run("CREATE TABLE threads (thread TEXT PRIMARY KEY, cost_usd REAL NOT NULL DEFAULT 0)")
  db.run("INSERT INTO threads VALUES ('task-a', 100)")
  let seq = 0
  const turn = (input: number, cacheRead: number, output: number, costUsd: number) => {
    seq += 1
    const id = `t${seq}`
    const start = {
      thread: "task-a",
      turn: id,
      host: "mini:codex",
      session: "s1",
      model: "gpt-6.3-astra",
    }
    db.query("INSERT INTO events VALUES (?, ?, ?, 'turn.started', ?)").run(
      seq * 2,
      `${id}:start`,
      seq,
      JSON.stringify(start),
    )
    const end = {
      thread: "task-a",
      turn: id,
      costUsd,
      context: 2000,
      usage: { input, output, cacheRead, cacheWrite: 0 },
    }
    db.query("INSERT INTO events VALUES (?, ?, ?, 'turn.ended', ?)").run(
      seq * 2 + 1,
      `${id}:end`,
      seq,
      JSON.stringify(end),
    )
  }
  return { db, turn }
}

const usage = (db: Database) =>
  db
    .query<{ payload: string }, []>(
      "SELECT payload FROM events WHERE type = 'turn.ended' ORDER BY seq",
    )
    .all()
    .map((r): unknown => JSON.parse(r.payload))
    .map((p) => {
      const u = typeof p === "object" && p !== null && "usage" in p ? p.usage : null
      return typeof u === "object" && u !== null && "cacheRead" in u && "output" in u
        ? [u.cacheRead, u.output]
        : []
    })

test("a resumed turn charged the thread's running total keeps only its own, once", () => {
  const { db, turn } = brain()
  turn(1000, 9000, 100, 1)
  turn(500, 4000, 50, 1)
  // Resumed: the total, its own 200/3000/30 on top of the 1500/13000/150 before.
  turn(1700, 16_000, 180, 50)
  turn(100, 2000, 20, 1)
  const first = repairCodexUsageOnce(db, 1e15)
  expect(first.repaired).toBe(1)
  expect(usage(db)).toEqual([
    [9000, 100],
    [4000, 50],
    [3000, 30],
    [2000, 20],
  ])
  const cost = db.query<{ c: number }, []>("SELECT cost_usd AS c FROM threads").get()?.c ?? 0
  expect(cost).toBeCloseTo(100 - first.usd, 6)
  expect(repairCodexUsageOnce(db, 1e15).repaired).toBe(0)
  expect(repairCodexUsage(db, 1e15).repaired).toBe(0)
})

test("a big turn of its own isn't taken for the thread's total", () => {
  const { db, turn } = brain()
  turn(100, 900, 10, 0.1)
  // More than everything before, but its last call alone (context 2000) is more than what'd be left.
  turn(150, 1500, 20, 0.2)
  expect(repairCodexUsage(db, 1e15).repaired).toBe(0)
})

test("turns metered after the fix are left as they are", () => {
  const { db, turn } = brain()
  turn(1000, 9000, 100, 1)
  turn(1700, 16_000, 180, 50)
  expect(repairCodexUsage(db, 2).repaired).toBe(0)
})
