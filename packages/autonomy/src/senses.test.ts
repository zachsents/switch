// A heartbeat gone quiet is trouble when its extension stopped while its Mac went on, not when the
// Mac itself went to sleep or off the network and took every extension there quiet with it.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { lookAt } from "./senses.ts"

const MIN = 60_000
const NOW = 1_800_000_000_000

/** A brain with only what the senses watch reads, `hosts` and `ghostty` on every Mac. */
const brain = () => {
  const db = new Database(":memory:")
  db.run(`CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT, time INTEGER, type TEXT, source TEXT, payload TEXT);
    CREATE TABLE extensions (extension TEXT PRIMARY KEY, body TEXT);
    CREATE TABLE extension_placements (extension TEXT, machine TEXT);
    CREATE TABLE machines (machine TEXT PRIMARY KEY, provides TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, change TEXT, time INTEGER);
    CREATE TABLE spaces (id TEXT PRIMARY KEY, name TEXT);`)
  for (const [extension, every] of [
    ["hosts", 7],
    ["ghostty", 6],
  ] as const) {
    db.query("INSERT INTO extensions VALUES (?, ?)").run(
      extension,
      JSON.stringify({ manifest: { every: true, heartbeat: every * MIN } }),
    )
  }
  return db
}

const event = (db: Database, time: number, type: string, source: string, payload: object = {}) =>
  db
    .query("INSERT INTO events (id, time, type, source, payload) VALUES (?, ?, ?, ?, ?)")
    .run(crypto.randomUUID(), time, type, source, JSON.stringify(payload))

/** Both extensions up on `machine` an hour ago. */
const up = (db: Database, machine: string) => {
  for (const extension of ["hosts", "ghostty"]) {
    event(db, NOW - 60 * MIN, "extension.up", "runtime", { extension, machine, run: 1 })
  }
}

const quiet = (db: Database) =>
  lookAt(db, NOW)
    .raise.filter((r) => r.id.startsWith("quiet:"))
    .map((r) => r.id)
    .toSorted()

test("a Mac asleep: every extension there quiet together raises none", () => {
  const db = brain()
  up(db, "air")
  // The Air slept 25 minutes ago: its last beats, then nothing from anything there.
  event(db, NOW - 27 * MIN, "hosts.heartbeat", "hosts-air")
  event(db, NOW - 25 * MIN, "ghostty.heartbeat", "ghostty-air")
  expect(quiet(db)).toEqual([])
})

test("one extension silent while its Mac goes on is still quiet", () => {
  const db = brain()
  up(db, "air")
  event(db, NOW - 27 * MIN, "hosts.heartbeat", "hosts-air")
  // ghostty keeps beating long after hosts' next beat was due: the Mac is up.
  for (const ago of [25, 19, 13, 7, 1]) {
    event(db, NOW - ago * MIN, "ghostty.heartbeat", "ghostty-air")
  }
  expect(quiet(db)).toEqual(["quiet:hosts.heartbeat from hosts-air"])
})
