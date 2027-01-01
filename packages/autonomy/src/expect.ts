// Expectation: "X by T, else wake." One primitive for scheduled work ("I'll check back at 5"), watches
// ("when the print finishes, put up the card") and confirmations ("make sure the deploy landed").
// Each belongs to the work that made it (its thread) and is judged against the brain, not guessed:
// - `when`, a query that finds nothing until it happens: the moment it finds something, its work
//   wakes to do what it said; once that turn is over its `check` (or `when`) runs again, and
//   finding nothing then is a surprise. If T comes first, that's a miss its work hears.
// - `check`, a query that shows it held: run at T; holding, it's met with no turn; not, its work
//   wakes with `otherwise`, and the check runs again after: still nothing is a surprise.
// - none of these: triage marks it met when an event shows it; at T it lapses and wakes its work.
// T is only ever a real time, cited by its source (a date someone gave, an ETA, a schedule, a
// print's end). A wait with a `when`, or one hanging on an ask in the user's queue (a `when` on that
// item closing), has none: it waits until it fires, they answer, or its work is dropped. The user,
// Nov 22: "Why would it just silently wait till Tuesday to check? … completely arbitrary, made-up,
// inflated timelines". A watch hands its work every row it finds: one that turns up while the turn
// it woke runs, or before its run after, wakes the work again with it (Nov 22: a second access code
// entered during the first's turn was found after it and counted as met, never reaching the work;
// Switchboard's watches.rs had the same gap). A watch on a state (a work's status, an item closing)
// is met once nothing new turns up after its turn. One on a work whose find has gone by then (a
// task cut off by a usage limit that carried on, or steered back to work) watches again, and wakes
// its work once it holds again, as a row of a work's later turn is new (Nov 24: watches on tasks
// fired on a usage-limit cut, were judged broken minutes later as the tasks carried on, and their
// surprises stayed open after the tasks ended and reported). A watch on the log stays open: once
// its turn is
// over it goes back to watching, and each new event it matches wakes its work again, until its
// `check` holds after a wake, the scripts whose events it names end, its work drops it, or its work
// is dropped (Nov 23: a watch "on each
// box progress event" was met two minutes after the first, the agent saying it was still open; the
// run's failure an hour on reached no one). And an event a script records for its work reaches
// that work: one no open watch of it matches wakes it anyway, so what runs outside a turn always
// has its owner hear it end. A watch on the log wakes only for what's new, not for records that
// only say something changed, unless it asks for those; one whose work let 3 wakes in a row pass
// with nothing done is closed, and the work hears why (`news`, `ignored`).
// When its work is dropped (a task cancelled, its space archived) it's retired with it, and so is a
// watch on a task that's dropped: it won't end any other way.
import type { Database } from "bun:sqlite"
import {
  Attachment,
  Brain,
  defineCommand,
  defineEvent,
  defineRead,
  dependsOf,
  EventId,
  hashOf,
  HOME,
  on,
  passed,
  Query,
  react,
  SpaceId,
  startOf,
  ThreadId,
  touches,
  whenDue,
} from "@switch/brain"
import type { Found, Projection } from "@switch/brain"
import { waitingEvent } from "@switch/agent"
import type { Image } from "@switch/agent"
import { Effect, Option, Schema, Stream } from "effect"

import { fieldsOf, items, ReviseItem } from "./items.ts"
import { field, text } from "./json.ts"
import { raise, resolve, troubled } from "./surprise.ts"

export const ExpectationSet = defineEvent(
  "expectation.set",
  1,
  Schema.Struct({
    id: Schema.String,
    space: SpaceId,
    /** What should happen, as an event would show it. */
    what: Schema.String,
    /** When, in ms: the latest it may come. Only a real time, with its source; a watch has none. */
    by: Schema.optionalKey(Schema.Number),
    /** Where `by` comes from: a date someone gave, an ETA, a schedule, a print's end. */
    source: Schema.optionalKey(Schema.String),
    /** What to do if it doesn't. */
    otherwise: Schema.String,
    /** The work that made it, which it wakes. Its space's thread when unset. */
    thread: Schema.optionalKey(ThreadId),
    check: Schema.optionalKey(Query),
    when: Schema.optionalKey(Query),
    promise: Schema.optionalKey(Schema.Boolean),
    /**
     * The seq of the agent's message a promise was read from (promises.ts): it's judged on what
     * happened from then, and it's a promise of the agent's words rather than one its work set.
     */
    said: Schema.optionalKey(Schema.Number),
  }),
)

/** `seq` is the event that showed it happened, 0 when a query or a judge did. */
export const ExpectationMet = defineEvent(
  "expectation.met",
  1,
  Schema.Struct({ id: Schema.String, seq: Schema.Number }),
)

/** Its time came and it hadn't happened (and, for a watch, that's a miss). */
export const ExpectationLapsed = defineEvent(
  "expectation.lapsed",
  1,
  Schema.Struct({ id: Schema.String }),
)

export const ExpectationDropped = defineEvent(
  "expectation.dropped",
  1,
  Schema.Struct({ id: Schema.String }),
)

/** Its work woke for it: `when` found something, or T came with it not kept. */
export const ExpectationWoke = defineEvent(
  "expectation.woke",
  1,
  Schema.Struct({
    id: Schema.String,
    /** What it found, or why it woke. */
    found: Schema.String,
    /** When it's judged again. */
    judgeAt: Schema.Number,
    /** The rows its work has been woken with so far, by key (a watch's). */
    rows: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
)

/** A watch on the log, its turn over, watches again: each new event it matches wakes its work. */
export const ExpectationWatching = defineEvent(
  "expectation.watching",
  1,
  Schema.Struct({ id: Schema.String }),
)

/** Judged not kept after its wake. */
export const ExpectationBroken = defineEvent(
  "expectation.broken",
  1,
  Schema.Struct({ id: Schema.String, why: Schema.String }),
)

export type ExpectationStatus = "open" | "met" | "lapsed" | "dropped" | "broken"

export interface Expectation {
  readonly id: string
  readonly space: SpaceId
  readonly thread: ThreadId | null
  readonly what: string
  readonly by: number | null
  readonly source: string | null
  readonly otherwise: string
  readonly check: Query | null
  readonly when: Query | null
  readonly promise: boolean
  readonly status: ExpectationStatus
  /** Set when its work woke for it. */
  readonly wokeAt: number | null
  /** The rows its work has been woken with, by key (rowKey). */
  readonly wokeRows: readonly string[]
  readonly judgeAt: number | null
  readonly setAt: number
  /** The log's seq when it was set: a watch on the log looks only after it. */
  readonly setSeq: number
  readonly closedAt: number | null
  /** The seq of the agent's message it was read from, for one promises.ts wrote. */
  readonly said: number | null
}

interface Row {
  readonly id: string
  readonly space: SpaceId
  readonly thread: ThreadId | null
  readonly what: string
  readonly by: number | null
  readonly source: string | null
  readonly otherwise: string
  readonly check_q: string | null
  readonly when_q: string | null
  readonly promise: number
  readonly status: ExpectationStatus
  readonly woke_at: number | null
  readonly woke_rows: string | null
  readonly judge_at: number | null
  readonly set_at: number
  readonly set_seq: number
  readonly closed_at: number | null
  readonly said: number | null
}

const decodeQuery = Schema.decodeUnknownSync(Schema.fromJsonString(Query))
const decodeKeys = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))

