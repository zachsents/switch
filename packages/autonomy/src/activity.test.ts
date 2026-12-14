import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { EventId } from "@switch/brain"
import type { StoredEvent } from "@switch/brain"

import { activityAt, activityOf } from "./triage.ts"

// Imported now: the log's clock and every membership tag say so, whatever the messages' own dates.
const NOW = Date.UTC(2026, 11, 13, 12, 0, 0)
const AUG_2024 = Date.UTC(2024, 7, 14, 9, 30, 0)

const message = (seq: number, id: string, at: number): StoredEvent => ({
  seq,
  id: EventId.make(id),
  time: NOW,
  type: "texts.message",
  v: 1,
  source: "texts",
  payload: {
    sender: { handle: "jo", via: "imessage" },
    message: { id: `m${String(seq)}`, conversation: "c1", text: "hi", at, unread: false },
  },
})

const store = (rows: readonly { e: StoredEvent; tagged: number }[]) => {
  const db = new Database(":memory:")
  db.run(
    "CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT UNIQUE, time INTEGER, type TEXT, v INTEGER, source TEXT, payload TEXT)",
  )
  let next = 1000
  for (const { e, tagged } of rows) {
    const add = (seq: number, id: string, time: number, type: string, payload: unknown) =>
      db
        .query("INSERT INTO events VALUES (?, ?, ?, ?, 1, 'core', ?)")
        .run(seq, id, time, type, JSON.stringify(payload))
    add(e.seq, e.id, e.time, e.type, e.payload)
    next += 1
    add(next, `tag:${e.id}`, tagged, "space.tagged", {})
  }
  return db
}

const receipt = message(1, "texts:imessage:1:read", AUG_2024)
const imported = message(2, "texts:imessage:2", AUG_2024)
const fresh = message(3, "texts:imessage:3", NOW - 60_000)

test("an Aug 2024 read receipt imported now is history, even about a message the clock calls new", () => {
  expect(activityOf(receipt, NOW).historical).toBe(true)
  expect(activityOf(message(4, "texts:imessage:4:read", NOW - 1000), NOW).historical).toBe(true)
})

test("an old message replayed under a fresh tag is history and keeps its own date", () => {
  const a = activityOf(imported, NOW)
  expect(a.historical).toBe(true)
  expect(a.time).toBe(AUG_2024)
})

test("a real new message is current activity at its own time", () => {
  const a = activityOf(fresh, NOW)
  expect(a.historical).toBe(false)
  expect(a.time).toBe(NOW - 60_000)
})

test("only current activity can become a chat line, a push or an unread mark", () => {
  const db = store([
    { e: receipt, tagged: NOW },
    { e: imported, tagged: NOW },
    { e: fresh, tagged: NOW },
  ])
  // The reads behind chat lines (view), live lines, and direct alerts (notify) all go through this.
  expect(activityAt(db, receipt.seq)).toBeNull()
  expect(activityAt(db, imported.seq)).toBeNull()
  expect(activityAt(db, fresh.seq)?.time).toBe(NOW - 60_000)
  // A later replay or delayed sort does not make history new: the original tag fixes arrival.
  expect(activityAt(db, imported.seq, NOW + 86_400_000)).toBeNull()
  expect(activityAt(db, 999_999)).toBeNull()
})
