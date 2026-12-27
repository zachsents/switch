import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { ownersOf } from "./owners.ts"

const NOW = 1_800_000_000_000
const MIN = 60_000
const MADE = NOW - 300 * MIN
const COMMITTED = NOW - 60 * MIN
const PATH = "/home/someone/work/fast-lists"

const brain = () => {
  const db = new Database(":memory:")
  db.run(`
    CREATE TABLE threads (thread TEXT PRIMARY KEY, parent TEXT, title TEXT NOT NULL, status TEXT NOT NULL,
      result TEXT NOT NULL, ended_at INTEGER NOT NULL);
    CREATE TABLE thread_blocks (thread TEXT PRIMARY KEY, reason TEXT NOT NULL);
    CREATE TABLE thread_waiting (seq INTEGER PRIMARY KEY, thread TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE expectations (thread TEXT, status TEXT NOT NULL, by INTEGER, when_q TEXT);
    CREATE TABLE scripts (name TEXT NOT NULL, thread TEXT, status TEXT NOT NULL);
    CREATE TABLE events (seq INTEGER PRIMARY KEY, time INTEGER NOT NULL, type TEXT NOT NULL,
      payload TEXT NOT NULL);
    CREATE INDEX events_time_type ON events (time, type);
  `)
  return db
}

const A = "task-aaaaaaaaaaaa"
const B = "task-bbbbbbbbbbbb"

const task = (
  db: Database,
  thread: string,
  status: string,
  { parent = "space:work", result = "", endedAgo = 50 * MIN } = {},
) =>
  db
    .query("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)")
    .run(thread, parent, `Title ${thread}`, status, result, NOW - endedAgo)

/** A command a thread ran, `at` until `over`. */
const ran = (db: Database, thread: string, command: string, at: number, over = at + 2000) => {
  const id = crypto.randomUUID()
  const event = db.query("INSERT INTO events (time, type, payload) VALUES (?, ?, ?)")
  event.run(at, "turn.tool", JSON.stringify({ thread, id, name: "Bash", input: { command } }))
  event.run(over, "turn.result", JSON.stringify({ thread, id, output: "", error: false }))
}

const makes = (db: Database, thread: string, at = MADE - 300) => {
  ran(db, thread, "git -C ~/clone worktree add -q ~/work/fast-lists -b lists origin/main", at)
}

const watch = (db: Database, thread: string, when: unknown) =>
  db.query("INSERT INTO expectations VALUES (?, 'open', NULL, ?)").run(thread, JSON.stringify(when))

const owners = (db: Database, path = PATH) =>
  ownersOf(db, { path, made: MADE, committed: COMMITTED }, NOW).map((o) => [o.task, o.state])

test("the task a folder's path names, running", () => {
  const db = brain()
  task(db, A, "running")
  expect(owners(db, `/home/someone/scratch/${A}/wt-one`)).toEqual([[A, "running"]])
})

test("the task whose command made the folder, waiting on a run it watches (Dec 27)", () => {
  const db = brain()
  task(db, A, "done")
  makes(db, A)
  watch(db, A, { from: "events", where: [{ field: "type", op: "==", value: "run.ended" }] })
  expect(owners(db)).toEqual([[A, "waiting"]])
})

test("waiting on an open item of the user's; once that watch closes, ended", () => {
  const db = brain()
  task(db, A, "done")
  makes(db, A)
  watch(db, A, {
    from: "items",
    where: [
      { field: "id", op: "==", value: "i-1" },
      { field: "status", op: "!=", value: "open" },
    ],
  })
  expect(owners(db)).toEqual([[A, "waiting"]])
  db.run("UPDATE expectations SET status = 'met'")
  expect(owners(db)).toEqual([[A, "ended"]])
})

test("nobody's: no command made it, or only a space's or a reflection's own thread did", () => {
  const db = brain()
  expect(owners(db)).toEqual([])
  task(db, "space:work", "running")
  makes(db, "space:work")
  expect(owners(db)).toEqual([])
  expect(owners(db, "/home/someone/scratch/task-cccccccccccc/repo")).toEqual([])
})

test("another took the branch over: who committed last counts beside who made the folder (Dec 22)", () => {
  const db = brain()
  task(db, A, "done")
  task(db, B, "running")
  makes(db, A)
  ran(db, B, "cd ~/work/fast-lists && git merge -q --no-edit round4", COMMITTED - 400)
  expect(owners(db)).toEqual([
    [A, "ended"],
    [B, "running"],
  ])
})

test("a command that didn't make it says nothing: over by then, another folder's, or only reading", () => {
  const db = brain()
  task(db, A, "running")
  makes(db, A, MADE - 5 * MIN)
  ran(db, A, "git worktree add ../fast-lists-2 && cd ../my.fast-lists", MADE - 300)
  ran(db, A, "ls ~/work/fast-lists", MADE - 300)
  ran(db, A, "git -C ~/work/fast-lists merge-base HEAD main; git log", COMMITTED - 300)
  expect(owners(db)).toEqual([])
})

test("two tasks at that moment say nothing", () => {
  const db = brain()
  task(db, A, "running")
  task(db, B, "running")
  makes(db, A)
  makes(db, B)
  expect(owners(db)).toEqual([])
})

test("a call recorded just after it began, or one still running, is seen", () => {
  const db = brain()
  task(db, A, "done")
  makes(db, A, MADE + 250)
  expect(owners(db)).toEqual([[A, "ended"]])
  const long = brain()
  task(long, A, "done")
  ran(long, A, "bun scripts/worktree.ts fast-lists", MADE - 9 * MIN, MADE + MIN)
  expect(owners(long)).toEqual([[A, "ended"]])
})

/** How a task whose turn is done stands with `add` in the record. */
const doneWith = (add: (db: Database) => unknown) => {
  const db = brain()
  task(db, A, "done")
  makes(db, A)
  add(db)
  return owners(db)[0]?.[1]
}

test("a script, a task or words of its own bring it back; a finished task of its own doesn't", () => {
  expect(doneWith((db) => db.run(`INSERT INTO scripts VALUES ('build', '${A}', 'running')`))).toBe(
    "waiting",
  )
  expect(doneWith((db) => task(db, B, "running", { parent: A }))).toBe("waiting")
  expect(doneWith((db) => task(db, B, "done", { parent: A }))).toBe("ended")
  expect(doneWith((db) => db.query("INSERT INTO thread_waiting VALUES (1, ?, '{}')").run(A))).toBe(
    "waiting",
  )
})

test("a stuck one is the supervisor's: blocked, or cut off within the day; a stopped one is over", () => {
  const db = brain()
  task(db, A, "done")
  makes(db, A)
  db.run(`INSERT INTO thread_blocks VALUES ('${A}', 'held')`)
  expect(owners(db)).toEqual([[A, "blocked"]])
  const cut = (result: string, endedAgo: number) => {
    const at = brain()
    task(at, A, "interrupted", { result, endedAgo })
    makes(at, A)
    return owners(at)[0]?.[1]
  }
  expect(cut("Cut off by a restart", 30 * MIN)).toBe("cut")
  expect(cut("Cut off by a restart", 25 * 60 * MIN)).toBe("ended")
  expect(cut("Stopped", 30 * MIN)).toBe("ended")
})