const toExpectation = (r: Row): Expectation => ({
  id: r.id,
  space: r.space,
  thread: r.thread,
  what: r.what,
  by: r.by,
  source: r.source,
  otherwise: r.otherwise,
  check: r.check_q === null ? null : decodeQuery(r.check_q),
  when: r.when_q === null ? null : decodeQuery(r.when_q),
  promise: r.promise === 1,
  status: r.status,
  wokeAt: r.woke_at,
  wokeRows: r.woke_rows === null ? [] : decodeKeys(r.woke_rows),
  judgeAt: r.judge_at,
  setAt: r.set_at,
  setSeq: r.set_seq,
  closedAt: r.closed_at,
  said: r.said,
})

const close = (status: ExpectationStatus) => (db: Database, id: string, time: number) => {
  db.query(
    "UPDATE expectations SET status = ?, closed_at = ? WHERE id = ? AND status = 'open'",
  ).run(status, time, id)
}

export const expectations: Projection = {
  name: "expectations",
  version: 6,
  tables: ["expectations"],
  create: `
    CREATE TABLE expectations (id TEXT PRIMARY KEY, space TEXT NOT NULL, thread TEXT,
      what TEXT NOT NULL, by INTEGER, source TEXT, otherwise TEXT NOT NULL, check_q TEXT,
      when_q TEXT, promise INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'open',
      woke_at INTEGER, woke_rows TEXT, judge_at INTEGER, set_at INTEGER NOT NULL,
      set_seq INTEGER NOT NULL, closed_at INTEGER, said INTEGER);
    CREATE INDEX expectations_open ON expectations (status, by);`,
  on: [
    on(ExpectationSet, (db, p, e) => {
      // Setting one again moves it: a new time or wording replaces the old, and it waits anew.
      db.query(
        `INSERT INTO expectations (id, space, thread, what, by, source, otherwise, check_q, when_q,
           promise, set_at, set_seq, said) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET space = excluded.space, thread = excluded.thread,
           what = excluded.what, by = excluded.by, source = excluded.source,
           otherwise = excluded.otherwise, check_q = excluded.check_q, when_q = excluded.when_q,
           promise = excluded.promise, status = 'open', woke_at = NULL, woke_rows = NULL,
           judge_at = NULL, set_at = excluded.set_at, set_seq = excluded.set_seq, closed_at = NULL,
           said = excluded.said`,
      ).run(
        p.id,
        p.space,
        p.thread ?? null,
        p.what,
        p.by ?? null,
        p.source ?? null,
        p.otherwise,
        p.check === undefined ? null : JSON.stringify(p.check),
        p.when === undefined ? null : JSON.stringify(p.when),
        p.promise === true ? 1 : 0,
        e.time,
        e.seq,
        p.said ?? null,
      )
    }),
    on(ExpectationWoke, (db, p, e) => {
      db.query(
        "UPDATE expectations SET woke_at = ?, judge_at = ?, woke_rows = ? WHERE id = ? AND status = 'open'",
      ).run(e.time, p.judgeAt, p.rows === undefined ? null : JSON.stringify(p.rows), p.id)
    }),
    // The rows it woke its work with stay, so none wakes it twice.
    on(ExpectationWatching, (db, p) => {
      db.query(
        "UPDATE expectations SET woke_at = NULL, judge_at = NULL WHERE id = ? AND status = 'open'",
      ).run(p.id)
    }),
    on(ExpectationMet, (db, p, e) => {
      close("met")(db, p.id, e.time)
    }),
    on(ExpectationLapsed, (db, p, e) => {
      close("lapsed")(db, p.id, e.time)
    }),
    on(ExpectationDropped, (db, p, e) => {
      close("dropped")(db, p.id, e.time)
    }),
    on(ExpectationBroken, (db, p, e) => {
      close("broken")(db, p.id, e.time)
    }),
  ],
  snapshot: (db) => openExpectations(db),
  sources: [
    {
      name: "expectations",
      description:
        "id, space, thread (the work it wakes), what, by (ms; none for a watch), source (where by comes from), status (open, met, lapsed, dropped, broken), woke_at, closed_at, when and check (its queries; one that waits on an item has a when on that item).",
      select:
        'SELECT id, space, thread, what, by, source, otherwise, promise, status, woke_at, set_at, closed_at, when_q AS "when", check_q AS "check", rowid AS n FROM expectations',
      columns: [
        "id",
        "space",
        "thread",
        "what",
        "by",
        "source",
        "otherwise",
        "promise",
        "status",
        "woke_at",
        "set_at",
        "closed_at",
        "when",
        "check",
        "n",
      ],
      json: ["when", "check"],
      named: ["when", "check"],
      time: "set_at",
      order: "n",
      depends: ["expectation."],
    },
  ],
}

/** Open ones, soonest first, watches with no time last; in `spaces` when given. */
export const openExpectations = (db: Database, spaces?: readonly string[]): Expectation[] => {
  const rows = db
    .query<Row, []>("SELECT * FROM expectations WHERE status = 'open' ORDER BY by IS NULL, by")
    .all()
    .map(toExpectation)
  return spaces === undefined ? rows : rows.filter((x) => spaces.includes(x.space))
}

export const getExpectation = (db: Database, id: string) => {
  const row = db.query<Row, [string]>("SELECT * FROM expectations WHERE id = ?").get(id)
  return row ? toExpectation(row) : null
}

/**
 * Watches on a state, broken, whose surprise is still open: what `sweep` looks at again. A promise
 * or one with a check is its work's to answer.
 */
const brokenWatches = (db: Database): Expectation[] =>
  db
    .query<Row, []>(
      `SELECT e.* FROM expectations e JOIN surprises s ON s.id = 'broken:' || e.id
       WHERE s.status = 'open' AND e.status = 'broken' AND e.when_q IS NOT NULL
         AND e.check_q IS NULL`,
    )
    .all()
    .map(toExpectation)
    .filter((x) => x.when !== null && !onLog(x.when))

