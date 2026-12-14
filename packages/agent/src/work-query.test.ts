import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { runQuery } from "@switch/brain"
import type { QuerySource } from "@switch/brain"

import { threadBlocks, threads } from "./events.ts"

const work = threads.sources?.find((s) => s.name === "work")
if (work === undefined) {
  throw new Error("no work source")
}
const plain: QuerySource = { ...work, keysFirst: false }

/**
 * `count` threads with `items` tool calls each in earlier turns, and a turn child each. Most last
 * turns made no tool call, so a thread's last action reads back through all its items.
 */
const brain = (count: number, items: number) => {
  const db = new Database(":memory:")
  db.run(threads.create)
  db.run(threadBlocks.create)
  db.run(
    "CREATE TABLE turn_children (thread TEXT PRIMARY KEY,parent TEXT,owner TEXT,turn TEXT,title TEXT,action TEXT,status TEXT,result TEXT,at INTEGER,n INTEGER)",
  )
  db.run("CREATE INDEX children_order ON turn_children(n)")
  db.run("CREATE TABLE expectations (id TEXT PRIMARY KEY, thread TEXT, what TEXT, status TEXT)")
  db.run("CREATE TABLE scripts (id TEXT PRIMARY KEY, name TEXT, thread TEXT, status TEXT)")
  const thread = db.query(
    "INSERT INTO threads (thread, parent, title, cwd, model, permissions, status, turn, result) VALUES (?, ?, 't', '/', 'm', 'p', ?, ?, 'r')",
  )
  const item = db.query("INSERT INTO thread_items (thread, turn, body) VALUES (?, ?, ?)")
  const child = db.query("INSERT INTO turn_children VALUES (?, ?, ?, ?, 'c', 'wait', ?, '', ?, ?)")
  db.transaction(() => {
    for (let i = 0; i < count; i += 1) {
      const status = ["done", "running", "idle"][i % 3] ?? "done"
      thread.run(`t${i}`, i % 5 === 0 ? null : `t${i % 5}`, status, `u${i}`)
      for (let k = 0; k < items; k += 1) {
        item.run(
          `t${i}`,
          k === items - 1 && i % 4 === 1 ? `u${i}` : `v${i}`,
          JSON.stringify({ kind: "tool", name: `tool${k}` }),
        )
      }
      // Some children share an order key with a thread: both stay in the page.
      child.run(
        `c${i}`,
        `t${i}`,
        `t${i}`,
        `u${i}`,
        i % 2 === 0 ? "running" : "done",
        i,
        i % 4 === 0 ? i : count + i,
      )
    }
    db.run("INSERT INTO thread_blocks VALUES ('t7', 'held')")
    db.run("INSERT INTO expectations VALUES ('x', 't3', 'w', 'open')")
    db.run("INSERT INTO scripts VALUES ('s', 'job', 't6', 'running')")
  })()
  return db
}

const asks = [
  { from: "work", limit: 2 },
  { from: "work", limit: 30 },
  { from: "work", oldest: true, limit: 5 },
  { from: "work", where: [{ field: "status", op: "==", value: "running" }], limit: 7 },
  { from: "work", where: [{ field: "waiting_on", op: "!=", value: "" }] },
  { from: "work", fields: ["thread", "last_action"], limit: 3 },
  { from: "work", latest: "parent", limit: 10 },
] as const

test("a page of work finds its keys first, with the same rows", () => {
  const db = brain(400, 3)
  for (const ask of asks) {
    expect(runQuery(db, [work], ask)).toEqual(runQuery(db, [plain], ask))
  }
})

const median = (db: Database, source: QuerySource) => {
  const times: number[] = []
  for (let i = 0; i < 7; i += 1) {
    const start = performance.now()
    runQuery(db, [source], { from: "work", limit: 2 })
    times.push(performance.now() - start)
  }
  return times.toSorted((a, b) => a - b)[3] ?? 0
}

test("a page of work costs its rows, not every thread's items", () => {
  const few = brain(2000, 2)
  const many = brain(2000, 40)
  const keyed = [median(few, work), median(many, work)] as const
  const whole = [median(few, plain), median(many, plain)] as const
  console.log(
    "work page ms, few/many items: keys first",
    keyed.map((t) => t.toFixed(2)),
    "whole",
    whole.map((t) => t.toFixed(2)),
  )
  // Twenty times the items per thread: reading them all for every thread grows with them.
  expect(keyed[1]).toBeLessThan(Math.max(2 * keyed[0], 2))
  expect(keyed[1]).toBeLessThan(whole[1] / 2)
})
