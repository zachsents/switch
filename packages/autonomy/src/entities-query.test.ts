// An `entities` query folds each entity's observations in the log's order without sorting the log's
// records whole (Dec 19: one naming no entity sorted all 357,507 observations on disk, 10 to 59 s a
// run, while the core's writes waited), and reads only the entities a required fact narrows it to.
import { Database } from "bun:sqlite"
import { describe, expect, spyOn, test } from "bun:test"

import { byEntityAlone, prepare, run } from "./records-query.ts"

const ZONE = "UTC"

const brain = (entityIndex = true) => {
  const db = new Database(":memory:", { strict: true })
  db.run(`CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, time INTEGER NOT NULL,
    type TEXT NOT NULL, v INTEGER NOT NULL, source TEXT NOT NULL, payload TEXT NOT NULL)`)
  db.run("CREATE INDEX events_type ON events (type, seq)")
  db.run("CREATE INDEX events_time_type ON events (time, type)")
  if (entityIndex) {
    db.run(`CREATE INDEX events_entity ON events (type, json_extract(payload, '$.data.entity'), seq)
      WHERE json_extract(payload, '$.data.entity') IS NOT NULL`)
  }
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

const ids = (text: string, after: number | null = null) =>
  run(db, prepare(text, ZONE), 5000, ZONE, after).rows.map((r) => [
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

  test("an entity it names is read through its own index, as are the few a fact narrows to", () => {
    for (const text of [
      'entities | where id == "msg:2"',
      'entities | where facts.from == "a@x.com"',
    ]) {
      const prepared = spyOn(db, "prepare")
      run(db, prepare(text, ZONE), 5000, ZONE)
      const sqls = prepared.mock.calls.map(([sql]) => sql)
      prepared.mockRestore()
      expect(sqls.length).toBeGreaterThan(0)
      for (const sql of sqls) {
        const plan = planOf(db, sql)
        expect(plan).toContain("events_entity")
        expect(plan).not.toContain("TEMP B-TREE")
      }
    }
  })

  test("after a seq, only the entities later records are about, each folded whole", () => {
    // Through seq 3 msg:2 had no a@x.com; seq 4 gave it, and its subject came from seq 3.
    expect(
      ids('entities | where facts.from == "a@x.com" and facts.subject contains "sign"', 3),
    ).toEqual([["msg:2", "Signing Summary"]])
    // msg:1 matched, but nothing about it came after seq 2.
    expect(ids('entities | where facts.subject == "Renamed"', 2)).toEqual([])
    expect(ids('entities | where facts.subject == "Renamed"', 1)).toEqual([["msg:1", "Renamed"]])
    expect(ids('entities | where id == "msg:4"', 6)).toEqual([["msg:4", "Late"]])
    expect(ids('entities | where id == "msg:1"', 6)).toEqual([])
    // A gone after it takes the entity out as ever.
    expect(ids("entities", 4)).toEqual([["msg:4", "Late"]])
  })

  test("only a query of entities' own facts, nothing of the time, runs from a seq", () => {
    expect(byEntityAlone(prepare('entities | where facts.from == "a@x.com"', ZONE))).toBe(true)
    expect(byEntityAlone(prepare("entities | take 1", ZONE))).toBe(false)
    expect(byEntityAlone(prepare("entities | where observed_at > now() - 1h", ZONE))).toBe(false)
    expect(byEntityAlone(prepare('records | where kind == "observation"', ZONE))).toBe(false)
  })

  test("a brain without the entity index reads an entity's records with its type's", () => {
    const bare = brain(false)
    for (const row of db.query<Record<string, string | number>, []>("SELECT * FROM events").all()) {
      bare
        .query(
          "INSERT INTO events (seq, id, time, type, v, source, payload) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          row.seq ?? 0,
          row.id ?? "",
          row.time ?? 0,
          row.type ?? "",
          row.v ?? 1,
          row.source ?? "",
          row.payload ?? "",
        )
    }
    const prepared = spyOn(bare, "prepare")
    const { rows } = run(
      bare,
      prepare('entities | where facts.from == "a@x.com"', ZONE),
      5000,
      ZONE,
    )
    const sqls = prepared.mock.calls.map(([sql]) => sql)
    prepared.mockRestore()
    expect(rows.map((r) => r.id)).toEqual(["msg:1", "msg:2"])
    // One read a type, not one a type and entity.
    expect(sqls.length).toBe(2)
    bare.close()
  })
})