/** The tasks a watch on a state names: a work's thread or parent it waits on. */
export const tasksOf = (q: Query) =>
  (q.where ?? []).flatMap((c) =>
    (c.field === "thread" || c.field === "parent") &&
    c.op === "==" &&
    typeof c.value === "string" &&
    c.value.startsWith("task-")
      ? [c.value]
      : [],
  )

const droppedTask = (db: Database, task: string) =>
  db
    .query(
      "SELECT 1 FROM events WHERE type = 'task.dropped' AND json_extract(payload, '$.task') = ? LIMIT 1",
    )
    .get(task) !== null

/** One triage may mark met: no query or judge of its own decides it. Scheduled work cannot be inferred complete. */
export const plain = (x: Expectation) => x.check === null && x.when === null && !x.promise

export const Expect = defineCommand({
  type: "expectation.set",
  payload: ExpectationSet.payload,
  load: (db, p) => db.query("SELECT id FROM spaces WHERE id = ?").get(p.space) !== null,
  decide: (exists, p) =>
    exists ? { events: [ExpectationSet.make(p)] } : { reject: "No such space" },
})

export const DropExpectation = defineCommand({
  type: "expectation.drop",
  payload: ExpectationDropped.payload,
  load: (db, p) => getExpectation(db, p.id),
  decide: (x, p) => {
    if (!x) {
      return { reject: "No such expectation" }
    }
    return { events: x.status === "open" ? [ExpectationDropped.make(p)] : [] }
  },
})

export const ExpectationRead = defineEvent(
  "expectation.read",
  1,
  Schema.Struct({
    through: Schema.Number,
    messages: Schema.Array(Schema.Struct({ seq: Schema.Number, p: Schema.Number })),
    promises: Schema.Number,
    retired: Schema.Number,
    checksDropped: Schema.Number,
    cost: Schema.Number,
  }),
)
export const expectConfig = {
  events: [
    ExpectationRead,
    ExpectationSet,
    ExpectationMet,
    ExpectationLapsed,
    ExpectationDropped,
    ExpectationWoke,
    ExpectationWatching,
    ExpectationBroken,
  ],
  projections: [expectations],
  commands: [Expect, DropExpectation],
}

const at = (ms: number) =>
  Temporal.Instant.fromEpochMilliseconds(ms).toLocaleString("en-US", {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  })

/** What a lapsed expectation wakes its work with, at its time. */
export const lapseText = (x: Expectation, by: number) =>
  `Expected by ${at(by)}: ${x.what}. It hasn't happened. ${x.otherwise}`.trim()

/** A row a watch found, by what names it: its id, else its place in the log, else all of it. */
export const rowKey = (row: Readonly<Record<string, unknown>>) => {
  const named = row.id ?? row.seq ?? row.n
  if (typeof named !== "string" && typeof named !== "number") {
    return JSON.stringify(row)
  }
  // A work's row is the same thread through each of its turns: a later turn is news.
  return row.id === undefined && row.seq === undefined && typeof row.turn === "string"
    ? `${named}:${row.turn}`
    : String(named)
}

const onLog = (q: Query) => (q.from ?? "events") === "events"

/** A watch as the passes keep where they read it through: moved, it's another. */
const lookedKey = (x: Expectation) => `${x.id}:${x.setSeq}`

/** A watch on the log looks only at what came after it was set. */
export const scoped = (q: Query, after: number): Query =>
  onLog(q) ? { ...q, where: [...(q.where ?? []), { field: "seq", op: ">", value: after }] } : q

/** A watch on the log: it stays open after its wake, for each new event it matches. */
export const standing = (x: Pick<Expectation, "when">) => x.when !== null && onLog(x.when)

/**
 * When it's next due: its time until it wakes, its judging after. A standing watch that went back
 * to watching has none: its time was for the first of what it found, which came.
 */
const dueAt = (x: Expectation) => {
  if (x.wokeAt !== null) {
    return x.judgeAt
  }
  return x.wokeRows.length === 0 ? x.by : null
}

/**
 * Why a watch or check can't be kept, or null. One with no condition finds every row: on the log,
 * every event after it was set. Keys a query doesn't have are dropped when it's read, so a query
 * string (`{query: "entities | where …"}`) arrives as `{}` (Nov 22: watches set that way woke on
 * their own tool results).
 */
export const unconditioned = (q: Query) =>
  [...(q.where ?? []), ...(q.having ?? [])].length === 0 && q.since === undefined
    ? `${JSON.stringify(q)} has no condition, so it finds every row. Give a structured query as brain_query takes it, {"from": …, "where": [{"field": …, "op": …, "value": …}]}, not a query string.`
    : null

/** A few rows, for a wake or a tool's answer. */
export const brief = (found: Found) => {
  const n = found.rows.length
  const shown = JSON.stringify(found.rows.slice(0, 3))
  return `${n} row${n === 1 ? "" : "s"}: ${shown.length > 600 ? `${shown.slice(0, 600)}…` : shown}`
}

const MINUTE = 60_000
/** How often a broken watch's open surprise is looked at again. */
const SWEEP_MS = 5 * MINUTE
/** How often watches look at what landed. */
const WATCH_MS = 3000
/** The watches' cursor, kept at least this often while events land. */
const KEEP_MS = 10 * 60_000
const WATCHES = "expect-watches"
/**
 * A wake's start is let go of after this long: the wake waits in the record, so whatever frees its
 * thread starts it (sessions.ts `kick`).
 */
const KICK_MS = MINUTE
/** The watches stand still when something landed this long ago that no pass has read. */
const STILL_MS = 5 * MINUTE
const STILL = `still:${WATCHES}`
/** After a wake: a watch is judged once its turn is over, a check ten minutes on. */
const AFTER_WATCH = 2 * MINUTE
const AFTER_DEADLINE = 10 * MINUTE
/** Judged anyway this long after its time, even with a turn still running in its work. */
const JUDGE_ANYWAY = 30 * MINUTE
/** The most files a wake carries: the newest rows' first. */
const FILES_MAX = 4
const decodeFile = Schema.decodeUnknownOption(Attachment)

/** The files the rows' events carry (`attachments` in the payload): a print's camera frames. */
export const filesOf = (found: Found): Attachment[] =>
  found.rows
    .flatMap((row): readonly unknown[] => {
      const files = field(row.payload, "attachments")
      return Array.isArray(files) ? files : []
    })
    .flatMap((f) => {
      const blob = hashOf(text(field(f, "blob")) ?? "")
      return Option.toArray(
        decodeFile({
          blob,
          name: field(f, "name"),
          type: field(f, "type"),
          size: field(f, "size"),
        }),
      )
    })
    .slice(0, FILES_MAX)

