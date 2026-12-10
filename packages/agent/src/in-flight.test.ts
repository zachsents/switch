import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { threads, threadsInFlight } from "./events.ts"
import { ThreadId } from "@switch/brain"

test("in flight: other running threads and this thread's live tasks, by the running index", () => {
  const db = new Database(":memory:")
  db.run(threads.create)
  db.run(threads.indexes ?? "")
  const add = (thread: string, parent: string | null, status: string) =>
    db.run(
      "INSERT INTO threads (thread, parent, title, cwd, model, permissions, status) VALUES (?, ?, ?, '/', 'm', '{}', ?)",
      [thread, parent, thread, status],
    )
  add("space:a", null, "running")
  add("space:b", null, "running")
  add("space:c", null, "done")
  add("task-1", "space:a", "idle")
  add("task-2", "space:a", "done")
  add("task-3", "space:a", "running")
  add("task-4", "space:b", "limited")
  expect(threadsInFlight(db, ThreadId.make("space:a")).map((t) => String(t.thread))).toEqual([
    "space:b",
    "task-1",
    "task-3",
  ])
  const plan = db
    .query<{ detail: string }, []>(
      "EXPLAIN QUERY PLAN SELECT * FROM threads WHERE status = 'running' AND thread != 'x'",
    )
    .all()
    .map((r) => r.detail)
    .join(" ")
  expect(plan).toContain("threads_running")
})
