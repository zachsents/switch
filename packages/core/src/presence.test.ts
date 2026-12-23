// The user is at a Mac only while that Mac is there: the last word of one that went to sleep stays
// "active" for as long as it sleeps. And the desktop app's silence is trouble only at a Mac they're at.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { desktopsLook } from "./errors-watch.ts"
import { here, macs, macsLine } from "./presence.ts"

const SEC = 1000
const MIN = 60_000
const T = 1_800_000_000_000

const brain = () => {
  const db = new Database(":memory:")
  db.run(`CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT, time INTEGER, type TEXT, source TEXT, payload TEXT);
    CREATE INDEX events_type ON events (type, seq);
    CREATE INDEX events_time ON events (time);
    CREATE INDEX events_attention ON events (type, json_extract(payload, '$.machine'), seq)
      WHERE type GLOB '*.attention';
    CREATE TABLE extensions (extension TEXT PRIMARY KEY, body TEXT);
    INSERT INTO extensions VALUES ('macos', '{}'), ('hosts', '{}');`)
  return db
}

const event = (db: Database, time: number, type: string, source: string, payload: object = {}) =>
  db
    .query("INSERT INTO events (id, time, type, source, payload) VALUES (?, ?, ?, ?, ?)")
    .run(crypto.randomUUID(), time, type, source, JSON.stringify(payload))

const attention = (db: Database, time: number, said: object) =>
  event(db, time, "macos.attention", "macos-air", { machine: "air", tracking: true, ...said })

const beat = (db: Database, time: number) => event(db, time, "macos.heartbeat", "macos-air")

const host = (db: Database, time: number, type: string, reason?: string) =>
  event(db, time, type, "runtime", { extension: "macos", machine: "air", run: 1, reason })

type Step = readonly [at: number, happens: (db: Database, at: number) => unknown]

/** Looks each minute for `minutes`, the desktop app linked until `unlinked`: when it's raised. */
const watched = (steps: readonly Step[], minutes: number, unlinked = 0) => {
  const db = brain()
  const away = new Map<string, number>()
  const left = [...steps]
  const raised: number[] = []
  for (let m = 0; m <= minutes; m += 1) {
    const now = T + m * MIN
    while (left[0] !== undefined && T + left[0][0] <= now) {
      const [at, happens] = left.shift() ?? [0, () => null]
      happens(db, T + at)
    }
    event(db, now, "clock.heartbeat", "clock")
    const linked = new Set(m < unlinked ? ["desktop-air"] : [])
    const at = macs(db, now)
      .filter((x) => x.here)
      .map((x) => x.machine)
    const got = desktopsLook(away, { desktops: ["air"], here: at }, linked, now)
    if (got.silent.length > 0) {
      raised.push(m)
    }
  }
  return raised
}

const active = { active: true, locked: false }
const chrome = { ...active, app: "Google Chrome", bundle: "com.google.Chrome" }
const login = { ...active, app: "loginwindow", bundle: "com.apple.loginwindow" }

// Dec 23: the lock's first word, then the Mac asleep before macOS said it was locked.
const slept: Step[] = [
  [0, beat],
  [32 * SEC, (db, at) => attention(db, at, active)],
  [39 * SEC, (db, at) => attention(db, at, chrome)],
  [46 * SEC, (db, at) => attention(db, at, login)],
]

test("a Mac asleep behind an unlocked last word raises nothing", () => {
  const gone: Step = [123 * SEC, (db, at) => host(db, at, "extension.down", "host gone")]
  expect(watched([...slept, gone], 240)).toEqual([])
})

test("nor when the core never heard its host go", () => {
  expect(watched(slept, 240)).toEqual([])
})

test("nor while it wakes by itself for a minute now and then", () => {
  const naps = Array.from({ length: 12 }, (_, i): Step[] => [
    [(20 * i + 10) * MIN, (db, at) => host(db, at, "extension.up")],
    [(20 * i + 10) * MIN + 1, beat],
    [(20 * i + 12) * MIN, (db, at) => host(db, at, "extension.down", "host gone")],
  ]).flat()
  expect(watched([...slept, ...naps], 240)).toEqual([])
})

// Dec 15: 36 minutes in one window, no word of attention in them, its beats coming all along.
test("the app down with the user at a Mac that's awake is raised, however long in one window", () => {
  const beats = Array.from({ length: 13 }, (_, i): Step => [i * 5 * MIN, beat])
  const steps: Step[] = [[0, (db, at) => attention(db, at, chrome)], ...beats]
  expect(watched(steps, 60, 5)[0]).toBe(35)
})

test("a host's restart doesn't hide them, a host gone does until it's back", () => {
  const db = brain()
  attention(db, T, chrome)
  host(db, T + MIN, "extension.down", "Stopped")
  expect(here(db, T + 2 * MIN)?.machine).toBe("air")
  host(db, T + 3 * MIN, "extension.down", "host gone")
  expect(here(db, T + 4 * MIN)).toBeNull()
  expect(macsLine(db, T + 4 * MIN)).toBe(
    "Macs: air not heard from; the user is away from every Mac",
  )
  host(db, T + 5 * MIN, "extension.up")
  expect(here(db, T + 6 * MIN)?.machine).toBe("air")
})

test("locked, or five minutes since their input: not at it", () => {
  const db = brain()
  attention(db, T, { ...chrome, active: false })
  beat(db, T + 1)
  expect(here(db, T + 2 * MIN)?.machine).toBe("air")
  expect(here(db, T + 3 * MIN)).toBeNull()
  attention(db, T + 4 * MIN, { ...login, active: false, locked: true })
  expect(here(db, T + 4 * MIN)).toBeNull()
})