const clip = (s: string, n: number) => {
  const flat = s.replaceAll(/\s+/gu, " ").trim()
  return flat.length > n ? `${flat.slice(0, n)}…` : flat
}

/** How long ago something was, the way people say it: "12 min ago" (words.rs `ago`). */
export const ago = (time: number, now: number) => {
  const minutes = Math.floor(Math.max(0, now - time) / MINUTE)
  if (minutes < 60) {
    return `${minutes} min ago`
  }
  return minutes < 2880
    ? `${Math.floor(minutes / 60)} h ago`
    : `${Math.floor(minutes / 1440)} days ago`
}

/** A moment as "Sun Nov 22 03:15", in `zone` (Switchboard's "%a %b %-d %H:%M"). */
export const moment = (ms: number, zone: string) => {
  const t = Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone)
  const name = (o: Intl.DateTimeFormatOptions) => t.toLocaleString("en-US", o)
  const hm = `${String(t.hour).padStart(2, "0")}:${String(t.minute).padStart(2, "0")}`
  return `${name({ weekday: "short" })} ${name({ month: "short" })} ${t.day} ${hm}`
}

const running = (db: Database, thread: ThreadId) =>
  db.query<{ status: string }, [string]>("SELECT status FROM threads WHERE thread = ?").get(thread)
    ?.status === "running"

/** The work an expectation wakes: the thread that made it, else its space's. */
const workOfIn = (config: ExpectConfig, x: Expectation) => x.thread ?? config.threadOf(x.space)

/** One held back, by what it is now: a new time or a wake makes it another. */
const keyOf = (x: Expectation) => `${x.id}:${x.setSeq}:${x.wokeAt ?? 0}`

export interface ExpectConfig {
  /** A space's master thread. */
  readonly threadOf: (space: SpaceId) => ThreadId
  /**
   * Starts what waits for a thread in the record: between tool calls of its running turn, or a turn
   * of its own. A wake waits there from the write that says it woke, so a restart can't lose it.
   */
  readonly kick: (thread: ThreadId) => Effect.Effect<void>
  /** How long a kick may take, and the watches stand still, in ms: `KICK_MS` and `STILL_MS`. */
  readonly kickMs?: number
  readonly stillMs?: number
  /** Files as a turn takes them: the lines it reads them by, and the images it sees. */
  readonly attached?: (
    files: readonly Attachment[],
  ) => Effect.Effect<{ readonly note: string; readonly images: readonly Image[] }>
}

