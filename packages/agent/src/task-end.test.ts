import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { ThreadId } from "@switch/brain"
import { endNote, taskEnd } from "./events.ts"

const SCREENBUDDY =
  "There's no printable clone, slice or video yet. My last step was cut off by a safety filter. I can restart it as a fresh task from these notes."

const brain = () => {
  const db = new Database(":memory:")
  db.run("CREATE TABLE thread_blocks (thread TEXT PRIMARY KEY, reason TEXT NOT NULL)")
  return db
}

test("a task that declared its work unfinished ends blocked, not done", () => {
  const db = brain()
  const task = ThreadId.make("task-c6e74353797e")
  db.run(
    "INSERT INTO thread_blocks VALUES ('task-c6e74353797e', 'set not built; restart from notes')",
  )
  expect(taskEnd(db, task, "done", "turn-1")).toBe("blocked")
})

test("the parent's wake for an unfinished task is to restart or take it over", () => {
  const note = endNote(
    "task-c6e74353797e",
    "Miles: reproduce the Screenbuddy set",
    "blocked",
    SCREENBUDDY,
  )
  expect(note).toContain("UNFINISHED")
  expect(note).toContain("Restart it")
  expect(note).toContain("Not news for the user")
  expect(note).toContain(SCREENBUDDY)
})

test("a finished task's wake stays its plain end", () => {
  expect(endNote("task-a", "T", "done", "built")).toBe('Task task-a "T" done: built')
})
