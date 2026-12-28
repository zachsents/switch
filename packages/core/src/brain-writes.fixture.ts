// The writer test's brain: a counter projection, and commands that add to it, one slowly.
import type { Database } from "bun:sqlite"
import { Schema } from "effect"

import { defineCommand, defineEvent, on } from "@switch/brain"
import type { Projection } from "@switch/brain"

export const Added = defineEvent("test.added", 1, Schema.Struct({ by: Schema.Number }))

export const counter: Projection = {
  name: "test_counter",
  version: 1,
  tables: ["test_counter"],
  create: "CREATE TABLE test_counter (id INTEGER PRIMARY KEY, n INTEGER NOT NULL)",
  on: [
    on(Added, (db, { by }) => {
      db.run(
        "INSERT INTO test_counter (id, n) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET n = n + excluded.n",
        [by],
      )
    }),
  ],
  snapshot: (db) => db.query<{ n: number }, []>("SELECT n FROM test_counter").get()?.n ?? 0,
}

const total = (db: Database) =>
  db.query<{ n: number }, []>("SELECT n FROM test_counter").get()?.n ?? 0

/** Adds `by`, unless the total would pass 100. */
export const Add = defineCommand({
  type: "test.add",
  payload: Schema.Struct({ by: Schema.Number }),
  load: total,
  decide: (n, p) =>
    n + p.by > 100 ? { reject: "past 100" } : { events: [{ type: Added.type, payload: p }] },
})

/** Adds 1, holding the thread it's decided on for `ms`, as a write waiting on the disk would. */
export const AddSlowly = defineCommand({
  type: "test.add-slowly",
  payload: Schema.Struct({ ms: Schema.Number }),
  load: (db, p) => {
    Bun.sleepSync(p.ms)
    return total(db)
  },
  decide: () => ({ events: [{ type: Added.type, payload: { by: 1 } }] }),
})

/** The writer signals that it has the command and cannot finish until the reader releases it.
 * A command run inline signals that instead: waiting on its own thread would deadlock. */
export const AddHeld = defineCommand({
  type: "test.add-held",
  payload: Schema.Struct({ gate: Schema.instanceOf(Int32Array) }),
  load: (db, { gate }) => {
    Atomics.store(gate, 0, Bun.isMainThread ? -1 : 1)
    Atomics.notify(gate, 0)
    Atomics.wait(gate, 0, 1)
    return total(db)
  },
  decide: () => ({ events: [{ type: Added.type, payload: { by: 1 } }] }),
})

export const parts = {
  events: [Added],
  projections: [counter],
  commands: [Add, AddSlowly, AddHeld],
}
