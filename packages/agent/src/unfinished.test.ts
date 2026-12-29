import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { ThreadId } from "@switch/brain"
import { threads, unfinished } from "./events.ts"
import { liveWork } from "./live.ts"

const brain = () => {
  const db = new Database(":memory:")
  db.run(`
    CREATE TABLE threads (thread TEXT PRIMARY KEY, parent TEXT, title TEXT, status TEXT, turn TEXT,
      result TEXT, cost_usd REAL, ended_at INTEGER, session TEXT);
    CREATE TABLE thread_blocks (thread TEXT PRIMARY KEY, reason TEXT NOT NULL);
    CREATE TABLE expectations (thread TEXT, what TEXT, status TEXT);
    CREATE TABLE scripts (name TEXT, thread TEXT, status TEXT);
    CREATE TABLE turn_spans (turn TEXT PRIMARY KEY, thread TEXT, first INTEGER, last INTEGER);
    CREATE TABLE thread_items (thread TEXT, turn TEXT, seq INTEGER, body TEXT);
    CREATE TABLE turn_children (thread TEXT, parent TEXT, title TEXT, status TEXT, turn TEXT,
      result TEXT, at INTEGER, n INTEGER, action TEXT, owner TEXT);
    CREATE TABLE thread_spaces (thread TEXT PRIMARY KEY, home TEXT);
    CREATE TABLE thread_stages (thread TEXT PRIMARY KEY, stage TEXT NOT NULL);
  `)
  for (const t of ["script", "watch", "bare", "open", "over"]) {
    db.run("INSERT INTO threads VALUES (?, 'space:a', ?, 'done', 'turn', '', 0, 1, NULL)", [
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
  db.run("UPDATE threads SET session='current' WHERE thread='task-watch'")
  const rows = db
    .query<{ thread: string; status: string; session: string | null }, []>(
      `SELECT thread, status, session FROM (${work}) ORDER BY thread`,
    )
    .all()
  expect(rows.filter((r) => r.session !== null)).toEqual([
    { thread: "task-watch", status: "blocked", session: "current" },
  ])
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

test("a work's space is where it's filed, else where it was started from", () => {
  const db = brain()
  const work = threads.sources?.find((s) => s.name === "work")?.select ?? ""
  for (const [thread, parent] of [
    ["space:a", null],
    ["task-child", "task-bare"],
    ["task-filed", "task-bare"],
    ["task-under", "task-filed"],
    ["run-1", null],
  ]) {
    db.run("INSERT INTO threads VALUES (?, ?, '', 'done', 'turn', '', 0, 1, NULL)", [
      thread ?? null,
      parent ?? null,
    ])
  }
  db.run("INSERT INTO thread_spaces VALUES ('task-filed', 'b')")
  db.run("INSERT INTO thread_stages VALUES ('task-filed', 'building')")
  const rows = db
    .query<{ thread: string; space: string | null; stage: string | null }, []>(
      `SELECT thread, space, stage FROM (${work})`,
    )
    .all()
  const of = Object.fromEntries(rows.map((r) => [r.thread, r.space]))
  expect(of).toMatchObject({
    "space:a": "a",
    "task-bare": "a",
    "task-child": "a",
    "task-filed": "b",
    "task-under": "b",
    "run-1": null,
  })
  expect(rows.find((r) => r.thread === "task-filed")?.stage).toBe("building")
})
