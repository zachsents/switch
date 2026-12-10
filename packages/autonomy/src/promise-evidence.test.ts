// The promise judge reads what was done for a promise beyond its work's own last steps: the task
// it was handed to and the ask answered for it. Dec 8: four kept promises were judged broken
// because the judge saw only the busy space's latest talk.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { SpaceId, ThreadId } from "@switch/brain"

import { elsewhereSince } from "./expect.ts"
import type { Expectation } from "./expect.ts"

const db = new Database(":memory:")
db.run(`CREATE TABLE threads (thread TEXT PRIMARY KEY, parent TEXT, title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'idle', result TEXT NOT NULL DEFAULT '', ended_at INTEGER NOT NULL DEFAULT 0)`)
db.run(`CREATE TABLE action_items (id TEXT PRIMARY KEY, space TEXT NOT NULL, status TEXT NOT NULL,
  opened_at INTEGER NOT NULL, closed_at INTEGER, data TEXT NOT NULL, answer TEXT)`)

const thread = (
  t: string,
  parent: string,
  title: string,
  status: string,
  result: string,
  ended: number,
) =>
  db
    .query(
      "INSERT INTO threads (thread, parent, title, status, result, ended_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(t, parent, title, status, result, ended)
const item = (
  id: string,
  space: string,
  status: string,
  opened: number,
  closed: number | null,
  title: string,
) =>
  db
    .query(
      "INSERT INTO action_items (id, space, status, opened_at, closed_at, data, answer) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      id,
      space,
      status,
      opened,
      closed,
      JSON.stringify({ title, body: "" }),
      status === "answered" ? "Send" : null,
    )

const promise = (what: string, setAt: number): Expectation => ({
  id: "p-1",
  space: SpaceId.make("office"),
  thread: null,
  what,
  by: setAt + 1000,
  source: null,
  otherwise: "",
  check: null,
  when: null,
  promise: true,
  status: "open",
  wokeAt: null,
  wokeRows: [],
  judgeAt: null,
  setAt,
  setSeq: 1,
  closedAt: null,
  said: null,
})

test("a task its space handed it to, and one elsewhere naming it, are read with their reports", () => {
  thread(
    "task-a",
    "space:office",
    "Audit the widgets",
    "done",
    "Fixed the widget default; all 42 listed.",
    2000,
  )
  thread(
    "task-b",
    "space:home",
    "Guard against deleting the vault folder",
    "done",
    "The vault guard is live.",
    3000,
  )
  thread("task-old", "space:office", "Something long done", "done", "Old news.", 50)
  thread("task-other", "space:home", "Paint the fence", "done", "Painted.", 3000)
  const said = elsewhereSince(
    db,
    promise("I said I'd build a guard against deleting the vault folder", 1000),
    ThreadId.make("space:office"),
  )
  expect(said).toContain("task-a")
  expect(said).toContain("Fixed the widget default")
  expect(said).toContain("task-b")
  expect(said).toContain("The vault guard is live.")
  expect(said).not.toContain("task-old")
  expect(said).not.toContain("task-other")
})

test("an ask of its space answered since is read; one before it isn't", () => {
  item("i-new", "office", "answered", 1500, 1600, "Check in with the customer")
  item("i-old", "office", "answered", 10, 20, "An earlier card")
  item("i-there", "elsewhere", "answered", 1500, 1600, "Another space's card")
  const said = elsewhereSince(
    db,
    promise("I'll check in with the customer", 1000),
    ThreadId.make("space:office"),
  )
  expect(said).toContain("i-new (answered, answered Send)")
  expect(said).not.toContain("i-old")
  expect(said).not.toContain("i-there")
})