/** Watches, deadlines and judging, and retiring what dropped work made. */
export const expectationWorker = (config: ExpectConfig) =>
  Effect.gen(function* working() {
    const brain = yield* Brain
    const scope = yield* Effect.scope
    const { kickMs = KICK_MS, stillMs = STILL_MS } = config
    // A thread's start goes by itself, one at a time and only so long: a pass goes over every watch
    // of every thread, and one whose program never answered held them all for 93 minutes (Dec 25).
    // One asked for meanwhile comes after it, as it may have read what waits before that landed.
    const kicking = new Map<ThreadId, { again: boolean }>()
    const kick = (thread: ThreadId): Effect.Effect<void> =>
      Effect.suspend(() => {
        const under = kicking.get(thread)
        if (under !== undefined) {
          under.again = true
          return Effect.void
        }
        const own = { again: false }
        kicking.set(thread, own)
        const once = Effect.gen(function* starting() {
          own.again = false
          const done = yield* Effect.timeoutOption(config.kick(thread), `${kickMs} millis`)
          if (Option.isNone(done)) {
            yield* Effect.logWarning(
              `${thread}: its wake hasn't started in ${Math.round(kickMs / 1000)} s; it waits in the record`,
            )
          }
        }).pipe(Effect.ignoreCause({ log: "Warn" }))
        return Effect.asVoid(
          Effect.forkIn(
            once.pipe(
              Effect.repeat({ while: () => own.again }),
              Effect.ensuring(
                Effect.sync(() => {
                  kicking.delete(thread)
                }),
              ),
            ),
            scope,
          ),
        )
      })
    const ingest = (type: string, key: string, payload: unknown) =>
      Effect.orDie(brain.ingest([{ id: EventId.make(key), type, source: "autonomy", payload }]))
    // A record and the wake it owes its work, in one write, then the work started.
    const ingestWaking = (
      type: string,
      key: string,
      payload: unknown,
      x: Expectation,
      say: string,
      files: readonly Attachment[] = [],
    ) =>
      Effect.gen(function* waking() {
        const thread = workOfIn(config, x)
        const { note, images } =
          files.length === 0 || config.attached === undefined
            ? { note: "", images: [] }
            : yield* config.attached(files)
        yield* Effect.orDie(
          brain.ingest([
            { id: EventId.make(key), type, source: "autonomy", payload },
            waitingEvent(`${key}:wake`, {
              thread,
              text: "",
              note: note === "" ? say : `${say}\n\n${note}`,
              from: "steer",
              ...(images.length > 0 && { images }),
            }),
          ]),
        )
        yield* kick(thread)
      })

    const holds = (q: Query, x: Expectation, after = x.setSeq) =>
      Effect.map(Effect.option(brain.query(scoped(q, after))), (found) =>
        Option.isSome(found) && found.value.rows.length > 0 ? found.value : null,
      )

    // When each one held back is looked at again: one still waiting rests, one whose work is
    // running is looked at each minute (watch.rs:76-79, `resting` and `rested`).
    const later = new Map<string, number>()
    const evaluate = (x: Expectation) =>
      Effect.map(
        holds(x.check ?? x.when ?? {}, x),
        (found) => (x.check ?? x.when) !== null && found !== null,
      )

    const woke = (
      x: Expectation,
      found: string,
      judgeAt: number,
      say: string,
      rows: readonly string[] = [],
      files: readonly Attachment[] = [],
    ) =>
      Effect.gen(function* waking() {
        // Each wake its own: a watch that wakes again for new rows counts them.
        const again = x.wokeRows.length === 0 ? "" : `:${rows.length}`
        yield* ingestWaking(
          ExpectationWoke.type,
          `woke:${x.id}:${x.setSeq}${again}`,
          { id: x.id, found, judgeAt, ...(rows.length > 0 && { rows }) },
          x,
          say,
          files,
        )
      })

    // Met, a surprise its earlier setting raised (the same id, moved) is over too.
    const met = (x: Expectation) =>
      Effect.andThen(
        ingest(ExpectationMet.type, `met:${x.id}:${x.setSeq}`, { id: x.id, seq: 0 }),
        resolve(`broken:${x.id}`),
      )

    const broken = (x: Expectation, why: string) =>
      Effect.gen(function* breaking() {
        yield* ingestWaking(
          ExpectationBroken.type,
          `broken:${x.id}:${x.setSeq}`,
          { id: x.id, why },
          x,
          `${why} Do it now, or say why it can't be.`,
        )
        yield* raise({
          id: `broken:${x.id}`,
          space: x.space,
          thread: workOfIn(config, x),
          kind: "broken",
          text: why,
        })
      })

    // At its time, still waiting.
    const due = (x: Expectation, by: number) =>
      Effect.gen(function* deadline() {
        if (x.when !== null) {
          yield* ingestWaking(
            ExpectationLapsed.type,
            `lapsed:${x.id}:${x.setSeq}`,
            { id: x.id },
            x,
            `What you waited for hasn't come by ${at(by)}: ${x.what}. Find out why. ${x.otherwise}`.trim(),
          )
          return
        }
        if (x.check === null) {
          yield* ingestWaking(
            ExpectationLapsed.type,
            x.promise ? `scheduled:${x.id}:${x.setSeq}` : `lapsed:${x.id}:${by}`,
            { id: x.id },
            x,
            x.promise
              ? `Scheduled work: ${x.what}. ${x.otherwise} Verify any conditions, approval and prior completion before acting. If still waiting, attach to the actual trigger.`
              : lapseText(x, by),
          )
          return
        }
        if (yield* evaluate(x)) {
          yield* met(x)
          return
        }
        yield* woke(
          x,
          "deadline",
          Date.now() + AFTER_DEADLINE,
          `Expected by ${at(by)}: ${x.what}. Its check finds nothing. ${x.otherwise}`.trim(),
        )
      })

    /** Whether a watch on the log matches the event at `seq`. */
    const matches = (x: Expectation, seq: number) => {
      const q = x.when ?? {}
      return Effect.map(
        holds({ ...q, where: [...(q.where ?? []), { field: "seq", op: "==", value: seq }] }, x),
        (found) => found !== null,
      )
    }

    // What a watch finds that's news: on the log, an entity's first record, not one that only says
    // it changed (read, delivered, edited), unless the watch asks for its changes (`asksForChanges`).
    const findNews = (x: Expectation, after = x.setSeq) =>
      Effect.gen(function* finding() {
        const found = yield* holds(x.when ?? {}, x, after)
        if (found === null) {
          return null
        }
        const rows = yield* brain.read(newsRead, x, found.rows)
        return rows.length > 0 ? { rows } : null
      })

    // A watch that woke its work IDLE_WAKES times in a row with nothing done about any of them is
    // closed rather than woken again, and its work hears why in its next turn: each wake is a turn.
    const closeIdle = (x: Expectation) =>
      Effect.gen(function* closing() {
        yield* ingest(ExpectationDropped.type, `idle:${x.id}:${x.setSeq}`, { id: x.id })
        yield* raise({
          id: `idle:${x.id}:${x.setSeq}`,
          space: x.space,
          thread: workOfIn(config, x),
          kind: "other",
          text: `Watch ${x.id} (${clip(x.what, 120)}) is closed: it woke you ${IDLE_WAKES} times in a row and you acted on none of them. It watched ${JSON.stringify(x.when)}. If it's still wanted, set a narrower one that finds only what you'd act on.`,
        })
      })

    // A watch found something: its work does what it said, with each row it hasn't been woken with.
    const fire = (x: Expectation, found: Found) =>
      Effect.gen(function* firing() {
        if (
          standing(x) &&
          x.wokeRows.length > 0 &&
          (yield* brain.read(ignoredRead, x, workOfIn(config, x)))
        ) {
          yield* closeIdle(x)
          return
        }
        yield* wake(x, found)
      })

    const wake = (x: Expectation, found: Found) => {
      const keys = found.rows.map(rowKey)
      const fresh = { rows: found.rows.filter((_, i) => !x.wokeRows.includes(keys[i] ?? "")) }
      const what =
        x.wokeRows.length === 0
          ? `What you were waiting for happened (${brief(fresh)})`
          : `More of what you were waiting for happened since (${brief(fresh)}; you were woken with ${x.wokeRows.length} before)`
      // How it stands once this turn is over, so the work knows whether it still watches.
      const after = standing(x)
        ? `Watch ${x.id} stays open${scriptsOf(x).length === 0 ? "" : " while its script runs"}: each new event it matches wakes you again${x.check === null ? "" : ", until its check holds"}. Drop it (expect, drop) once nothing more is coming.`
        : `Watch ${x.id} is met once this turn is over: for more of it, set another.`
      return woke(
        x,
        brief(fresh),
        Date.now() + AFTER_WATCH,
        `${what}. Now: ${x.what}\n${after}`,
        [...new Set([...x.wokeRows, ...keys])],
        filesOf(fresh),
      )
    }

    // Where the passes have read each watch on the log through. One reads what landed since, never
    // the whole log back to when it was set: a broad one (a payload containing a name) read every
    // event since then on each pass, a second of the disk on the core's thread every few seconds,
    // and tens of seconds when memory was short. A move (a new set seq) starts it again.
    const looked = new Map<string, number>()

    const watchAgain = (x: Expectation) =>
      ingest(ExpectationWatching.type, `watching:${x.id}:${x.setSeq}:${x.wokeAt ?? 0}`, {
        id: x.id,
      })

    // After its wake: kept now, or a surprise its work hears. A watch's rows that its work wasn't
    // woken with wake it again with them. A standing one then watches again, unless its check
    // holds; any other is met once nothing new turns up.
    const judge = (x: Expectation) =>
      Effect.gen(function* judging() {
        // One woken before its rows were kept (none listed) is judged as it was.
        if (x.when !== null && x.wokeRows.length > 0) {
          // What landed since the pass that woke it: the rows before were all looked at.
          const found = yield* findNews(x, looked.get(lookedKey(x)) ?? x.setSeq)
          if (found !== null && found.rows.some((r) => !x.wokeRows.includes(rowKey(r)))) {
            yield* fire(x, found)
            return
          }
        }
        if (standing(x)) {
          const gone = yield* brain.read(scriptGoneRead, x)
          const over = gone || (x.check !== null && (yield* evaluate(x)))
          yield* over ? met(x) : watchAgain(x)
          return
        }
        if (yield* evaluate(x)) {
          yield* met(x)
          return
        }
        // A watch on a state whose find has gone (its task carried on after a usage limit, or was
        // steered back to work) watches again: it wakes its work once it holds again.
        if (x.when?.from === "work" && x.check === null) {
          yield* watchAgain(x)
          return
        }
        yield* broken(
          x,
          `${x.what}: ${x.check === null ? "what the watch found" : "its check"} doesn't hold after the turn it woke.`,
        )
      })

    // A surprise a watch on a state raised once it broke is over when what it waited for holds now
    // (the task it watched ended after all) or the task it watched was dropped: looked at every few
    // minutes, so none stays open after what it was about came out.
    let swept = 0
    const sweep = Effect.gen(function* sweeping() {
      if (Date.now() - swept < SWEEP_MS) {
        return
      }
      swept = Date.now()
      const stale = yield* brain.read(brokenWatchesRead)
      for (const x of stale) {
        const when = x.when ?? {}
        const dropped = yield* brain.read(anyDroppedRead, tasksOf(when))
        if (dropped || (yield* evaluate(x))) {
          yield* resolve(`broken:${x.id}`)
        }
      }
    })

    const tick = Effect.gen(function* ticking() {
      yield* Effect.ignore(sweep, { log: "Warn" })
      const now = Date.now()
      const open = yield* brain.read(openRead)
      const keys = new Set(open.map(keyOf))
      for (const key of later.keys()) {
        if (!keys.has(key)) {
          later.delete(key)
        }
      }
      for (const x of open) {
        const time = dueAt(x)
        if (time === null || time > now || (later.get(keyOf(x)) ?? 0) > now) {
          continue
        }
        const busy = yield* brain.read(runningRead, workOfIn(config, x))
        if (x.promise && x.when === null && x.wokeAt !== null) {
          yield* met(x)
        } else if (busy && x.wokeAt !== null && now - time < JUDGE_ANYWAY) {
          later.set(keyOf(x), now + MINUTE)
        } else if (x.wokeAt === null && x.by !== null) {
          yield* due(x, x.by)
        } else {
          yield* judge(x)
        }
      }
    })
    // Watches run again when what landed can change them, from where they left off: what landed as
    // the core stopped is read once it's back. Their cursor is kept each time one fires, and every
    // ten minutes; read again, an event fires nothing twice, as one woken isn't watched any more.
    let seen = yield* startOf(WATCHES)
    // The last core read every watch open then through its cursor, at least.
    const start = seen
    const kept = { seq: seen, at: Date.now() }
    const keep = Effect.suspend(() => {
      kept.seq = seen
      kept.at = Date.now()
      return passed(WATCHES, seen)
    })
    // One open watch over what landed up to `through`, of `types`: whether it fired.
    const lookOver = (x: Expectation, types: readonly string[], through: number) =>
      Effect.gen(function* looking() {
        let fired = false
        // One set before these were refused never fires.
        if (
          x.when !== null &&
          unconditioned(x.when) === null &&
          types.some((t) => touches(dependsOf(brain.sources, x.when ?? {}), t))
        ) {
          const from = Math.max(x.setSeq, looked.get(lookedKey(x)) ?? start)
          const found = yield* findNews(x, from)
          // One watching again wakes only for what it hasn't woken its work with.
          if (found !== null && found.rows.some((r) => !x.wokeRows.includes(rowKey(r)))) {
            yield* fire(x, found)
            fired = true
          }
        }
        looked.set(lookedKey(x), through)
        return fired
      })
    // What the last whole pass read through.
    const read = { through: seen }
    const watch = Effect.gen(function* watching() {
      const through = yield* brain.read(headRead)
      if (through === seen) {
        read.through = through
        return
      }
      const types = yield* brain.read(typesBetweenRead, seen, through)
      const recorded = yield* brain.read(scriptRecordsRead, seen, through)
      seen = through
      let fired = false
      const open = yield* brain.read(watchingRead)
      for (const x of open) {
        fired = (yield* lookOver(x, types, through)) || fired
      }
      // What a script records for its work is that work's to hear: one no open watch of the work
      // matches wakes it anyway.
      if (recorded.length > 0) {
        const watches = yield* brain.read(standingRead)
        for (const r of recorded) {
          let heard = false
          for (const x of watches.filter((w) => workOfIn(config, w) === r.thread)) {
            if (yield* matches(x, r.seq)) {
              heard = true
              break
            }
          }
          // A watch on a script's events ends with it, unless its end is one of them: nothing more
          // comes.
          if (r.type === SCRIPT_ENDED) {
            for (const w of watches.filter(
              (x) => x.wokeAt === null && x.space === r.space && scriptsOf(x).includes(r.script),
            )) {
              if (!(yield* matches(w, r.seq))) {
                yield* met(w)
              }
            }
          }
          if (!heard) {
            yield* Effect.orDie(
              brain.ingest([
                waitingEvent(`script-heard:${r.seq}`, {
                  thread: r.thread,
                  text: "",
                  note: `Your script ${r.script} recorded ${r.type}${r.data === "" ? "" : `: ${r.data}`}. No watch of yours is open for it.`,
                  from: "steer",
                }),
              ]),
            )
            yield* kick(r.thread)
            fired = true
          }
        }
      }
      if (fired || (seen > kept.seq && Date.now() - kept.at >= KEEP_MS)) {
        yield* keep
      }
      read.through = through
    })
    // Whether the passes keep up. Apart from them, so one that hangs or a watcher that died is seen:
    // nothing else says it, as every wait on an event just goes on waiting.
    const lookStill = Effect.gen(function* looking() {
      const { through } = read
      const landed = yield* brain.read(landedAfterRead, through)
      const late = landed === null ? 0 : Date.now() - landed
      if (late < stillMs) {
        yield* resolve(STILL)
        return
      }
      yield* troubled(
        {
          id: STILL,
          space: HOME,
          thread: null,
          kind: "stopped",
          text: `The reactor ${WATCHES} (expect.ts) stands still: it read the log through event ${through}, and what landed after it has waited ${Math.round(late / MINUTE)} min. No expectation with a \`when\` wakes anyone until it moves. See what its pass waits on (the core's log, a thread whose wake never started).`,
        },
        { threadOf: config.threadOf, kick },
      )
    })

    // Work dropped: its expectations go with it. An item it took out of the user's queue to
    // rework comes back as it is when its work ends, dropped or not, so it's never stranded.
    // From its cursor, so work dropped as the core stopped still takes its expectations with it.
    const retire = react(
      "expect-retire",
      (e) => e.type === "task.dropped" || e.type === "task.ended" || e.type === "space.archived",
      (e) =>
        Effect.gen(function* retiring() {
          const task = text(field(e.payload, "task"))
          const space = text(field(e.payload, "id"))
          const { gone, reworked } = yield* brain.read(retiredRead, e.type, task, space)
          for (const x of gone) {
            yield* ingest(ExpectationDropped.type, `retired:${x.id}:${e.seq}`, { id: x.id })
            yield* resolve(`broken:${x.id}`)
          }
          for (const i of reworked) {
            const back = { ...fieldsOf(i) }
            delete back.revising
            yield* Effect.ignore(
              brain.dispatch({
                id: `back:${i.id}:${e.seq}`,
                type: ReviseItem.type,
                source: "autonomy",
                payload: back,
              }),
              { log: "Warn" },
            )
          }
        }),
    )
    yield* Effect.forkScoped(retire)

    // The watches look over what landed as it lands, a batch at most every WATCH_MS; first over
    // what landed since their cursor.
    const head = yield* brain.read(headRead)
    yield* Effect.forkScoped(
      Effect.andThen(
        Effect.ignore(watch, { log: "Warn" }),
        brain.changes(head).pipe(
          Stream.groupedWithin(4096, `${WATCH_MS} millis`),
          Stream.runForEach(() => Effect.ignore(watch, { log: "Warn" })),
        ),
      ),
    )

    // periodic: standing still is time passing with nothing read, which no event says.
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.andThen(
          Effect.sleep(`${Math.min(MINUTE, stillMs)} millis`),
          Effect.ignore(lookStill, { log: "Warn" }),
        ),
      ),
    )

    // Run as any expectation changes, and at the time the next is due. One held back is next
    // looked at when its rest or minute is up, not at its passed time. The broken watches' sweep
    // is due every SWEEP_MS: what breaks one (a task it reads gone quiet) says nothing.
    yield* whenDue(
      "Expectations",
      (e) => e.type.startsWith("expectation."),
      Effect.gen(function* timing() {
        yield* Effect.ignore(tick, { log: "Warn" })
        let next = swept + SWEEP_MS
        for (const x of yield* brain.read(openRead)) {
          const own = dueAt(x)
          const t = own === null ? null : Math.max(own, later.get(keyOf(x)) ?? 0)
          if (t !== null && t < next) {
            next = t
          }
        }
        return next
      }),
    )
  })

