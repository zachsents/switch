// What's done in a widget drawn from Jot, kept in the brain: the last value of each of its #ids, one
// write once they rest (`widget.state`); an `!action` pressed in a view the agent made, which wakes
// its space's agent (`jot.acted`, core's chat.ts); a `?action` waiting for the agent's yes or no
// (`jot.asked`, `widget.answered`); a block that failed as a client ran it, given back to the agent
// that wrote it (`jot.faulted`); and the block it fixed, the view changed wherever it's shown
// (`widget.changed`). Clients hear the `widget.` ones on their stream; the `jot.` ones are the core's.
import type { Database } from "bun:sqlite"
import { BlobHash, defineCommand, defineEvent, on } from "@switch/brain"
import type { Projection } from "@switch/brain"
import { Schema } from "effect"

const Values = Schema.Record(Schema.String, Schema.Unknown)

/** Which widget, and where it's shown when the client knows. */
export const WidgetRef = Schema.Struct({
  app: Schema.String,
  name: Schema.String,
  input: Schema.optionalKey(Values),
  placement: Schema.optionalKey(Schema.String),
  space: Schema.optionalKey(Schema.String),
  /** The chat line it's in, by its seq. */
  message: Schema.optionalKey(Schema.Union([Schema.Finite, Schema.String])),
  item: Schema.optionalKey(Schema.String),
})
export type WidgetRef = typeof WidgetRef.Type

const sorted = (v: unknown): unknown => {
  if (Array.isArray(v)) {
    return v.map(sorted)
  }
  if (typeof v !== "object" || v === null) {
    return v
  }
  return Object.fromEntries(
    Object.entries(v)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, x]) => [k, sorted(x)]),
  )
}

/** A widget's own: its app, name and input, whatever order the input's keys came in. */
export const widgetKey = (app: string, name: string, input: Readonly<Record<string, unknown>>) =>
  Object.keys(input).length === 0
    ? `${app}/${name}`
    : `${app}/${name}?${JSON.stringify(sorted(input))}`

/** #ids changed in a widget, for every other place it's shown; `by` is the client's copy that did. */
export const WidgetState = defineEvent(
  "widget.state",
  1,
  Schema.Struct({ widget: WidgetRef, key: Schema.String, values: Values, by: Schema.String }),
)

/** What was pressed in a widget. */
const pressed = {
  call: Schema.String,
  widget: WidgetRef,
  key: Schema.String,
  space: Schema.String,
  view: Schema.String,
  action: Schema.String,
  /** What the agent reads: what was pressed, and what it carried. */
  text: Schema.String,
}
export const JotActed = defineEvent("jot.acted", 1, Schema.Struct(pressed))
export const JotAsked = defineEvent("jot.asked", 1, Schema.Struct(pressed))

/** The agent's word on a `?action`. */
export const WidgetAnswered = defineEvent(
  "widget.answered",
  1,
  Schema.Struct({
    call: Schema.String,
    yes: Schema.Boolean,
    why: Schema.optionalKey(Schema.String),
  }),
)

/** A view the agent made is kept: who made it, and where. */
export const JotMade = defineEvent(
  "jot.made",
  1,
  Schema.Struct({
    name: Schema.String,
    thread: Schema.NullOr(Schema.String),
    space: Schema.NullOr(Schema.String),
  }),
)

/** A block of a view failed as a client ran it; its agent gets a turn to fix it. */
export const JotFaulted = defineEvent(
  "jot.faulted",
  1,
  Schema.Struct({
    name: Schema.String,
    /** Which of its fenced blocks, from 0, and its code's hash as it failed. */
    block: Schema.Finite,
    code: Schema.String,
    /** Who wrote it, when that's known, and the space it's in. */
    thread: Schema.NullOr(Schema.String),
    space: Schema.String,
    text: Schema.String,
  }),
)

/** A view the agent made reads otherwise from now on, wherever it's shown: read it again. */
export const WidgetChanged = defineEvent(
  "widget.changed",
  1,
  Schema.Struct({ widget: WidgetRef, version: BlobHash }),
)

export interface Ask {
  readonly call: string
  readonly key: string
  readonly view: string
  readonly action: string
  readonly time: number
}

/** How long a `?action` nobody answered still waits: past it, it's pressed again. */
const ASK_MS = 24 * 3600 * 1000

/** What waits for the agent in a widget. */
export const asksIn = (db: Database, key: string, now: number) =>
  db
    .query<Ask, [string, number]>(
      "SELECT call, key, view, action, time FROM jot_asks WHERE key = ? AND yes IS NULL AND time > ? ORDER BY time",
    )
    .all(key, now - ASK_MS)

