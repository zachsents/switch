import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"

import { unsaved } from "./measures.ts"

const DAY = 24 * 3600 * 1000
const now = Date.UTC(2026, 11, 5)

const brain = (readings: readonly { type: string; payload: unknown; time?: number }[]) => {
  const db = new Database(":memory:")
  db.run(
    "CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT, time INTEGER, type TEXT, source TEXT, payload TEXT)",
  )
  db.run("CREATE INDEX events_time ON events(time)")
  for (const [i, r] of readings.entries()) {
    db.run("INSERT INTO events (id, time, type, source, payload) VALUES (?, ?, ?, ?, ?)", [
      `e${i}`,
      r.time ?? now,
      r.type,
      "test",
      JSON.stringify(r.payload),
    ])
  }
  return db
}

describe("unsaved", () => {
  test("work left past a day is one trouble per machine; fresh work isn't", () => {
    const db = brain([
      {
        type: "macos.repos",
        payload: {
          machine: "air",
          repos: [
            {
              path: "/r/a",
              issues: [{ kind: "uncommitted", detail: "3 files", since: now - 2 * DAY }],
            },
            {
              path: "/r/b",
              issues: [{ kind: "unpushed", detail: "main: 1 commit", since: now - 3_600_000 }],
            },
          ],
        },
      },
      { type: "linux.repos", payload: { machine: "nuc", repos: [] } },
    ])
    const found = unsaved(db, now)
    expect(found.map((r) => r.id)).toEqual(["unsaved:air"])
    expect(found[0]?.text).toContain("/r/a: uncommitted changes, 3 files, untouched 2 days")
    expect(found[0]?.text).not.toContain("/r/b")
  })

  test("only a machine's newest reading counts, so saving it closes the trouble", () => {
    const old = {
      path: "/r/a",
      issues: [{ kind: "stash", detail: "1 stash", since: now - 5 * DAY }],
    }
    const db = brain([
      { type: "macos.repos", payload: { machine: "air", repos: [old] }, time: now - 3_600_000 },
      { type: "macos.repos", payload: { machine: "air", repos: [] } },
    ])
    expect(unsaved(db, now)).toEqual([])
  })
})