/**
 * Whether a watch asks for an entity's changes, not just what's new: it names one of its facts, the
 * one entity it's about, or keeps the newest record per key. A print's state, a PR's checks.
 */
const asksForChanges = (q: Query) =>
  q.latest !== undefined ||
  [...(q.where ?? []), ...(q.having ?? [])].some(
    (c) =>
      c.field.startsWith("payload.data.facts.") ||
      (c.field === "payload.data.entity" && (c.op === "==" || c.op === "in")),
  )

const entityOf = (row: Readonly<Record<string, unknown>>) => {
  const { payload } = row
  if (typeof payload !== "object" || payload === null || !("data" in payload)) {
    return null
  }
  const { data } = payload
  return typeof data === "object" &&
    data !== null &&
    "entity" in data &&
    typeof data.entity === "string"
    ? data.entity
    : null
}

/**
 * The rows that are news to a watch on the log: each a record of something new, or the first about
 * its entity. A later record about one (read, delivered, edited, its state said again) only says it
 * changed (triage's `firstAbout`, Switchboard's `wakes.first`). The user, Nov 23: a watch for mail
 * from someone woke a full turn on each read receipt of his texts.
 */
const news = (db: Database, x: Expectation, rows: readonly Readonly<Record<string, unknown>>[]) => {
  if (x.when === null || !onLog(x.when) || asksForChanges(x.when)) {
    return rows
  }
  const firsts = firstsOf(db)
  const first = db.query<{ seq: number | null }, [string, string]>(
    "SELECT min(seq) AS seq FROM events WHERE type = ? AND json_extract(payload, '$.data.entity') = ?",
  )
  return rows.filter((row) => {
    const entity = entityOf(row)
    const { seq, type } = row
    if (entity === null || typeof seq !== "number" || typeof type !== "string") {
      return true
    }
    const key = `${type}\n${entity}`
    let earliest = firsts.get(key)
    if (earliest === undefined) {
      earliest = first.get(type, entity)?.seq ?? seq
      firsts.set(key, earliest)
    }
    return earliest === seq
  })
}

