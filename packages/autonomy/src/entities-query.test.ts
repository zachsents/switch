// An `entities` query folds each entity's observations in the log's order without sorting the log's
// records whole (Dec 19: one naming no entity sorted all 357,507 observations on disk, 10 to 59 s a
// run, while the core's writes waited), and reads only the entities a required fact narrows it to.
import { Database } from "bun:sqlite"
import { describe, expect, spyOn, test } from "bun:test"

import { prepare, run } from "./records-query.ts"

const ZONE = "UTC"

const brain = () => {
  const db = new Database(":memory:", { strict: true })
  db.run(`CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, time INTEGER NOT NULL,
    type TEXT NOT NULL, v INTEGER NOT NULL, source TEXT NOT NULL, payload TEXT NOT NULL)`)
  db.run("CREATE INDEX events_type ON events (type, seq)")
  db.run("CREATE INDEX events_time_type ON events (time, type)")
  return db
}

let n = 0
const observe = (
  db: Database,
  type: string,
  entity: string,
  facts: Record<string, unknown>,
  kind = "observation",
  extra: Record<string, unknown> = {},
) => {
  n += 1
  db.query(
    "INSERT INTO events (id, time, type, v, source, payload) VALUES (?, ?, ?, 1, 'ext', ?)",
  ).run(
    `e${n}`,
    1000 + n,
    type,
    JSON.stringify({ kind, stream: `${type}/x`, data: { entity, facts, ...extra } }),
  )
}

const planOf = (db: Database, sql: string) =>
  db
    .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
    .all()
    .map((r) => r.detail)
    .join("; ")

const db = brain()
// Two senses observing the same entities, interleaved: the fold must follow seq across both types.
observe(db, "mail.observation", "msg:1", { from: "a@x.com", subject: "Hello" })
observe(db, "crm.observation", "msg:1", { subject: "Renamed" })
observe(db, "mail.observation", "msg:2", { from: "b@x.com", subject: "Signing Summary" })
observe(db, "crm.observation", "msg:2", { from: "a@x.com" })
observe(db, "mail.observation", "msg:3", { from: "a@x.com", subject: "Other" })
observe(db, "crm.observation", "msg:3", {}, "gone")
observe(db, "mail.observation", "msg:4", { from: "a@x.com", subject: "Late", n: 7 })
observe(db, "mail.observation", "msg:4", { from: "c@x.com" })

const ids = (text: string) =>
  run(db, prepare(text, ZONE), 5000, ZONE).rows.map((r) => [
    r.id,
    typeof r.facts === "object" && r.facts !== null && "subject" in r.facts
      ? r.facts.subject
      : null,
  ])

describe("entities", () => {
  test("folds observations in seq order across types", () => {
    expect(ids("entities")).toEqual([
      ["msg:1", "Renamed"],
      ["msg:2", "Signing Summary"],
      ["msg:4", "Late"],
    ])
  })

  test("a required fact narrows to the entities that said it, and the fold still decides", () => {
    // msg:2 took a@x.com later from another sense; msg:4 said it, then said otherwise; msg:3 is gone.
    expect(ids('entities | where facts.from == "a@x.com"')).toEqual([
      ["msg:1", "Renamed"],
      ["msg:2", "Signing Summary"],
    ])
    expect(
      ids('entities | where facts.from == "a@x.com" and facts.subject contains "sign"'),
    ).toEqual([["msg:2", "Signing Summary"]])
    expect(ids('entities | where facts.from in ("c@x.com", "b@x.com")')).toEqual([
      ["msg:4", "Late"],
    ])
    expect(ids("entities | where facts.n == 7")).toEqual([["msg:4", "Late"]])
    expect(ids('entities | where facts.from == "nobody@x.com"')).toEqual([])
    expect(ids('entities | where id == "msg:2" and facts.from == "a@x.com"')).toEqual([
      ["msg:2", "Signing Summary"],
    ])
  })

  test("conditions it can't narrow by still find what the fold says", () => {
    expect(ids('entities | where facts.from != "b@x.com"')).toEqual([
      ["msg:1", "Renamed"],
      ["msg:2", "Signing Summary"],
      ["msg:4", "Late"],
    ])
    expect(ids('entities | where facts.subject contains "re"')).toEqual([["msg:1", "Renamed"]])
  })

  test("no statement sorts the log's records in a temporary B-tree", () => {
    for (const text of [
      "entities",
      'entities | where facts.from == "a@x.com"',
      'entities | where id startswith "msg:"',
    ]) {
      const queried = spyOn(db, "query")
      const prepared = spyOn(db, "prepare")
      run(db, prepare(text, ZONE), 5000, ZONE)
      const sqls = [...queried.mock.calls, ...prepared.mock.calls].map(([sql]) => sql)
      queried.mockRestore()
      prepared.mockRestore()
      const read = sqls.filter((sql) => sql.includes("FROM events") && !sql.includes("LIMIT 1"))
      expect(read.length).toBeGreaterThan(0)
      for (const sql of read) {
        expect(planOf(db, sql)).not.toContain("TEMP B-TREE")
      }
    }
  })
})
