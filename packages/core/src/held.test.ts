import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { HELD_MS, heldOf, heldText } from "./held.ts"

const NOW = 1_800_000_000_000
const MIN = 60_000

const brain = () => {
  const db = new Database(":memory:")
  db.run(`
    CREATE TABLE threads (thread TEXT PRIMARY KEY, parent TEXT, title TEXT NOT NULL, status TEXT NOT NULL,
      ended_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE thread_blocks (thread TEXT PRIMARY KEY, reason TEXT NOT NULL);
    CREATE TABLE thread_spaces (thread TEXT PRIMARY KEY, home TEXT);
    CREATE TABLE expectations (id TEXT PRIMARY KEY, thread TEXT, what TEXT NOT NULL, by INTEGER,
      when_q TEXT, status TEXT NOT NULL);
    CREATE TABLE scripts (id TEXT PRIMARY KEY, name TEXT NOT NULL, thread TEXT, status TEXT NOT NULL);
    CREATE TABLE extensions (extension TEXT PRIMARY KEY, body TEXT);
    CREATE TABLE events (seq INTEGER PRIMARY KEY, time INTEGER NOT NULL, type TEXT NOT NULL,
      payload TEXT NOT NULL);
    INSERT INTO extensions VALUES ('macos', '{}');
  `)
  return db
}

const task = (db: Database, thread: string, status: string, endedAgo: number) =>
  db
    .query("INSERT INTO threads VALUES (?, 'space:work', ?, ?, ?)")
    .run(thread, `Title ${thread}`, status, NOW - endedAgo)

const vitals = (db: Database, machine: string, load5: number, pressure = "normal") =>
  db
    .query("INSERT INTO events (time, type, payload) VALUES (?, 'macos.vitals', ?)")
    .run(NOW - MIN, JSON.stringify({ machine, cores: 10, load5, pressure, diskFreeGb: 20 }))

test("a task blocked on a clearance with nothing that can fire is held after 10 min", () => {
  const db = brain()
  task(db, "task-a", "done", 11 * MIN)
  db.run("INSERT INTO thread_blocks VALUES ('task-a', 'held pending explicit tower clearance')")
  const held = heldOf(db, NOW)
  expect(held.map((h) => [String(h.thread), h.why, h.status, String(h.space)])).toEqual([
    ["task-a", "unbound", "blocked", "work"],
  ])
  expect(held.map((h) => heldText(h, NOW)).join("")).toContain("explicit tower clearance")
})

test("not yet 10 min, or running, isn't held", () => {
  const db = brain()
  task(db, "task-a", "done", HELD_MS - MIN)
  task(db, "task-b", "running", 60 * MIN)
  db.run("INSERT INTO thread_blocks VALUES ('task-a', 'x'), ('task-b', 'y')")
  expect(heldOf(db, NOW)).toEqual([])
})

test("a block with a watch that can fire isn't held unless its condition already holds", () => {
  const db = brain()
  task(db, "task-a", "done", 30 * MIN)
  db.run("INSERT INTO thread_blocks VALUES ('task-a', 'waiting on the deploy')")
  db.run(
    "INSERT INTO expectations VALUES ('x1', 'task-a', 'deploy landed', NULL, '{\"from\":\"events\"}', 'open')",
  )
  expect(heldOf(db, NOW)).toEqual([])
})

test("waiting on a machine's headroom while it reads calm is held: the condition is met", () => {
  const db = brain()
  task(db, "task-a", "done", 20 * MIN)
  db.run(
    "INSERT INTO expectations VALUES ('x1', 'task-a', 'Recheck tower headroom, then build', NULL, '{\"from\":\"events\"}', 'open')",
  )
  vitals(db, "lab-desk-tower", 4)
  vitals(db, "lab-macbook-air", 30)
  const held = heldOf(db, NOW)
  expect(held.map((h) => [String(h.thread), h.why])).toEqual([["task-a", "met"]])
  // Only the machine it names is read: the busy laptop doesn't matter.
  const calm = held.map((h) => h.calm).join("")
  expect(calm).toContain("lab-desk-tower")
  expect(calm).not.toContain("macbook")
})

test("waiting on headroom while the machine is still loaded isn't held", () => {
  const db = brain()
  task(db, "task-a", "done", 20 * MIN)
  db.run(
    "INSERT INTO expectations VALUES ('x1', 'task-a', 'once the tower eases, boot the simulator', NULL, '{\"from\":\"events\"}', 'open')",
  )
  vitals(db, "lab-desk-tower", 25)
  expect(heldOf(db, NOW)).toEqual([])
})

test("a waiting task on an unrelated watch isn't held", () => {
  const db = brain()
  task(db, "task-a", "done", 120 * MIN)
  db.run(
    "INSERT INTO expectations VALUES ('x1', 'task-a', 'customer replies with photos', NULL, '{\"from\":\"events\"}', 'open')",
  )
  vitals(db, "lab-desk-tower", 2)
  expect(heldOf(db, NOW)).toEqual([])
})

test("an overload monitor, a fit's clearance and a negated clearance aren't capacity waits", () => {
  const db = brain()
  for (const [id, what] of [
    ["task-a", "The tower is overloaded again (5-min load over 10): stop the newest heavy job"],
    ["task-b", "Customer sends updated mount files (more ear clearance so they snap)"],
    ["task-c", "Run guarded checks. Tower only, no clearance. Exit 75 reset gate watch"],
  ] as const) {
    task(db, id, "done", 60 * MIN)
    db.query("INSERT INTO expectations VALUES (?, ?, ?, NULL, '{}', 'open')").run(
      `x-${id}`,
      id,
      what,
    )
  }
  vitals(db, "lab-desk-tower", 2)
  expect(heldOf(db, NOW)).toEqual([])
})

test("waiting on a recovery clearance or on the machine's recovery, while calm, is met", () => {
  const db = brain()
  task(db, "task-a", "done", 60 * MIN)
  db.run(
    "INSERT INTO expectations VALUES ('x1', 'task-a', 'No heavy work until explicit recovery clearance', NULL, '{}', 'open')",
  )
  task(db, "task-b", "done", 60 * MIN)
  db.run(
    "INSERT INTO expectations VALUES ('x2', 'task-b', 'On tower recovery use its browser for the searches', NULL, '{}', 'open')",
  )
  vitals(db, "lab-desk-tower", 2)
  expect(heldOf(db, NOW).map((h) => [String(h.thread), h.why])).toEqual([
    ["task-a", "met"],
    ["task-b", "met"],
  ])
})
