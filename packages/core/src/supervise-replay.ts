// The supervisor replayed over a brain's past, minute by minute, as its worker runs: each minute it
// closes what's over or gone, then raises each finding not already open, as if every task's goal
// showed as it goes (the decision model's call, taken as yes). Used by scripts/supervise-replay.ts
// on a whole brain and by supervise-fixture.test.ts on the saved tasks it once flagged wrongly.
import { Database } from "bun:sqlite"

import { factsOf, findingsOf, liftedOf, pairKey } from "./supervise.ts"

const MIN = 60_000

/** The brain's tables the supervisor reads, empty. */
export const SCHEMA = [
  `CREATE TABLE threads (thread TEXT PRIMARY KEY, parent TEXT, title TEXT NOT NULL, cwd TEXT NOT NULL,
    model TEXT NOT NULL, permissions TEXT NOT NULL, host TEXT, session TEXT, status TEXT NOT NULL DEFAULT 'idle',
    turn TEXT, result TEXT NOT NULL DEFAULT '', reset_at INTEGER, context INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0, ended_at INTEGER NOT NULL DEFAULT 0)`,
  "CREATE TABLE thread_items (seq INTEGER PRIMARY KEY, thread TEXT NOT NULL, turn TEXT NOT NULL, body TEXT NOT NULL)",
  `CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, time INTEGER NOT NULL,
    type TEXT NOT NULL, v INTEGER NOT NULL, source TEXT NOT NULL, payload TEXT NOT NULL)`,
  "CREATE TABLE thread_waiting (seq INTEGER PRIMARY KEY, thread TEXT NOT NULL, body TEXT NOT NULL)",
  "CREATE TABLE thread_spaces (thread TEXT PRIMARY KEY, parent TEXT, opened INTEGER NOT NULL, home TEXT)",
  `CREATE TABLE expectations (id TEXT PRIMARY KEY, space TEXT NOT NULL, thread TEXT, what TEXT NOT NULL,
    by INTEGER, source TEXT, otherwise TEXT NOT NULL, check_q TEXT, when_q TEXT, promise INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open', woke_at INTEGER, woke_rows TEXT, judge_at INTEGER, set_at INTEGER NOT NULL,
    set_seq INTEGER NOT NULL, closed_at INTEGER, said INTEGER)`,
  `CREATE TABLE surprises (id TEXT PRIMARY KEY, space TEXT NOT NULL, thread TEXT, kind TEXT NOT NULL,
    text TEXT NOT NULL, status TEXT NOT NULL, times INTEGER NOT NULL, raised_at INTEGER NOT NULL,
    seq INTEGER NOT NULL, dismissed_at INTEGER)`,
  `CREATE TABLE action_items (id TEXT PRIMARY KEY, space TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open', decision TEXT NOT NULL, opened_at INTEGER NOT NULL,
    closed_at INTEGER, data TEXT NOT NULL, answer TEXT, ran TEXT, followers TEXT NOT NULL DEFAULT '[]')`,
  "CREATE INDEX ti ON thread_items (thread, seq)",
  "CREATE INDEX et ON events (time)",
]

/** The rows a fixture keeps, table by table. */
export type Fixture = Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>

/** Whether a parsed file is a fixture: tables of rows. */
export const isFixture = (v: unknown): v is Fixture =>
  typeof v === "object" &&
  v !== null &&
  Object.values(v).every(
    (rows) => Array.isArray(rows) && rows.every((x) => typeof x === "object" && x !== null),
  )

/** A brain in memory holding a fixture's rows. */
export const fixtureBrain = (fixture: Fixture) => {
  const db = new Database(":memory:")
  for (const sql of SCHEMA) {
    db.run(sql)
  }
  for (const [table, rows] of Object.entries(fixture)) {
    for (const row of rows) {
      const cols = Object.keys(row)
      db.run(
        `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
        cols.map((c) => {
          const v = row[c]
          return typeof v === "string" || typeof v === "number" ? v : null
        }),
      )
    }
  }
  return db
}

export interface Raise {
  readonly at: number
  readonly id: string
  readonly task: string
  /** When it closed by itself; null while it's open. */
  readonly closed: number | null
}

/** Each finding raised from `from` to `to`, a minute apart, on `db`, every pair the same work when `overlaps` (its surprises are replaced). */
export const replay = (
  db: Database,
  from: number,
  to: number,
  only: readonly string[] = [],
  overlaps = false,
) => {
  db.run("DELETE FROM surprises WHERE id LIKE 'task:%'")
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
  // A task ran through each of its turns, from its first entry to its last: running then, whatever
  // its status says now, and done or waiting between them.
  const spans = db
    .query<{ thread: string; a: number; b: number }, []>(
      `SELECT t.thread, min(e.time) AS a, max(e.time) AS b FROM threads t
         JOIN thread_items i ON i.thread = t.thread JOIN events e ON e.seq = i.seq
       WHERE t.thread LIKE 'task-%' GROUP BY t.thread, i.turn`,
    )
    .all()
  const out: Raise[] = []
  for (let now = from; now <= to; now += MIN) {
    const running = [...new Set(spans.filter((s) => s.a <= now && now <= s.b).map((s) => s.thread))]
    const f = factsOf(db, now, uptoAt.get(now)?.s ?? 0, running)
    const open = new Set(f.open)
    const shows = new Map(f.running.map((t) => [t.thread, 1]))
    const same = new Map(f.pairs.map(([a, b]) => [pairKey(a, b), overlaps ? 1 : 0]))
    const found = findingsOf(f, now, same, shows)
    for (const id of [...f.over, ...f.gone, ...liftedOf(f, found)]) {
      settle.run(id)
      const i = out.findLastIndex((r) => r.id === id)
      const was = out[i]
      if (was) {
        out[i] = { ...was, closed: now }
      }
    }
    for (const x of found) {
      if (open.has(x.id) || (only.length > 0 && !only.includes(x.task))) {
        continue
      }
      raise.run(x.id, x.task, now)
      out.push({ at: now, id: x.id, task: x.task, closed: null })
    }
  }
  return out
}
