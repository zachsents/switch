import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { CUT_MS, cutsOf, cutText } from "./cut.ts"
import { fixtureBrain } from "./supervise-replay.ts"
import { factsOf, findingsOf, liftedOf } from "./supervise.ts"
import type { Facts } from "./supervise.ts"

const NOW = 1_800_000_000_000
const MIN = 60_000
const CUT_OFF = "Cut off by a restart"

const brain = () => {
  const db = new Database(":memory:")
  db.run(`
    CREATE TABLE threads (thread TEXT PRIMARY KEY, parent TEXT, title TEXT NOT NULL, status TEXT NOT NULL,
      result TEXT NOT NULL, ended_at INTEGER NOT NULL);
    CREATE TABLE thread_waiting (seq INTEGER PRIMARY KEY, thread TEXT NOT NULL);
    CREATE TABLE thread_spaces (thread TEXT PRIMARY KEY, home TEXT);
  `)
  return db
}

const task = (db: Database, thread: string, status: string, result: string, endedAgo: number) =>
  db
    .query("INSERT INTO threads VALUES (?, 'space:work', ?, ?, ?, ?)")
    .run(thread, `Title ${thread}`, status, result, NOW - endedAgo)

const facts = (db: Database, open: readonly string[] = []): Facts => ({
  running: [],
  queued: [],
  polls: [],
  pairs: [],
  open,
  over: [],
  gone: [],
  cut: cutsOf(db, NOW),
})
const found = (db: Database) => findingsOf(facts(db), NOW, new Map(), new Map())

test("a task cut off with nothing to carry it on is raised to its space", () => {
  const db = brain()
  task(db, "task-a", "interrupted", CUT_OFF, 11 * MIN)
  expect(found(db).map((f) => [f.id, String(f.space)])).toEqual([
    [`task:cut:task-a:${NOW - 11 * MIN}`, "work"],
  ])
  expect(
    cutsOf(db, NOW)
      .map((c) => cutText(c, NOW))
      .join(""),
  ).toContain(CUT_OFF)
})

test("a cut child wakes the task it reports to", () => {
  const db = brain()
  task(db, "task-a", "interrupted", CUT_OFF, 11 * MIN)
  db.run("UPDATE threads SET parent = 'task-build'")
  expect(found(db).map((f) => [String(f.task), String(f.wake)])).toEqual([["task-a", "task-build"]])
})

test("one cancelled, just cut, waiting for a host, running or long left isn't", () => {
  const db = brain()
  task(db, "task-cancelled", "interrupted", "Stopped", 30 * MIN)
  task(db, "task-just", "interrupted", CUT_OFF, CUT_MS - MIN)
  task(db, "task-queued", "interrupted", CUT_OFF, 30 * MIN)
  db.run("INSERT INTO thread_waiting VALUES (1, 'task-queued')")
  task(db, "task-running", "running", CUT_OFF, 30 * MIN)
  task(db, "task-left", "interrupted", CUT_OFF, 48 * 60 * MIN)
  expect(found(db)).toEqual([])
})

test("it stays one finding while the task is cut, and lifts once it goes on", () => {
  const db = brain()
  task(db, "task-a", "interrupted", CUT_OFF, 11 * MIN)
  const ids = found(db).map((f) => f.id)
  expect(liftedOf(facts(db, ids), found(db))).toEqual([])
  db.run("UPDATE threads SET status = 'running'")
  expect(liftedOf(facts(db, ids), found(db))).toEqual(ids)
})

test("a cut or queued task's open finding isn't closed for its task not running", () => {
  const row = { parent: "space:work", title: "T", cwd: "/", model: "m", permissions: "p" }
  const ids = ["task:cut:task-a:1", "task:queued:task-b:1", "task:stalled:task-c:1"]
  const db = fixtureBrain({
    threads: ["task-a", "task-b", "task-c"].map((thread) => ({
      ...row,
      thread,
      status: "interrupted",
    })),
    surprises: ids.map((id, i) => ({
      id,
      space: "work",
      thread: ["task-a", "task-b", "task-c"][i],
      kind: "other",
      text: "",
      status: "open",
      times: 1,
      raised_at: 1,
      seq: i + 1,
    })),
  })
  expect(factsOf(db, NOW).over).toEqual(["task:stalled:task-c:1"])
})
