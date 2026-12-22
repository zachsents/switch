import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { ThreadId } from "@switch/brain"
import { threads, unfinished } from "./events.ts"
import { liveWork } from "./live.ts"

const brain = () => {
  const db = new Database(":memory:")
  db.run(`
    CREATE TABLE threads (thread TEXT PRIMARY KEY, parent TEXT, title TEXT, status TEXT, turn TEXT,
      result TEXT, cost_usd REAL, ended_at INTEGER);
    CREATE TABLE thread_blocks (thread TEXT PRIMARY KEY, reason TEXT NOT NULL);
    CREATE TABLE expectations (thread TEXT, what TEXT, status TEXT);
    CREATE TABLE scripts (name TEXT, thread TEXT, status TEXT);
    CREATE TABLE thread_items (thread TEXT, turn TEXT, seq INTEGER, body TEXT);
    CREATE TABLE turn_children (thread TEXT, parent TEXT, title TEXT, status TEXT, turn TEXT,
      result TEXT, at INTEGER, n INTEGER, action TEXT, owner TEXT);
  `)
  for (const t of ["script", "watch", "bare", "open", "over"]) {
    db.run("INSERT INTO threads VALUES (?, 'space:a', ?, 'done', 'turn', '', 0, 1)", [
      `task-${t}`,
      t,
    ])
  }
  db.run(
    "INSERT INTO thread_blocks VALUES ('task-script', 'x'), ('task-watch', 'x'), ('task-bare', 'x')",
  )
  db.run(
    "INSERT INTO scripts VALUES ('upload', 'task-script', 'running'), ('old', 'task-over', 'ended')",
  )
  db.run("INSERT INTO expectations VALUES ('task-watch', 'a', 'open'), ('task-open', 'b', 'open')")
  return db
}

test("a blocked thread is unfinished, with a script, a watch or nothing of its own; a done one isn't", () => {
  const db = brain()
  const of = (t: string) => unfinished(db, ThreadId.make(`task-${t}`))
  expect(["script", "watch", "bare", "open", "over"].map(of)).toEqual([
    true,
    true,
    true,
    true,
    false,
  ])
  db.run("DELETE FROM thread_blocks")
  expect(["script", "watch", "bare", "open", "over"].map(of)).toEqual([
    true,
    true,
    false,
    true,
    false,
  ])
})

test("the work list says so to what asks from outside: blocked, waiting or done", () => {
  const db = brain()
  const work = threads.sources?.find((s) => s.name === "work")?.select ?? ""
  const rows = db
    .query<{ thread: string; status: string }, []>(
      `SELECT thread, status FROM (${work}) ORDER BY thread`,
    )
    .all()
  expect(rows.map((r) => [r.thread, r.status])).toEqual([
    ["task-bare", "blocked"],
    ["task-open", "waiting"],
    ["task-over", "done"],
    ["task-script", "blocked"],
    ["task-watch", "blocked"],
  ])
})

test("a parent's live tasks include its blocked ones, after those at work", () => {
  const lines = liveWork(brain(), "space:a", "")
  expect(lines).toHaveLength(4)
  expect(lines[0]).toContain("task-open")
})
