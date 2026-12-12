// Dec 11: a task's probes each failed "Exited 1" with nothing printed, and each reached the
// orchestrator as an error the task had already heard. A script's failure is its work's while that
// work is live (scripts.ts `heard`); only one whose work is over or gone is an error for anyone else.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { EventId, ThreadId } from "@switch/brain"

import { errors } from "./errors.ts"
import { endedData, ownerHears, scripts } from "./scripts.ts"

const brain = () => {
  const db = new Database(":memory:")
  db.run(errors.create)
  db.run(scripts.create)
  db.run("CREATE TABLE threads (thread TEXT PRIMARY KEY, status TEXT NOT NULL)")
  db.run("CREATE TABLE expectations (id TEXT PRIMARY KEY, thread TEXT, status TEXT NOT NULL)")
  return db
}

const ended = (db: Database, heard: boolean, tail: string) => {
  const apply = errors.on.find((o) => o.type === "script.ended")?.apply
  apply?.(db, {
    seq: 7,
    id: EventId.make("script.ended:s-1:1"),
    time: 1000,
    type: "script.ended",
    v: 1,
    source: "script",
    payload: {
      stream: "scripts/probe",
      kind: "script.ended",
      script: "probe",
      space: "lab",
      thread: "task-a",
      data: endedData(1, tail),
      ...(heard && { heard }),
    },
  })
  return db.query<{ message: string }, []>("SELECT message FROM errors").all()
}

test("a failed script its live work heard files no error", () => {
  expect(ended(brain(), true, "")).toEqual([])
  expect(ended(brain(), true, "boom")).toEqual([])
})

test("one whose work is over still files its error, saying when it printed nothing", () => {
  expect(ended(brain(), false, "")).toEqual([{ message: "Exited 1 and printed nothing" }])
  expect(ended(brain(), false, "boom")).toEqual([{ message: "Exited 1" }])
})

test("a script's work hears its end while it's live", () => {
  const db = brain()
  db.run(
    `INSERT INTO threads VALUES ('task-run', 'running'), ('task-held', 'limited'),
       ('task-wait', 'done'), ('task-over', 'done'), ('task-stopped', 'interrupted')`,
  )
  db.run(
    `INSERT INTO scripts (id, name, space, thread, machine, run, gen, status, set_at)
       VALUES ('s-1', 'probe', 'lab', 'task-wait', 'm', 'exit 1', 1, 'running', 0)`,
  )
  expect(ownerHears(db, ThreadId.make("task-run"))).toBe(true)
  expect(ownerHears(db, ThreadId.make("task-held"))).toBe(true)
  expect(ownerHears(db, ThreadId.make("task-wait"))).toBe(true)
  expect(ownerHears(db, ThreadId.make("task-over"))).toBe(false)
  expect(ownerHears(db, ThreadId.make("task-stopped"))).toBe(false)
  expect(ownerHears(db, ThreadId.make("task-gone"))).toBe(false)
  expect(ownerHears(db, null)).toBe(false)
})

test("a failure that printed nothing says so to its work", () => {
  expect(endedData(1, "").note).toContain("exited 1 and printed nothing")
  expect(endedData(1, "boom")).toEqual({ code: 1, tail: "boom" })
  expect(endedData(0, "")).toEqual({ code: 0, tail: "" })
  expect(endedData(75, "")).toEqual({ code: 75, tail: "" })
})