/**
 * How many wakes in a row a watch's work may let pass without acting before it's closed. On the 77
 * wakes log watches gave Nov 21-23, the work acted after 0 idle wakes in a row 58 times, after 1
 * twice, after 2 once, and never after 3 or more; the one watch that went 3 and on (mail from
 * someone, waking on his texts' read receipts) went 8 with nothing done.
 */
const IDLE_WAKES = 3

/** Tools that only read, or choose nothing: a turn that called only these didn't act. */
const READS = new Set([
  "Read",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "ToolSearch",
  "search_tools",
  "autonomy_nothing",
  "wait",
  "task_status",
  "skills_read",
])
const ACTS_IN_BRAIN = new Set(["brain_react", "brain_show_widget"])

/** A call's tool as the agent named it: through the gateway's `call_tool`, or its own name. */
const toolOf = (name: string, input: string | null) => {
  if (!name.endsWith("call_tool")) {
    return name.split("__").at(-1) ?? name
  }
  const given: unknown = input === null ? null : JSON.parse(input)
  return typeof given === "object" &&
    given !== null &&
    "name" in given &&
    typeof given.name === "string"
    ? given.name
    : ""
}

const acts = (tool: string) =>
  ACTS_IN_BRAIN.has(tool) || !(READS.has(tool) || tool.startsWith("brain_"))

/**
 * Whether the work let the last IDLE_WAKES wakes this watch gave it pass without acting on any: the
 * turn that took each (the first after it in the work) is over and called nothing but reads.
 */
const ignored = (db: Database, x: Expectation, work: ThreadId) => {
  const wakes = db
    .query<{ seq: number }, [number, string, number]>(
      `SELECT seq FROM events WHERE type = 'expectation.woke' AND seq > ?
         AND json_extract(payload, '$.id') = ? ORDER BY seq DESC LIMIT ?`,
    )
    .all(x.setSeq, x.id, IDLE_WAKES)
  if (wakes.length < IDLE_WAKES) {
    return false
  }
  const taker = db.query<{ turn: string }, [string, number]>(
    "SELECT turn FROM thread_items WHERE thread = ? AND seq > ? ORDER BY seq LIMIT 1",
  )
  const now = db
    .query<{ status: string; turn: string | null }, [string]>(
      "SELECT status, turn FROM threads WHERE thread = ?",
    )
    .get(work)
  const tools = db.query<{ name: string; input: string | null }, [string, number, string]>(
    `SELECT json_extract(body, '$.name') AS name, json_extract(body, '$.input') AS input
       FROM thread_items WHERE thread = ? AND seq > ? AND turn = ? AND json_extract(body, '$.kind') = 'tool'`,
  )
  return wakes.every((w) => {
    const turn = taker.get(work, w.seq)?.turn
    if (turn === undefined || (now?.status === "running" && now.turn === turn)) {
      return false
    }
    return !tools.all(work, w.seq, turn).some((t) => acts(toolOf(t.name, t.input)))
  })
}

/** A script's end on its own (core's scripts.ts `ScriptEnded`). */
const SCRIPT_ENDED = "script.ended"