const parse: (json: string) => unknown = JSON.parse

/** What a widget's #ids were last set to. */
export const stateOf = (db: Database, key: string): Readonly<Record<string, unknown>> =>
  Object.fromEntries(
    db
      .query<{ id: string; value: string }, [string]>(
        "SELECT id, value FROM jot_state WHERE key = ? ORDER BY id",
      )
      .all(key)
      .map((r) => [r.id, parse(r.value)]),
  )

/** A view the agent made: who made it and where, the version it's at now, and the blocks it was asked to fix. */
export interface Made {
  readonly thread: string | null
  readonly space: string | null
  readonly version: string | null
  readonly faults: readonly {
    readonly block: number
    readonly code: string
    readonly time: number
  }[]
}

export const madeOf = (db: Database, name: string): Made => {
  const row = db
    .query<{ thread: string | null; space: string | null; version: string | null }, [string]>(
      "SELECT thread, space, version FROM jot_views WHERE name = ?",
    )
    .get(name)
  return {
    thread: row?.thread ?? null,
    space: row?.space ?? null,
    version: row?.version ?? null,
    faults: db
      .query<{ block: number; code: string; time: number }, [string]>(
        "SELECT block, code, time FROM jot_faults WHERE name = ? ORDER BY time",
      )
      .all(name),
  }
}

export const jot: Projection = {
  name: "jot",
  version: 1,
  tables: ["jot_state", "jot_asks", "jot_views", "jot_faults"],
  create: `
    CREATE TABLE jot_state (key TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (key, id)) WITHOUT ROWID;
    CREATE TABLE jot_asks (call TEXT PRIMARY KEY, key TEXT NOT NULL, view TEXT NOT NULL, action TEXT NOT NULL,
      space TEXT NOT NULL, time INTEGER NOT NULL, yes INTEGER, why TEXT);
    CREATE INDEX jot_asks_key ON jot_asks (key) WHERE yes IS NULL;
    CREATE TABLE jot_views (name TEXT PRIMARY KEY, thread TEXT, space TEXT, version TEXT);
    CREATE TABLE jot_faults (name TEXT NOT NULL, block INTEGER NOT NULL, code TEXT NOT NULL, time INTEGER NOT NULL,
      PRIMARY KEY (name, block, code));`,
  on: [
    on(WidgetState, (db, p) => {
      const set = db.query(
        "INSERT INTO jot_state (key, id, value) VALUES (?, ?, ?) ON CONFLICT (key, id) DO UPDATE SET value = excluded.value",
      )
      for (const [id, value] of Object.entries(p.values)) {
        set.run(p.key, id, JSON.stringify(value))
      }
    }),
    on(JotAsked, (db, p, e) => {
      db.query(
        "INSERT OR IGNORE INTO jot_asks (call, key, view, action, space, time) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(p.call, p.key, p.view, p.action, p.space, e.time)
    }),
    on(WidgetAnswered, (db, p) => {
      db.query("UPDATE jot_asks SET yes = ?, why = ? WHERE call = ?").run(
        p.yes ? 1 : 0,
        p.why ?? null,
        p.call,
      )
    }),
    on(JotMade, (db, p) => {
      db.query("INSERT OR IGNORE INTO jot_views (name, thread, space) VALUES (?, ?, ?)").run(
        p.name,
        p.thread,
        p.space,
      )
    }),
    on(JotFaulted, (db, p, e) => {
      db.query(
        "INSERT OR IGNORE INTO jot_faults (name, block, code, time) VALUES (?, ?, ?, ?)",
      ).run(p.name, p.block, p.code, e.time)
    }),
    on(WidgetChanged, (db, p) => {
      db.query(
        "INSERT INTO jot_views (name, version) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET version = excluded.version",
      ).run(p.widget.name, p.version)
    }),
  ],
  snapshot: () => null,
}

/** The agent's yes or no to a `?action`, once. */
export const AnswerWidget = defineCommand({
  type: "widget.answer",
  payload: WidgetAnswered.payload,
  load: (db, p) =>
    db
      .query<{ yes: number | null }, [string]>("SELECT yes FROM jot_asks WHERE call = ?")
      .get(p.call),
  decide: (ask, p) => {
    if (ask === null) {
      return { reject: `Nothing asked by ${p.call}` }
    }
    return ask.yes === null
      ? { events: [WidgetAnswered.make(p)] }
      : { reject: `Answered already: ${ask.yes === 1 ? "yes" : "no"}` }
  },
})

export const jotConfig = {
  events: [WidgetState, JotActed, JotAsked, WidgetAnswered, JotMade, JotFaulted, WidgetChanged],
  projections: [jot],
  commands: [AnswerWidget],
}