/** The scripts whose events a watch is on: those its conditions name. */
const scriptsOf = (x: Pick<Expectation, "when">) =>
  (x.when?.where ?? []).flatMap((c) =>
    c.field === "payload.script" && c.op === "==" && typeof c.value === "string" ? [c.value] : [],
  )

/** Values a condition holds a field to: one, or any of a few. */
const heldTo = (q: Query, name: string) =>
  (q.where ?? []).flatMap((c): readonly unknown[] => {
    if (c.field !== name) {
      return []
    }
    if (c.op === "==") {
      return [c.value]
    }
    return c.op === "in" && Array.isArray(c.value) ? c.value : []
  })

/**
 * Whether a query finds only the ends of finite jobs set in this space: work that runs to its end
 * by itself. A script set as a watch, or not found, is not one: it may look for what someone does.
 */
export const ownJobs = (db: Database, space: string, q: Query) => {
  const types = heldTo(q, "type")
  const names = heldTo(q, "payload.script")
  if (!onLog(q) || types.length === 0 || names.length === 0) {
    return false
  }
  const purpose = db.query<{ purpose: string | null }, [string, string]>(
    `SELECT json_extract(e.payload, '$.purpose') AS purpose
       FROM scripts s JOIN events e ON e.seq = s.gen WHERE s.space = ? AND s.name = ?`,
  )
  return (
    types.every((t) => t === SCRIPT_ENDED) &&
    names.every((n) => typeof n === "string" && purpose.get(space, n)?.purpose === "job")
  )
}

/** Whether every script a watch is on was set in its space and runs no more. */
const scriptGone = (db: Database, x: Expectation) => {
  const names = scriptsOf(x)
  const status = db.query<{ status: string }, [string, string]>(
    "SELECT status FROM scripts WHERE space = ? AND name = ?",
  )
  return (
    names.length > 0 &&
    names.every((name) => {
      const s = status.get(x.space, name)
      return s !== null && s.status !== "running"
    })
  )
}

interface Recorded {
  readonly seq: number
  readonly type: string
  readonly space: SpaceId
  readonly thread: ThreadId
  readonly script: string
  readonly data: string
}

/** What scripts recorded for a work between two points of the log: their events and their ends. */
const scriptRecords = (db: Database, after: number, through: number) =>
  db
    .query<Recorded, [number, number]>(
      `SELECT seq, type, json_extract(payload, '$.space') AS space,
         json_extract(payload, '$.thread') AS thread,
         json_extract(payload, '$.script') AS script,
         coalesce(json_extract(payload, '$.data') || '', '') AS data
       FROM events WHERE seq > ? AND seq <= ? AND source = 'script'
         AND json_extract(payload, '$.thread') IS NOT NULL ORDER BY seq`,
    )
    .all(after, through)
    .map((r) => ({ ...r, data: clip(r.data, 600) }))

const typesBetween = (db: Database, after: number, through: number) =>
  db
    .query<{ type: string }, [number, number]>(
      "SELECT DISTINCT type FROM events WHERE seq > ? AND seq <= ?",
    )
    .all(after, through)
    .map((r) => r.type)

const head = (db: Database) =>
  db.query<{ seq: number | null }, []>("SELECT max(seq) AS seq FROM events").get()?.seq ?? 0

// The reads above, by name, so they run in the core's reader threads (brain's reads.ts).

/**
 * Each entity's first record, by type and entity, as this connection found it: a record's seq on
 * the log never changes, so it's asked once per connection.
 */
const firstSeqs = new WeakMap<Database, Map<string, number>>()
const firstsOf = (db: Database) => {
  const known = firstSeqs.get(db) ?? new Map<string, number>()
  firstSeqs.set(db, known)
  return known
}

const newsRead = defineRead(
  "autonomy/expect/news",
  (db, x: Expectation, rows: readonly Readonly<Record<string, unknown>>[]) => news(db, x, rows),
)

const ignoredRead = defineRead("autonomy/expect/ignored", (db, x: Expectation, work: ThreadId) =>
  ignored(db, x, work),
)

const scriptGoneRead = defineRead("autonomy/expect/script-gone", (db, x: Expectation) =>
  scriptGone(db, x),
)

const brokenWatchesRead = defineRead("autonomy/expect/broken-watches", (db) => brokenWatches(db))

/** Whether any of these tasks was dropped. */
const anyDroppedRead = defineRead("autonomy/expect/any-dropped", (db, tasks: readonly string[]) =>
  tasks.some((t) => droppedTask(db, t)),
)

const openRead = defineRead("autonomy/expect/open", (db) => openExpectations(db))

const runningRead = defineRead("autonomy/expect/running", (db, thread: ThreadId) =>
  running(db, thread),
)

const headRead = defineRead("autonomy/expect/head", (db) => head(db))

/** When the first event after `through` landed; null when none has. */
const landedAfterRead = defineRead(
  "autonomy/expect/landed-after",
  (db, through: number) =>
    db
      .query<{ time: number }, [number]>(
        "SELECT time FROM events WHERE seq > ? ORDER BY seq LIMIT 1",
      )
      .get(through)?.time ?? null,
)

const typesBetweenRead = defineRead(
  "autonomy/expect/types-between",
  (db, after: number, through: number) => typesBetween(db, after, through),
)

const scriptRecordsRead = defineRead(
  "autonomy/expect/script-records",
  (db, after: number, through: number) => scriptRecords(db, after, through),
)

/** Open watches that haven't woken their work yet. */
const watchingRead = defineRead("autonomy/expect/watching", (db) =>
  openExpectations(db).filter((x) => x.when !== null && x.wokeAt === null),
)

/** Open watches on the log that a script's events can wake. */
const standingRead = defineRead("autonomy/expect/standing", (db) =>
  openExpectations(db).filter((x) => standing(x) && unconditioned(x.when ?? {}) === null),
)

/**
 * What goes when work is dropped (a task dropped or ended, a space archived): the expectations it
 * made and the watches on it (none for a task that ended), and the items it took out to rework.
 */
const retiredRead = defineRead(
  "autonomy/expect/retired",
  (db, type: string, task: string, space: string) => {
    const archived = type === "space.archived"
    return {
      // What it made, and a watch on it ending: dropped, it won't end any other way.
      gone:
        type === "task.ended"
          ? []
          : openExpectations(db).filter((x) =>
              archived
                ? x.space === space
                : x.thread === task ||
                  (x.when !== null && !onLog(x.when) && tasksOf(x.when).includes(task)),
            ),
      reworked: items(db, { status: "open" }).filter(
        (i) =>
          i.revising !== undefined && (archived ? i.space === space : i.revising.thread === task),
      ),
    }
  },
)
