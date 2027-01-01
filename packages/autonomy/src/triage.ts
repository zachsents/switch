// Triage: a small model reads tagged events in batches and sorts each into ignore, a note on its
// space, or wake. The same call gives the other spaces it bears on (mentions), the open
// expectations it meets. It never makes a space: an event stays in the space it was tagged to.
// Notes fill each space's "since you last looked" delta; wakes go to the space's agent at once.
// A batch takes seconds, so wakes also have a fast path: one decision per event as it's tagged.
import type { Database } from "bun:sqlite"
import {
  allSpaces,
  Brain,
  defineEvent,
  defineRead,
  EventId,
  HOME,
  ItemId,
  labelsOf,
  on,
  removalsOf,
  removedFrom,
  SpaceId,
  SpaceTagged,
  SpaceUntagged,
} from "@switch/brain"
import type { Incoming, Line, Projection, Space, StoredEvent, ThreadId } from "@switch/brain"
import { Models, OnServer } from "@switch/models"
import type { Question } from "@switch/models"
import { Triage as TriageSlot, waitingEvent } from "@switch/agent"
import type { Wake } from "@switch/agent"
import { messageOf, reactionOf } from "switch-ext-kit"
import { Effect, Layer, Option, Schema } from "effect"

import { ANSWER, BEARING, asRecord, bore } from "./bearing.ts"
import { ExpectationMet, openExpectations, plain } from "./expect.ts"
import { ItemClosed, items as allItems } from "./items.ts"
import { field, isRecord, jsonOf, strings, text } from "./json.ts"
import type { Expectation } from "./expect.ts"
import { messageReferences } from "./message-mentions.ts"
import { ownerOf, repeats } from "./owner.ts"
import {
  AT_ONCE,
  BATCH_MS,
  GIVE_UP_MS,
  GUIDE,
  RETRY_MS,
  TRIGGER_BATCH_MS,
  TriageDecided,
  bodyOf,
  oneLine,
  recordLine,
  recordQuestion,
} from "./ponder.ts"
import { isQuery } from "./records-query.ts"
import type { WakeFilter, WakeRule } from "./rules.ts"

const VERDICTS = ["ignore", "note", "wake"] as const
export type Sorting = (typeof VERDICTS)[number]

/** One batch. `through` is the last tag it read, ignored ones included. */
export const TriageSorted = defineEvent(
  "triage.sorted",
  1,
  Schema.Struct({
    through: Schema.Number,
    items: Schema.Array(
      Schema.Struct({
        seq: Schema.Number,
        /** The event's. */
        time: Schema.Number,
        space: SpaceId,
        verdict: Schema.Literals(["note", "wake"]),
        note: Schema.String,
        mentions: Schema.Array(SpaceId),
        /** An outcome an app reported that shows in its space's chat as a line. */
        line: Schema.optionalKey(Schema.Boolean),
        /** A line's condition: the same app's event about the same thing (`conditionKey`). */
        key: Schema.optionalKey(Schema.String),
        /** The line it revises, the same condition continuing, rather than a line of its own. */
        same: Schema.optionalKey(Schema.Number),
      }),
    ),
    ms: Schema.Number,
    cost: Schema.Number,
  }),
)

/** The fast path woke the event's space; its batch notes it, and doesn't wake it again. */
export const TriageWoke = defineEvent(
  "triage.woke",
  1,
  Schema.Struct({
    seq: Schema.Number,
    time: Schema.Number,
    space: SpaceId,
    note: Schema.String,
    probability: Schema.Number,
    ms: Schema.Number,
    cost: Schema.Number,
  }),
)

/** A wake rule began gathering a burst at this record: a restart gathers again from it. */
export const TriageGathering = defineEvent(
  "triage.gathering",
  1,
  Schema.Struct({ rule: Schema.String, seq: Schema.Number, tag: Schema.Number }),
)

/**
 * A batch its model couldn't read (a usage limit, the gateway down): it's read again until it is,
 * across restarts, and nothing in it is lost. Read once its `sorted` is in.
 */
export const TriageDeferred = defineEvent(
  "triage.deferred",
  1,
  Schema.Struct({
    through: Schema.Number,
    tags: Schema.Array(Schema.Number),
    /**
     * Read long after it came: it wakes only the spaces whose work hasn't had a turn since, as one
     * that has has already had its chance at it.
     */
    late: Schema.optionalKey(Schema.Boolean),
    /** A Gateway model it's read on, rather than the profile's triage model. */
    model: Schema.optionalKey(
      Schema.Struct({ provider: Schema.Literal("gateway"), id: Schema.String }),
    ),
  }),
)

export const triage: Projection = {
  name: "triage",
  version: 2,
  tables: ["triage_notes", "triage_state", "triage_woke"],
  create: `
    CREATE TABLE triage_notes (seq INTEGER NOT NULL, space TEXT NOT NULL, home INTEGER NOT NULL,
      verdict TEXT NOT NULL, note TEXT NOT NULL, time INTEGER NOT NULL, PRIMARY KEY (space, seq));
    CREATE TABLE triage_state (id INTEGER PRIMARY KEY CHECK (id = 1), through INTEGER NOT NULL,
      cost REAL NOT NULL);
    INSERT INTO triage_state (id, through, cost) VALUES (1, 0, 0);
    CREATE TABLE triage_woke (seq INTEGER PRIMARY KEY, space TEXT NOT NULL);`,
  on: [
    on(TriageWoke, (db, p) => {
      db.query("INSERT OR IGNORE INTO triage_woke (seq, space) VALUES (?, ?)").run(p.seq, p.space)
      db.query(
        "INSERT OR IGNORE INTO triage_notes (seq, space, home, verdict, note, time) VALUES (?, ?, 1, 'wake', ?, ?)",
      ).run(p.seq, p.space, p.note, p.time)
      db.query("UPDATE triage_state SET cost = cost + ? WHERE id = 1").run(p.cost)
    }),
    on(TriageSorted, (db, p) => {
      const insert = db.query(
        "INSERT OR REPLACE INTO triage_notes (seq, space, home, verdict, note, time) VALUES (?, ?, ?, ?, ?, ?)",
      )
      for (const i of p.items) {
        insert.run(i.seq, i.space, 1, i.verdict, i.note, i.time)
        for (const m of i.mentions) {
          insert.run(i.seq, m, 0, i.verdict, i.note, i.time)
        }
      }
      db.query(
        "UPDATE triage_state SET through = max(through, ?), cost = cost + ? WHERE id = 1",
      ).run(p.through, p.cost)
    }),
    // A wake rule's decisions are triage's spend too.
    on(TriageDecided, (db, p) => {
      db.query("UPDATE triage_state SET cost = cost + ? WHERE id = 1").run(p.cost)
    }),
    // An event moved to another space (a retag) takes its note along.
    on(SpaceTagged, (db, p, e) => {
      if (e.source === "retag") {
        db.query("UPDATE OR REPLACE triage_notes SET space = ? WHERE seq = ? AND home = 1").run(
          p.home,
          p.seq,
        )
      }
    }),
    // One that's no space's after all takes its notes with it.
    on(SpaceUntagged, (db, p) => {
      db.query("DELETE FROM triage_notes WHERE seq = ?").run(p.seq)
    }),
  ],
  snapshot: (db) => db.query("SELECT through, cost FROM triage_state").get(),
}

/**
 * What a woken turn reads after what woke it, as Switchboard's woken record ended
 * (core/context.rs:1926-1960): each is a record it can open, and the work comes before the ask.
 * Its "nothing you say here reaches them" stays behind: a turn the agent starts itself may say.
 */
const wokenWith = (lines: readonly string[]) =>
  `${lines.join("\n")}\n\nEach is a record brain query opens by its seq. When something needs the user, do the work first: what you can without sending, spending or deciding for them (the reply drafted on the item, the files made, the answer found), so the item you put in their queue leaves them only the decision or the committal click. When that's more than this turn should take on, start a task for it (delegate_task, at the effort it deserves) that does it and puts up the item itself. Or do what their rules let you do without asking. When nothing needs them, end the turn on nothing: that's the usual outcome, and it's fine.`

/** A condition's line in a space's chat: the latest line of its key. */
export interface OpenLine {
  readonly seq: number
  readonly note: string
  /** When it was last revised. */
  readonly updated: number
  /** What its latest event said. */
  readonly said: string
}

/**
 * Tags of a known import of old history passed without a model read (`importOf`): which, so the
 * record says what was sorted and what wasn't. Written with its batch's `sorted`.
 */
export const TriageSkipped = defineEvent(
  "triage.skipped",
  1,
  Schema.Struct({
    through: Schema.Number,
    /** The import they came in. */
    cohort: Schema.String,
    /** The records, by seq; their tags are the batch's. */
    seqs: Schema.Array(Schema.Number),
  }),
)

/** Lines of one app's events about one thing are one condition's. */
export const conditionKey = (event: StoredEvent, line: Line) =>
  `${event.type} from ${event.source}${line.entity === undefined ? "" : ` on ${line.entity}`}`

/** A condition's line unrevised this long is over: its next event starts a line of its own. */
export const LINE_FRESH = 6 * 3600 * 1000

export const triageConfig = {
  events: [TriageSorted, TriageWoke, TriageDecided, TriageGathering, TriageDeferred, TriageSkipped],
  projections: [triage],
  commands: [],
}

interface Note {
  readonly seq: number
  readonly home: number
  readonly verdict: string
  readonly note: string
  readonly time: number
}

/** A space's notes after `since`, oldest first. */
export const notesSince = (db: Database, space: SpaceId, since: number): Note[] =>
  db
    .query<EventRow & Note & { received: number }, [string, number, number]>(
      `SELECT e.*, n.home, n.verdict, n.note, coalesce(g.time, e.time) AS received
         FROM triage_notes n CROSS JOIN events e ON e.seq = n.seq
         LEFT JOIN events g ON g.id = 'tag:' || e.id
         WHERE n.space = ?1 AND n.seq > ?2 AND n.time >= coalesce(g.time, e.time) - ?3 AND NOT ${removedFrom("n.seq", "?1")} ORDER BY n.seq`,
    )
    .all(space, since, LATE_MS)
    .flatMap((row) => {
      const { time, historical } = activityOf(stored(row), row.received)
      return historical
        ? []
        : [{ seq: row.seq, home: row.home, verdict: row.verdict, note: row.note, time }]
    })

const SYSTEM = `You triage events for Switch, the user's personal agent. Switch keeps a tree of spaces (projects and sub-projects), each with one master thread and an agent working in it. Every event below already lives in one space (given). For each event decide:

- "v": "wake" when the space's agent should take care of it now: a person's message to the user or their business (a text, an email, a DM) with something in it to act on ("acts" below), so the agent drafts the reply or does the work; and the user waiting on it, something broken or about to break, a deadline near, a job the agent started failing or finishing (the work that started it hears it). "note" only for what asks nothing of anyone, which the agent reads next time it looks: automated notices, status changes, receipts, updates on something already handled. Anything that needs a reply or action is "wake", never "note". A person's message goes by "acts" below. "ignore" when no one working on its space needs it (noise, spam, marketing, routine state nothing hinges on).
- "person": true when the event is a message a person wrote to the user or their business, not an automated sender (a notification, alert, newsletter, receipt or no-reply address).
- "acts": for a person's message: true when it holds something Switch should act on: business, logistics (a booking, a delivery, a payment, something to schedule or look up), a request or a question waiting on the user's answer, or an ask of Switch. False when it's personal with nothing to act on (chatter, news, jokes, feelings, a photo or file shared, a reaction), from family, friends or anyone, which the user reads themselves: it's a note. In a conversation the user handles themselves (marked so), personal plans or questions between the two of them are false too, however pressing they sound: the user is answering already. False for every other event.
- "note": for note or wake, one line under 120 characters saying what changed, with the names and numbers that matter, about this event's own subject only: never restate other lines or other events. Empty for ignore.
- "line": true only for an app's event the user would want to see in its space's chat as it happens: an outcome such as an order paid, a delivery arrived, a print the user asked for done. Never for routine state, progress, messages or chatter, nor for the agent's own jobs (a build, a simulation, a script, a render it started), whose work hears how they end, nor for trouble in Switch itself (an extension or source down or crash-looping, an error): that is the agent's to fix, a "wake", not the user's to watch. Most events are false.
- "same": for a line, the line it continues when its subject has one: an id from "Lines in its space's chat now" ("L123"), or an earlier event in this batch that makes a line ("e2"). One subject is one line, revised in place to its latest state however it moves or is worded: an order placed, shipped and delivered is one line; "delayed", "still delayed", "delayed again, now Friday" are one delay. Its note then says the latest, with since when. "" only for a subject no line has yet (another order, another printer, a new job).
- "mentions": other spaces whose threads should show it too, as "mentioned in": only when someone working on that other space would need to see this event, because it reports on, changes, blocks or is caused by that space's own work. Sharing a topic, a person, a printer or a word is not enough, and the spaces above its own already see it. For a chat message, the other space must be referenced in the actual message's words or link; never infer it from the agent's app, provider, tools, system context or the project running the agent. A reference alone still needs the work relationship above. Most events mention nothing.
- "meets": ids of open expectations, or of action items that close themselves (each listed with its space), that this event shows have happened or now hold.

An event's time is when it happened. One from long before now came late (a source that was down caught up): wake only for what still needs acting on now, and note what's past.

The user's rules and preferences, when given below, say what they want woken for and what can wait.`

const FORMAT = `Answer with JSON only: {"e0": {"v": "ignore", "person": false, "acts": false, "note": "", "line": false, "same": "", "mentions": [], "meets": []}, ...}, one key per event.`

// Measured on the membership corpus (.experiments/autonomy): ten per call.
const BATCH = 10
// Amortize the fixed prompt and session launch over a backlog. Still one model call
// at a time, in tag order, and only advance past an answered or deferred batch.
const CATCH_UP = BATCH * 4
// Only history cleared the late check in wakes above BATCH. Leave ordinary,
// urgent and deferred traffic at the configured effort.
const catchUpEffort = (size: number, deferred: boolean): "low" | undefined =>
  !deferred && size > BATCH ? "low" : undefined
// Short forms cover the common history replies without dropping any answer fields.
const COMPACT = `Answer with JSON only, one key per event. Use these exact short forms when all other fields are false or empty:
"i" for ignore; "p:one line" for note with person true and acts false; "n:one line" for note with person false and acts false. Replace one line with the actual note.
For every wake, mention, meet, line, same, acts true or other combination use the full object with v and all nonempty or true fields.
Example: {"e0":"i","e1":"p:Jo shared photos","e2":"n:Order shipped","e3":{"v":"wake","person":true,"acts":true,"note":"Sam needs a quote"}}`
const instructionsFor = (size: number) => `${SYSTEM}\n\n${size > BATCH ? COMPACT : FORMAT}`

const historyAnswer = (value: unknown): unknown => {
  if (value === "i") {
    return { v: "ignore" }
  }
  if (typeof value === "string" && /^[pn]:\s*\S/u.test(value)) {
    return { v: "note", person: value.startsWith("p:"), note: value.slice(2).trim() }
  }
  return value
}

/** What a reply was, when it answered none of a batch: said in the error, never its words. */
const shapeOf = (words: string, raw: unknown) => {
  if (words.trim() === "") {
    return "an empty reply"
  }
  return isRecord(raw) && Object.keys(raw).length > 0
    ? `a reply keyed ${Object.keys(raw).slice(0, 5).join(", ")}`
    : `a reply that wasn't a JSON object (${String(words.length)} characters)`
}

/** A reply's verdicts by event, and the events it left without one (a cut-off reply, wrong ids, prose). */
export const replyOf = (words: string, size: number) => {
  const raw = jsonOf(words)
  const reply: Record<string, unknown> = {}
  const missing: number[] = []
  for (let i = 0; i < size; i += 1) {
    const key = `e${String(i)}`
    const value = field(raw, key)
    reply[key] = size > BATCH ? historyAnswer(value) : value
    if (!VERDICTS.some((v) => v === field(reply[key], "v"))) {
      missing.push(i)
    }
  }
  return { reply, missing, shape: shapeOf(words, raw) }
}

// An incomplete answer isn't permission to ignore missing records. Check before
// any effects so a smaller retry cannot duplicate a wake or close.
export const checkedReply = (
  words: string,
  size: number,
): Effect.Effect<Record<string, unknown>, Error> => {
  const { reply, missing, shape } = replyOf(words, size)
  return missing.length === 0
    ? Effect.succeed(reply)
    : Effect.fail(
        new Error(
          `Missing triage verdict for ${missing.map((i) => `e${String(i)}`).join(", ")} of ${String(size)}, in ${shape}`,
        ),
      )
}

/**
 * A reply that left some events unanswered, with those asked once more on their own (`again`, its
 * ids e0.. in `missing`'s order): every verdict by its own event, and an earlier event `same` names
 * by its own id. Still missing after that: the batch fails as a whole, before any effect.
 */
export const mergedReply = (
  first: Record<string, unknown>,
  missing: readonly number[],
  again: Record<string, unknown>,
) => {
  const out: Record<string, unknown> = { ...first }
  for (const [j, i] of missing.entries()) {
    const answer = again[`e${String(j)}`]
    const same = field(answer, "same")
    const local = typeof same === "string" && /^e\d+$/u.test(same)
    const named = local ? missing[Number(same.slice(1))] : undefined
    out[`e${String(i)}`] =
      isRecord(answer) && local
        ? { ...answer, same: named === undefined ? "" : `e${String(named)}` }
        : answer
  }
  return out
}

/** Said last, after the events, so a reply answers the batch rather than an event's words. */
const askedOf = (item: string, size: number) =>
  `${item}\n\nAnswer with the JSON object only, one key per event, e0 to e${String(size - 1)}: no other words.`

/** Core's errors.ts COUNTED: a handled miss, reported by the batch's own failure if it repeats. */
const COUNTED = "(counted, not an error)"

interface Asked {
  readonly text: string
  readonly ms: number
  readonly cost: number
}

/**
 * A batch's verdicts: asked once (`ask()`), then the events its reply left without one asked once
 * more on their own (`ask(missing)`), logged. A second miss fails the batch before any effect, to
 * be deferred and read again later; never a loop.
 */
export const answerAll = <E, R>(
  size: number,
  ask: (events?: readonly number[]) => Effect.Effect<Asked, E, R>,
): Effect.Effect<{ done: Asked; reply: Record<string, unknown> }, E | Error, R> =>
  Effect.gen(function* answering() {
    const first = yield* ask()
    const answered = replyOf(first.text, size)
    if (answered.missing.length === 0) {
      return { done: first, reply: answered.reply }
    }
    yield* Effect.logWarning(
      `Triage asked ${String(answered.missing.length)} of ${String(size)} events again: its reply left them without a verdict, in ${answered.shape} ${COUNTED}`,
    )
    const second = yield* ask(answered.missing)
    const again = yield* checkedReply(second.text, answered.missing.length).pipe(
      Effect.mapError((e) => new Error(`${e.message}, asked again`)),
    )
    return {
      done: { ...second, ms: first.ms + second.ms, cost: first.cost + second.cost },
      reply: mergedReply(answered.reply, answered.missing, again),
    }
  })

/** Hand labels a batch reads: the user's latest removals of a mention. */
const LABELS = 12
const parseSeqs: (json: string) => readonly number[] = JSON.parse
const parseModel: (json: string) => { readonly provider: "gateway"; readonly id: string } =
  JSON.parse
const MINUTE_MS = 60_000
const AGAIN_AT_ONCE = 3
const LATEST = 2
const EARLIER = 2
const EARLIER_WITHIN = 2 * 3600 * 1000
/** An event that happened this long before it's read came late: no fast wake, and its batch says now. */
const LATE_MS = 10 * 60_000
const readChange = (e: StoredEvent) => e.id.endsWith(":read")

/** The receipt clock belongs to the observation, not to the words it carries.
 * Compare with the original membership tag, never the clock at replay or delayed sorting.
 * A first observation can already be read, so unread=false alone is not a receipt. */
export const activityOf = (e: StoredEvent, received: number) => {
  const message = messageOf(e.type, e.payload, e.time)
  const time = message?.at ?? e.time
  const receipt = message !== null && readChange(e)
  return { time, historical: receipt || time < received - LATE_MS }
}

const original = (t: Tagged) => activityOf(t.event, t.tag.time)
const cameLate = (t: Tagged, now: number) => original(t).time < now - LATE_MS

/**
 * Messages' iCloud download of years of old texts onto the Mini, Dec 13 2026: what the texts
 * source emitted from its first imported row (Mini ROWID 1007, record 3630428) until history
 * was held (record 4037077), sent before that chat.db was made (Dec 7 13:34:58). The user asked
 * that they be skipped (4055991): they stay in the record, unsorted. A live message is sent after
 * then, and one sent since the database began is sorted as ever.
 */
export const IMPORTS = [
  {
    cohort: "texts-icloud-2026-12-13",
    from: 3_630_428,
    through: 4_037_077,
    before: 1_796_679_298_000,
  },
] as const

/** The known import an event came in, if any. */
export const importOf = (event: StoredEvent) => {
  const sent = messageOf(event.type, event.payload, event.time)?.at ?? event.time
  return event.source === "texts" && event.type === "texts.message"
    ? IMPORTS.find(
        (c) =>
          event.seq >= c.from && event.seq <= c.through && sent < c.before && event.time < c.before,
      )?.cohort
    : undefined
}

/** A batch's tags less a known import's, and the record of those it passed, by import. */
const passImports = (read: readonly Tagged[], through: number) => {
  const passed = read.flatMap((t) => {
    const cohort = importOf(t.event)
    return cohort === undefined ? [] : [{ cohort, seq: t.event.seq }]
  })
  const skipped = [...new Set(passed.map((p) => p.cohort))].map((cohort): Incoming => ({
    id: EventId.make(`skipped:${String(through)}:${cohort}`),
    type: TriageSkipped.type,
    source: "triage",
    payload: { through, cohort, seqs: passed.filter((p) => p.cohort === cohort).map((p) => p.seq) },
  }))
  return {
    batch: passed.length === 0 ? read : read.filter((t) => importOf(t.event) === undefined),
    skipped,
  }
}

const FAST =
  "You triage events for Switch, the user's personal agent. Switch keeps a tree of spaces (projects and " +
  "sub-projects), each with an agent working in it. An event has just arrived in a space. Decide whether that space's " +
  "agent should act on it now, or whether it can wait until the agent next looks. The user's rules " +
  "and preferences, when given, say what they want woken for."

const WAKE: Question = {
  instructions:
    "Does this event need the agent to act within minutes, so that waiting until its next look would cost something?",
  choices: [
    {
      value: "wake",
      description:
        "Yes: someone other than the user just asked or answered something that needs a reply, something broke or failed, or a deadline is within hours.",
    },
    {
      value: "wait",
      description:
        "No: the user's own outgoing messages, status and progress reports, routine updates, listings, receipts, reminders far off, chatter, noise.",
    },
  ],
}
/** A glob over a record's stream, as Switchboard's filters wrote them: `*` one part, `**` any. */
export const globbed = (pattern: string, stream: string) =>
  new RegExp(
    `^${pattern
      .split("**")
      .map((part) =>
        part
          .split("*")
          .map((x) => x.replaceAll(/[.+?^${}()|[\]\\]/gu, "\\$&"))
          .join("[^/]*"),
      )
      .join(".*")}$`,
    "u",
  ).test(stream)

/** A dotted path into a record (`body.facts.inbox`): its envelope, `body` its body. */
const pathOf = (payload: unknown, path: string) => {
  const [head = "", ...rest] = path.split(".")
  let v = head === "body" ? bodyOf(payload) : field(payload, head)
  for (const k of rest) {
    v = field(v, k)
  }
  return v
}

const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/**
 * Whether a record is one a rule's filter lets in (protocol/src/kernels.rs:150-161 `Wakes::matches`):
 * its stream and kind, no source it leaves out, its fields; and none a trigger's `unless` rules out
 * (core/triggers.rs:89-99).
 */
export const lets = (w: WakeFilter, e: StoredEvent) => {
  const stream = text(field(e.payload, "stream"))
  const kind = text(field(e.payload, "kind"))
  const source = e.source.replace(/^sb:/u, "")
  return (
    w.streams.some((p) => globbed(p, stream)) &&
    (w.kinds.length === 0 || w.kinds.includes(kind)) &&
    !w.notFrom.some((p) => globbed(p, source)) &&
    Object.entries(w.match).every(([k, v]) => equal(pathOf(e.payload, k), v)) &&
    !Object.entries(w.unless).some(([k, v]) => equal(pathOf(e.payload, k), v))
  )
}

// Fast wakes at or above the user's `wake.at` dial (settings.ts); the batch still catches the
// rest. Against 147 corpus events Opus labeled with hindsight (.experiments/polish), its default
// 0.5 had precision .49, recall .82; the batch had .54 and .32.

export const clip = (s: string, n: number) => {
  if (s.length <= n) {
    return s
  }
  // Include the low half too if the boundary lands inside a code point.
  const end = (s.codePointAt(n - 1) ?? 0) > 0xff_ff ? n + 1 : n
  return end === s.length ? s : `${s.slice(0, end)}…`
}

const when = (time: number) =>
  new Date(time).toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })

const parseJson: (json: string) => unknown = JSON.parse

interface EventRow {
  readonly seq: number
  readonly id: EventId
  readonly time: number
  readonly type: string
  readonly v: number
  readonly source: string
  readonly payload: string
}

const stored = (r: EventRow): StoredEvent => ({ ...r, payload: parseJson(r.payload) })

/** The indexed original tag fixes arrival in time even if triage or a replay runs much later. */
export const activityAt = (db: Database, seq: number, fallback?: number) => {
  const row = db
    .query<EventRow & { received: number | null }, [number]>(
      `SELECT e.*, g.time AS received FROM events e
     LEFT JOIN events g ON g.id = 'tag:' || e.id WHERE e.seq = ?`,
    )
    .get(seq)
  if (!row) {
    return null
  }
  const e = stored(row)
  const { time, historical } = activityOf(e, row.received ?? fallback ?? e.time)
  return historical ? null : { ...e, time }
}

interface Tagged {
  readonly tag: StoredEvent
  readonly event: StoredEvent
  readonly line: Line
  readonly home: SpaceId
  /** Its tag's payload, which a retag carries over. */
  readonly tagged: typeof SpaceTagged.payload.Type
}

/** Spaces a mention can name: open ones, and not the home or above it. */
const lineage = (byId: ReadonlyMap<string, Space>, id: SpaceId) => {
  const out: SpaceId[] = []
  for (let s = byId.get(id); s !== undefined && !out.includes(s.id); s = byId.get(s.parent ?? "")) {
    out.push(s.id)
  }
  return out
}

export interface TriageConfig {
  readonly line: (event: StoredEvent) => Line | null
  /** A space's master thread, which its wakes go to. */
  readonly threadOf: (space: SpaceId) => ThreadId
  /** The user's rules and preferences for these spaces that bear on `about` (rules.ts). */
  readonly rules?: (spaces: readonly SpaceId[], about: string) => Effect.Effect<string>
  /** The user's wake rules for these spaces, each with what it reads (rules.ts `wakeRulesOf`). */
  readonly wakeRules?: (spaces: readonly SpaceId[]) => Effect.Effect<readonly WakeRule[]>
  /** How sure the fast path must be to wake: the user's `wake.at` dial. */
  readonly wakeAt?: Effect.Effect<number>
  /** A condition's line in a space's chat, when it has one. */
  readonly openLine: (db: Database, space: SpaceId, key: string) => OpenLine | null
  /** A space's chat lines revised lately, newest first: what a line can continue. */
  readonly openLines: (db: Database, space: SpaceId) => readonly OpenLine[]
  /**
   * The name its functions are registered under in every thread (`registerTriage`), `TRIAGE` when
   * unset: triage's reads run in the brain's reader threads, where a function can't be handed over.
   */
  readonly lines?: string
}

/** What triage's reads call of its config. */
export type TriageLines = Pick<TriageConfig, "line" | "threadOf" | "openLine" | "openLines">

/** The name the core registers its triage functions under. */
export const TRIAGE = "core"

const registered = new Map<string, TriageLines>()

/**
 * Triage's functions by name, for its reads to call wherever they run: the core registers its own
 * at a module's top level, so each reader thread, loading the same modules, has them too.
 */
export const registerTriage = (name: string, lines: TriageLines) => {
  registered.set(name, {
    line: lines.line,
    threadOf: lines.threadOf,
    openLine: lines.openLine,
    openLines: lines.openLines,
  })
}

const linesOf = (name: string) => {
  const lines = registered.get(name)
  if (lines === undefined) {
    throw new Error(`No triage functions registered as ${name} in this thread (registerTriage)`)
  }
  return lines
}

/** The records each rule decided on lately, as `rule\nseq`: one scan, not one per record. */
const decidedLately = (db: Database) =>
  new Set(
    db
      .query<{ key: string }, [number]>(
        `SELECT json_extract(d.payload, '$.rule') || char(10) || json_extract(r.value, '$.seq') AS key
         FROM events d, json_each(json_extract(d.payload, '$.records')) r
         WHERE d.type = 'triage.decided' AND d.time > ?`,
      )
      .all(Date.now() - GIVE_UP_MS)
      .map((r) => r.key),
  )

/** Whether the thread had a turn after `seq`. */
const turnSince = (db: Database, thread: ThreadId, seq: number) =>
  db
    .query(
      "SELECT 1 FROM events WHERE type = 'turn.started' AND json_extract(payload, '$.thread') = ? AND seq > ? LIMIT 1",
    )
    .get(thread, seq) !== null

/**
 * Where triage reads on from after a restart: the last tag a batch read, sorted or deferred (a
 * deferred one is read again by `due`). Null before it ever read one.
 */
const readThrough = (db: Database) =>
  db
    .query<{ through: number | null }, []>(
      `SELECT max(through) AS through FROM (
         SELECT through FROM triage_state WHERE through > 0
         UNION ALL SELECT max(json_extract(payload, '$.through')) FROM events WHERE type = 'triage.deferred')`,
    )
    .get()?.through ?? null

const card = (s: Space, byId: ReadonlyMap<string, Space>) => {
  if (s.id === HOME) {
    return `- ${HOME}: Home, the root; whatever fits no other space.`
  }
  const where =
    s.parent === HOME || s.parent === null
      ? "top level"
      : `inside ${byId.get(s.parent)?.name ?? s.parent}`
  return `- ${s.id}: ${s.name} (${where}). ${s.about}`.trim()
}

/** Another space's known identifiers in the text: a hint, never an answer. */
const named = (spaces: readonly Space[], above: readonly string[], said: string) => {
  const lower = said.toLowerCase()
  return spaces.filter(
    (s) =>
      !above.includes(s.id) &&
      s.id !== HOME &&
      s.about
        .split(/[,;.]\s*|\s+/u)
        .some((w) => w.length > 4 && /[A-Z0-9@-]/u.test(w) && lower.includes(w.toLowerCase())),
  )
}

// Everything the model reads besides the instructions, read when the batch is sorted.
const context = (
  db: Database,
  batch: readonly Tagged[],
  lineOf: (event: StoredEvent) => string,
  openLines: TriageConfig["openLines"],
  handled: ReadonlyMap<number, number>,
) => {
  const spaces = allSpaces(db).filter((s) => !s.archived)
  const lines = new Map(
    [...new Set(batch.map((t) => t.home))].map((space) => [space, openLines(db, space)] as const),
  )
  const byId = new Map<string, Space>(spaces.map((s) => [s.id, s]))
  const latest = db.query<EventRow, [string, number]>(
    "SELECT e.* FROM tags t JOIN events e ON e.seq = t.seq WHERE t.home = ? ORDER BY t.seq DESC LIMIT ?",
  )
  const recent = spaces.flatMap((s) => {
    const rows = latest.all(s.id, LATEST).toReversed()
    return rows.length > 0
      ? [`- ${s.id}: ${rows.map((r) => clip(lineOf(stored(r)), 140)).join(" | ")}`]
      : []
  })
  const earlier = db.query<EventRow, [string, number, number, number]>(
    "SELECT e.* FROM tags t JOIN events e ON e.seq = t.seq WHERE t.conversation = ? AND e.time > ? AND t.seq < ? ORDER BY t.seq DESC LIMIT ?",
  )
  const expected = openExpectations(db).filter(plain)
  // One whose `resolveWhen` is a query closes when it finds something (resolve.ts); the rest are words.
  const resolving = allItems(db, { status: "open" }).filter(
    (i) => i.completion !== "owner" && i.resolveWhen !== undefined && !isQuery(i.resolveWhen),
  )
  // The mentions the user took back: what not to mention again.
  const labels = removalsOf(db, LABELS).filter((r) => !r.own)
  const listed = batch.map((t, i) => {
    const c = t.line.conversation
    const before =
      c === undefined || t.line.fast === true
        ? []
        : earlier.all(c, original(t).time - EARLIER_WITHIN, t.event.seq, EARLIER).toReversed()
    const hints = named(spaces, lineage(byId, t.home), t.line.text)
    const last = handled.get(t.event.seq)
    return [
      `e${i} (${when(original(t).time)}), lives in ${t.home}: ${t.line.text}`,
      ...(last === undefined
        ? []
        : [`  the user handles this conversation themselves (last wrote ${when(last)})`]),
      ...(before.length > 0
        ? [
            `  earlier in its conversation: ${before.map((r) => clip(lineOf(stored(r)), 160)).join(" | ")}`,
          ]
        : []),
      ...(hints.length > 0 ? [`  hints: names ${hints.map((s) => s.id).join(", ")}`] : []),
    ].join("\n")
  })
  const now = Date.now()
  const item = [
    batch.some((t) => cameLate(t, now)) ? `Now: ${when(now)}` : "",
    `Spaces:\n${spaces.map((s) => card(s, byId)).join("\n")}`,
    recent.length > 0 ? `Latest lines in each space's thread:\n${recent.join("\n")}` : "",
    [...lines].some(([, l]) => l.length > 0)
      ? `Lines in its space's chat now:\n${[...lines].flatMap(([space, l]) => l.map((o) => `- L${String(o.seq)} (${space}, ${when(o.updated)}): ${o.note}`)).join("\n")}`
      : "",
    expected.length > 0
      ? `Open expectations:\n${expected.map((x: Expectation) => `- ${x.id} (${x.space}): ${x.what}${x.by === null ? "" : `, by ${when(x.by)}`}`).join("\n")}`
      : "",
    resolving.length > 0
      ? `Action items that close themselves:\n${resolving.map((i) => `- ${i.id} (${i.space}): ${i.resolveWhen ?? ""}`).join("\n")}`
      : "",
    labels.length > 0
      ? `Mentions the user took out of a space, as not for it (hand labels):\n${labelsOf(labels, 160).join("\n")}`
      : "",
    `Events:\n${listed.join("\n")}`,
  ]
    .filter((s) => s !== "")
    .join("\n\n")
  return {
    item,
    byId,
    meetable: new Set([...expected.map((x) => x.id), ...resolving.map((i) => i.id)]),
    resolving: new Set<string>(resolving.map((i) => i.id)),
    /** Each space's chat lines now, by seq. */
    shown: new Map([...lines].map(([space, l]) => [space, new Set(l.map((o) => o.seq))] as const)),
  }
}

/** What the fast path reads about one event: its space, that space's latest, the event. */
const quick = (db: Database, t: Tagged, lineOf: (event: StoredEvent) => string) => {
  const spaces = allSpaces(db).filter((s) => !s.archived)
  const byId = new Map<string, Space>(spaces.map((s) => [s.id, s]))
  const space = byId.get(t.home)
  const latest = db
    .query<EventRow, [string, number, number]>(
      "SELECT e.* FROM tags t JOIN events e ON e.seq = t.seq WHERE t.home = ? AND t.seq < ? ORDER BY t.seq DESC LIMIT ?",
    )
    .all(t.home, t.event.seq, LATEST)
    .toReversed()
  const c = t.line.conversation
  const before =
    c === undefined
      ? []
      : db
          .query<EventRow, [string, number, number, number]>(
            "SELECT e.* FROM tags t JOIN events e ON e.seq = t.seq WHERE t.conversation = ? AND e.time > ? AND t.seq < ? ORDER BY t.seq DESC LIMIT ?",
          )
          .all(c, original(t).time - EARLIER_WITHIN, t.event.seq, EARLIER)
          .toReversed()
  const expected = openExpectations(db, [t.home]).filter(plain)
  return [
    `Its space:\n${space ? card(space, byId) : `- ${t.home}`}`,
    latest.length > 0
      ? `Latest lines there: ${latest.map((r) => clip(lineOf(stored(r)), 140)).join(" | ")}`
      : "",
    expected.length > 0
      ? `Open expectations there: ${expected.map((x) => `${x.what}${x.by === null ? "" : `, by ${when(x.by)}`}`).join("; ")}`
      : "",
    before.length > 0
      ? `Earlier in its conversation: ${before.map((r) => clip(lineOf(stored(r)), 160)).join(" | ")}`
      : "",
    `Event (${when(original(t).time)}): ${t.line.text}`,
  ]
    .filter((x) => x !== "")
    .join("\n\n")
}

/** A finished task wakes the thread that started it, unless it was cancelled: that one knows. */
const readTags = (
  db: Database,
  tags: readonly StoredEvent[],
  line: (event: StoredEvent) => Line | null,
) => {
  const get = db.query<EventRow, [number]>("SELECT * FROM events WHERE seq = ?")
  return tags.flatMap((tag): Tagged[] => {
    const tagged = Option.getOrNull(decodeTagged(tag.payload))
    const row = tagged === null ? null : get.get(tagged.seq)
    if (!row || tagged === null) {
      return []
    }
    const event = stored(row)
    // Its own bookkeeping and the agent's are never news: reading them would wake itself.
    const l =
      OWN.some((p) => event.type.startsWith(p)) || STATE.some((x) => event.type.endsWith(x))
        ? null
        : line(event)
    return l ? [{ tag, event, line: l, home: tagged.home, tagged }] : []
  })
}

/** One event's answer, checked against what exists. */
const answerOf = (
  a: unknown,
  t: Tagged,
  byId: ReadonlyMap<string, Space>,
  meetable: ReadonlySet<string>,
  /** A job's record, which its work hears instead. */
  owned: boolean,
) => {
  const v = field(a, "v")
  const above = lineage(byId, t.home)
  return {
    verdict: VERDICTS.find((x) => x === v) ?? "ignore",
    note: text(field(a, "note")),
    // Only an app's own event: a message or the UI is never a line of its own.
    // and a client's own report (a crash, a hang) is a diagnostic, never a line, nor a job's.
    line:
      !owned &&
      !original(t).historical &&
      field(a, "line") === true &&
      t.line.home === undefined &&
      t.line.fast !== true &&
      !t.event.type.startsWith("client."),
    same: text(field(a, "same")),
    mentions: [
      ...new Set(
        strings(field(a, "mentions")).flatMap((s) => {
          const space = byId.get(s)
          if (!space || space.id === HOME || above.includes(space.id)) {
            return []
          }
          if (
            t.event.type === "message.posted" &&
            !messageReferences(text(field(t.event.payload, "text")), space)
          ) {
            return []
          }
          return [space.id]
        }),
      ),
    ],
    meets: strings(field(a, "meets")).filter((id) => meetable.has(id)),
    person: field(a, "person") === true,
    acts: field(a, "acts") === true,
  }
}

const decodeTagged = Schema.decodeUnknownOption(SpaceTagged.payload)

const OWN = [
  "triage.",
  "gate.",
  "memory.",
  "expectation.",
  "item.",
  "reflection.",
  "turn.",
  "thread.",
  // Switchboard's surprises were input to the next turn of the work they name, never a wake
  // (core docs.md, `surprise`); leads were the monologue's to act on, once each.
  "surprise.",
  "lead.",
  // The agent's own accounts and clients: their states and reports woke nothing there.
  "account.",
  "client.",
  "iphone.",
]

/**
 * State, not news. A Mac's attention and vitals: Switchboard read them for its Macs line and health,
 * and no kernel woke on them. A job's progress: its card shows that, never a line (Switchboard's
 * activities, core docs.md). A job's milestones: for the work that set a watch on them.
 */
const STATE = [".attention", ".vitals", "_progress", ".milestone"]

const sorted = (through: number, items: unknown[], ms: number, cost: number): Incoming => ({
  id: EventId.make(`sorted:${through}`),
  type: TriageSorted.type,
  source: "triage",
  payload: { through, items, ms, cost },
})

const rulesFor = (config: TriageConfig, spaces: readonly SpaceId[], about: string) =>
  config.rules ? config.rules(spaces, about) : Effect.succeed("")

// A message in its own chat is already a turn; mentioning it elsewhere is a note.
const settle = (verdict: Sorting, t: Tagged, mentioned: boolean): Sorting => {
  if (t.line.home !== undefined) {
    return mentioned ? "note" : "ignore"
  }
  return verdict
}

/** How long a rule's burst gathers: its own `batch_s`, else a trigger's or a kernel's default. */
const batchMs = (rule: WakeRule) => {
  const s = rule.wakes?.batchS ?? null
  if (s !== null) {
    return s * 1000
  }
  return rule.wakes?.at === null ? TRIGGER_BATCH_MS : BATCH_MS
}

/** A rule's decision on what it read, kept. */
const decided = (
  rule: WakeRule,
  at: number,
  read: readonly { readonly t: Tagged; readonly p: number }[],
  verdict: "wake" | "rest" | "lost",
  ms: number,
  cost: number,
): Incoming => ({
  id: EventId.make(`decided:${rule.name}:${String(read.at(-1)?.t.event.seq ?? 0)}`),
  type: TriageDecided.type,
  source: "triage",
  payload: {
    rule: rule.name,
    at,
    records: read.map((r) => ({ seq: r.t.event.seq, p: Math.round(r.p * 100) / 100 })),
    verdict,
    ms,
    cost,
  },
})

/** The user's own words never woke a kernel there (mail: sent false; DMs: new from them). */
const ownWords = (t: Tagged) =>
  messageOf(t.event.type, t.event.payload, t.event.time)?.sender.me === true

/**
 * Someone's message to the user (a text, an email, a DM): what triage is for. Its wake stands
 * whatever the wake rules say, and every message is news, though its thread is one entity.
 */
const fromSomeone = (t: Tagged) => {
  const m = messageOf(t.event.type, t.event.payload, t.event.time)
  return m !== null && m.sender.me !== true
}

/** The user wrote in its conversation after it: it's handled already. */
const answered = (db: Database, t: Tagged) => {
  const c = t.line.conversation
  return (
    c !== undefined &&
    db
      .query(
        `SELECT 1 FROM tags g JOIN events e ON e.seq = g.seq
         WHERE g.conversation = ? AND g.seq > ? AND e.time <= ?
           AND json_extract(e.payload, '$.sender.me') = 1 LIMIT 1`,
      )
      .get(c, t.event.seq, Date.now()) !== null
  )
}

/**
 * A message recorded before, said again (marked read, edited, delivered, a source's rescan): never
 * news. By the message's own id on the log, so it holds across restarts.
 */
const recordedBefore = (db: Database, t: Tagged) => {
  const m = messageOf(t.event.type, t.event.payload, t.event.time)
  return m !== null && firstSequence(db, t.event.type, "message", m.id, t.event.seq) < t.event.seq
}

/**
 * A catch-up can first record a message as read, with no earlier record to deduplicate.
 * Its sent time, not a later receipt's event time, decides whether it is a new arrival.
 * History and notes keep it; explicit expectations still read the original record.
 */
const historicalMessage = (t: Tagged, now: number) => {
  const m = messageOf(t.event.type, t.event.payload, t.event.time)
  return m !== null && (readChange(t.event) || (m.sender.me !== true && m.at < now - LATE_MS))
}

/** The user wrote in a conversation this recently: they're in it now. */
const ACTIVE_MS = 30 * MINUTE_MS
/** This many of the user's own messages in a conversation within HANDLED_WITHIN: it's theirs. */
const HANDLED_AT = 5
const HANDLED_WITHIN = 7 * 24 * 3600 * 1000

/**
 * When the user last wrote in its conversation, if they handle it themselves: they wrote there in
 * the last half hour, or often in the last week. Null otherwise.
 */
const handledBy = (db: Database, t: Tagged) => {
  const c = t.line.conversation
  if (c === undefined || !fromSomeone(t)) {
    return null
  }
  const own = db
    .query<{ last: number | null; n: number }, [string, number, number, number]>(
      `SELECT max(e.time) AS last, count(*) AS n FROM tags g JOIN events e ON e.seq = g.seq
       WHERE g.conversation = ? AND g.seq < ? AND e.time > ? AND e.time <= ?
         AND json_extract(e.payload, '$.sender.me') = 1`,
    )
    .get(c, t.event.seq, t.event.time - HANDLED_WITHIN, t.event.time)
  if (own === null || own.last === null) {
    return null
  }
  return own.last >= t.event.time - ACTIVE_MS || own.n >= HANDLED_AT ? own.last : null
}

/**
 * A person's message it doesn't ignore wakes its space only for what Switch should act on ("acts"),
 * and is a note otherwise, whatever the verdict: the model's "wake" for personal chatter has
 * contradicted its own note ("personal, no action needed"). One a source brought in long after it
 * was sent (a backfill of history) wakes only when the model says wake too.
 */
const verdictOf = (
  a: { readonly verdict: Sorting; readonly person: boolean; readonly acts: boolean },
  t: Tagged,
  handled: boolean,
) => {
  if (a.verdict === "ignore" || !fromSomeone(t) || !(a.person || handled)) {
    return a.verdict
  }
  const m = messageOf(t.event.type, t.event.payload, t.event.time)
  const late = m === null || m.at < t.event.time - LATE_MS
  return a.acts && (a.verdict === "wake" || !late) ? "wake" : "note"
}

/**
 * A wake the batch holds back as a note: what's said again or answered already, and once the user
 * has wake rules, what only a rule's own decision wakes, all but someone's message.
 */
const held = (
  t: Tagged,
  later: ReadonlySet<number>,
  rules: boolean,
  owners: ReadonlyMap<number, ThreadId>,
) => later.has(t.event.seq) || (rules && !fromSomeone(t) && !owners.has(t.event.seq))

/** A batch woke its space for it: no rule wakes it again. */
const batchWoke = (db: Database, seq: number) =>
  db
    .query(
      "SELECT 1 FROM triage_notes WHERE seq = ? AND home = 1 AND verdict = 'wake' AND seq NOT IN (SELECT seq FROM triage_woke)",
    )
    .get(seq) !== null

/**
 * Switch's own records as Switchboard's were, for the rules written against them: an item put up
 * as an ask in `asks` (its kind the ask's type, its words its text; one an app's ask raised is that
 * ask's record already), and a turn starting in a space's work (its master thread or a task) as
 * `work/<thread>`'s `turn`, running (claude/src/turn.rs:629-631, the turn record at its start).
 */
const switchboardRecord = (db: Database, e: StoredEvent): StoredEvent | null => {
  if (e.type === "item.opened") {
    const { kind, body, ...rest } = isRecord(e.payload) ? e.payload : {}
    if (rest.app !== undefined && rest.app === rest.decision) {
      return null
    }
    return {
      ...e,
      payload: { stream: "asks", kind: "ask", data: { ...rest, type: kind, text: body } },
    }
  }
  if (e.type === "turn.started") {
    const thread = text(field(e.payload, "thread"))
    const work = db
      .query<{ title: string }, [string]>(
        "SELECT title FROM threads WHERE thread = ? AND (thread LIKE 'space:%' OR parent IS NOT NULL)",
      )
      .get(thread)
    return work === null
      ? null
      : {
          ...e,
          payload: {
            stream: `work/${thread}`,
            kind: "turn",
            data: { summary: work.title, status: "running" },
          },
        }
  }
  return e
}

/**
 * A record a rule may read: any committed event that carries a stream, tagged or not, as
 * Switchboard's ponderer read the kernels' streams themselves (ponder.rs:226-229 `feed`), the user's
 * own words too (ponder.rs:78-81 leaves out only the kernel's own work), its own bookkeeping and
 * reactions to messages aside.
 * Its space is settled when its burst is read.
 */
const recordOf = (
  db: Database,
  event: StoredEvent,
  lineOf: (event: StoredEvent) => Line | null,
): Tagged | null => {
  const e = switchboardRecord(db, event)
  if (e === null) {
    return null
  }
  const stream = text(field(e.payload, "stream"))
  if (
    stream === "" ||
    reactionOf(e.payload) !== null ||
    (e === event && OWN.some((p) => e.type.startsWith(p)))
  ) {
    return null
  }
  const body = bodyOf(e.payload)
  const said = lineOf(e) ?? {
    text: `${e.type}: ${clip(text(field(body, "summary")) || text(field(body, "text")), 400)}`,
    ...(typeof field(body, "entity") === "string" && { entity: text(field(body, "entity")) }),
  }
  return {
    tag: e,
    event: e,
    line: said,
    home: HOME,
    tagged: { seq: e.seq, home: HOME, mentions: [], conversation: null, links: [] },
  }
}

/** Where a gathered record belongs by now: its tag's space, else Home. */
const placed = (db: Database, t: Tagged): Tagged => {
  const home =
    db.query<{ home: SpaceId }, [number]>("SELECT home FROM tags WHERE seq = ?").get(t.event.seq)
      ?.home ?? HOME
  return { ...t, home }
}

interface EntityPrefix {
  through: number
  readonly entity: Map<string, number>
  readonly message: Map<string, number>
}

// The log only grows. While looking for one entity's first record, keep the firsts we
// pass, per type and reader. Otherwise a burst of N different entities makes N walks
// from the beginning of the same type, tying up every shared reader for whole minutes.
const prefixes = new WeakMap<Database, Map<string, EntityPrefix>>()

const firstSequence = (
  db: Database,
  type: string,
  key: "message" | "entity",
  id: string,
  seq: number,
) => {
  const types = prefixes.get(db) ?? new Map<string, EntityPrefix>()
  prefixes.set(db, types)
  const seen: EntityPrefix = types.get(type) ?? {
    through: 0,
    entity: new Map(),
    message: new Map(),
  }
  types.set(type, seen)
  const known = seen[key].get(id)
  if (known !== undefined) {
    return known
  }
  // A message and the entity it updates can have different ids. Keep their first
  // sequences separately on the same walk, including when replay arrives out of order.
  const rows = db
    .query<{ seq: number; entity: unknown; message: unknown }, [string, number]>(
      `SELECT seq, json_extract(payload, '$.data.entity') AS entity,
              json_extract(payload, '$.message.id') AS message
       FROM events WHERE type = ? AND seq > ? ORDER BY seq`,
    )
    .iterate(type, seen.through)
  for (const row of rows) {
    seen.through = row.seq
    if (typeof row.entity === "string" && !seen.entity.has(row.entity)) {
      seen.entity.set(row.entity, row.seq)
    }
    if (typeof row.message === "string" && !seen.message.has(row.message)) {
      seen.message.set(row.message, row.seq)
    }
    if (row[key] === id) {
      return row.seq
    }
  }
  // A line can name an entity the record itself doesn't carry.
  seen[key].set(id, seq)
  return seq
}

// Switchboard's `wakes.first`: only the first record about an entity counts, never the ones that
// say it changed (a status said again, an ETA moved, another layer printed).
const firstAbout = (db: Database, t: Tagged, entity: string | undefined) =>
  entity === undefined ||
  entity === "" ||
  firstSequence(db, t.event.type, "entity", entity, t.event.seq) === t.event.seq

// What's said again or answered already: a job's record when it says what its last did.
const laterIn = (db: Database, batch: readonly Tagged[], owners: ReadonlyMap<number, ThreadId>) =>
  new Set(
    batch
      .filter((t) =>
        owners.has(t.event.seq)
          ? repeats(db, t.event)
          : ownWords(t) ||
            historicalMessage(t, Date.now()) ||
            recordedBefore(db, t) ||
            answered(db, t) ||
            (!fromSomeone(t) && !firstAbout(db, t, t.line.entity)),
      )
      .map((t) => t.event.seq),
  )

/** The rules whose filters let this record in, as Switchboard gathered records for each kernel. */
const hitsOf = (
  db: Database,
  threadOf: TriageConfig["threadOf"],
  wakeRules: readonly WakeRule[],
  t: Tagged,
) => {
  if (historicalMessage(t, Date.now())) {
    return []
  }
  // Never the work it wakes (ponder.rs:80): its own turns would wake it again.
  const stream = text(field(t.event.payload, "stream"))
  if (stream.startsWith("work/") && stream === `work/${threadOf(placed(db, t).home)}`) {
    return []
  }
  // A rule's `first` is by the record's own entity (ponder.rs:252-257), which a message's line
  // (mail marked read, seen again) doesn't carry.
  const entity = text(field(bodyOf(t.event.payload), "entity"))
  return wakeRules.flatMap((rule) =>
    rule.wakes !== null &&
    lets(rule.wakes, t.event) &&
    (!rule.wakes.first || firstAbout(db, t, entity))
      ? [rule]
      : [],
  )
}

/** Whether the bearing kernel reads this record (bearing.ts), first by its own entity too. */
const bears = (db: Database, t: Tagged) =>
  BEARING.wakes !== null &&
  lets(BEARING.wakes, t.event) &&
  !activityOf(t.event, Date.now()).historical &&
  firstAbout(db, t, text(field(bodyOf(t.event.payload), "entity")))

// Triage's reads, by name, so they run in the core's reader threads (brain's reads.ts). `lines`
// names the config's functions (registerTriage).

const openLineRead = defineRead(
  "autonomy/triage/open-line",
  (db, lines: string, space: SpaceId, key: string) => linesOf(lines).openLine(db, space, key),
)

/** When the user last wrote in each event's conversation, for those they handle themselves. */
const handledRead = defineRead(
  "autonomy/triage/handled",
  (db, batch: readonly Tagged[]) =>
    new Map(
      batch.flatMap((t) => {
        const last = handledBy(db, t)
        return last === null ? [] : [[t.event.seq, last] as const]
      }),
    ),
)

const contextRead = defineRead(
  "autonomy/triage/context",
  (db, lines: string, batch: readonly Tagged[], handled: ReadonlyMap<number, number>) => {
    const l = linesOf(lines)
    return context(db, batch, (e) => l.line(e)?.text ?? "", l.openLines, handled)
  },
)

/** The events of a batch the fast path woke already. */
const fastWokeRead = defineRead(
  "autonomy/triage/fast-woke",
  (db, batch: readonly Tagged[]) =>
    new Set(
      batch.flatMap((t) =>
        db.query("SELECT 1 FROM triage_woke WHERE seq = ?").get(t.event.seq) === null
          ? []
          : [t.event.seq],
      ),
    ),
)

/** The work that started each job a record of the batch reports on. */
const ownersRead = defineRead(
  "autonomy/triage/owners",
  (db, batch: readonly Tagged[]) =>
    new Map(
      batch.flatMap((t) => {
        const owner = ownerOf(db, t.event)
        return owner === null ? [] : [[t.event.seq, owner] as const]
      }),
    ),
)

const laterRead = defineRead(
  "autonomy/triage/later",
  (db, batch: readonly Tagged[], owners: ReadonlyMap<number, ThreadId>) =>
    laterIn(db, batch, owners),
)

/** The wakes a batch gives: read late, only those whose work hasn't had a turn since `through`. */
const wakingRead = defineRead(
  "autonomy/triage/waking",
  (
    db,
    wakes: readonly (readonly [ThreadId, string[]])[],
    late: boolean,
    owed: ReadonlySet<ThreadId>,
    through: number,
  ) => wakes.filter(([thread]) => !late || owed.has(thread) || !turnSince(db, thread, through)),
)

const readTagsRead = defineRead(
  "autonomy/triage/read-tags",
  (db, lines: string, tags: readonly StoredEvent[]) => readTags(db, tags, linesOf(lines).line),
)

/** The tags at these seqs, read as a batch. */
const tagsAtRead = defineRead(
  "autonomy/triage/tags-at",
  (db, lines: string, seqs: readonly number[]) => {
    const get = db.query<EventRow, [number]>("SELECT * FROM events WHERE seq = ?")
    const tags = seqs.flatMap((seq) => {
      const row = get.get(seq)
      return row ? [stored(row)] : []
    })
    return readTags(db, tags, linesOf(lines).line)
  },
)

const headRead = defineRead(
  "autonomy/triage/head",
  (db) =>
    db.query<{ seq: number | null }, []>("SELECT max(seq) AS seq FROM events").get()?.seq ?? 0,
)

const decidedRead = defineRead("autonomy/triage/decided", decidedLately)

// Refill and urgent replay overlap. Keep the first copy in arrival order, including
// when a retry rejoins later records. Scanning the burst on every arrival and again
// on flush used quadratic time on the core thread.
const addRecord = (records: Map<number, Tagged>, t: Tagged) => {
  if (!records.has(t.event.seq)) {
    records.set(t.event.seq, t)
  }
}

/** A burst's records that no batch woke its space for, where each belongs by now. */
const burstFreshRead = defineRead("autonomy/triage/burst-fresh", (db, records: readonly Tagged[]) =>
  records
    .filter((t) => !historicalMessage(t, Date.now()) && !batchWoke(db, t.event.seq))
    .map((t) => placed(db, t)),
)

/** The Mac each extension runs on, when it's placed. */
const machinesRead = defineRead("autonomy/triage/machines", (db, sources: readonly string[]) => {
  const get = db.query<{ machine: string }, [string]>(
    "SELECT machine FROM extension_placements WHERE extension = ?",
  )
  return new Map(sources.map((source) => [source, get.get(source)?.machine ?? null]))
})

/** Each rule gathering since `after`, and the seq it gathers again from. */
const pendingRead = defineRead("autonomy/triage/pending", (db, after: number) =>
  db
    .query<{ rule: string; seq: number }, [number]>(
      `SELECT rule, max(first, decided + 1) AS seq FROM (
         SELECT json_extract(g.payload, '$.rule') AS rule, min(json_extract(g.payload, '$.seq')) AS first,
           coalesce((
             SELECT max(json_extract(r.value, '$.seq')) FROM events d, json_each(json_extract(d.payload, '$.records')) r
             WHERE d.type = 'triage.decided' AND json_extract(d.payload, '$.rule') = json_extract(g.payload, '$.rule')), 0) AS decided
         FROM events g WHERE g.type = 'triage.gathering' AND g.time > ?
         GROUP BY rule)`,
    )
    .all(after),
)

/**
 * The wake rules (by their place in `wakeRules`) whose filters let a record in, when `ruled`, and
 * whether the bearing kernel reads it, when `bearing`.
 */
const hitsRead = defineRead(
  "autonomy/triage/hits",
  (
    db,
    lines: string,
    wakeRules: readonly WakeRule[],
    t: Tagged,
    ruled: boolean,
    bearing: boolean,
  ) => {
    const hit = ruled
      ? new Set(hitsOf(db, linesOf(lines).threadOf, wakeRules, t))
      : new Set<WakeRule>()
    return {
      rules: wakeRules.flatMap((rule, i) => (hit.has(rule) ? [i] : [])),
      bears: bearing && bears(db, t),
    }
  },
)

// Refill once through a fixed head. Bound each reader turn by input rows, not matches:
// sparse streams must yield too. Only matched records cross back to the core, rather
// than sending the entire history there and each record and rule set back again.
const REFILL_ROWS = 256
const recordsFromRead = defineRead(
  "autonomy/triage/records-from",
  (
    db,
    lines: string,
    wakeRules: readonly WakeRule[],
    from: number,
    through: number,
    after: number,
  ) =>
    db
      .query<EventRow, [number, number, number]>(
        "SELECT * FROM events WHERE seq BETWEEN ? AND ? AND time > ? AND (json_extract(payload, '$.stream') IS NOT NULL OR type IN ('item.opened', 'turn.started', 'item.answered')) ORDER BY seq",
      )
      .all(from, through, after)
      .flatMap((row) => {
        const t = recordOf(db, asRecord(db, stored(row)), linesOf(lines).line)
        if (t === null) {
          return []
        }
        const hit = hitsRead.run(db, lines, wakeRules, t, t.event.type !== ANSWER, true)
        return hit.bears || hit.rules.length > 0 ? [{ t, hit }] : []
      }),
)

/** Batches deferred and not read since, the oldest `limit`, each by its latest deferral. */
const deferredRead = defineRead("autonomy/triage/deferred", (db, limit: number) =>
  db
    .query<{ through: number; tags: string; late: number | null; model: string | null }, [number]>(
      // The latest deferral of a batch says how it's read.
      `SELECT json_extract(d.payload, '$.through') AS through, json_extract(d.payload, '$.tags') AS tags,
         json_extract(d.payload, '$.late') AS late, json_extract(d.payload, '$.model') AS model
       FROM events d WHERE d.type = 'triage.deferred' AND NOT EXISTS (
         SELECT 1 FROM events s WHERE s.id = 'sorted:' || json_extract(d.payload, '$.through'))
         AND d.seq = (SELECT max(o.seq) FROM events o WHERE o.type = 'triage.deferred'
           AND json_extract(o.payload, '$.through') = json_extract(d.payload, '$.through'))
       ORDER BY d.seq LIMIT ?`,
    )
    .all(limit),
)

const firstAboutRead = defineRead(
  "autonomy/triage/first-about",
  (db, t: Tagged, entity: string | undefined) => firstAbout(db, t, entity),
)

const quickRead = defineRead("autonomy/triage/quick", (db, lines: string, t: Tagged) => {
  const l = linesOf(lines)
  return quick(db, t, (e) => l.line(e)?.text ?? "")
})

// The urgent stream replays from its cursor too, up to eight chunks in flight.
// Match on the reader. Returning every record and then sending each one back
// with the full rule set congested the core even when no rules matched.
const URGENT_ROWS = 128
const recordsOfRead = defineRead(
  "autonomy/triage/records-of",
  (db, lines: string, wakeRules: readonly WakeRule[], events: readonly StoredEvent[]) =>
    events.flatMap((e) => {
      const t = recordOf(db, e, linesOf(lines).line)
      if (t === null) {
        return []
      }
      const { rules } = hitsRead.run(db, lines, wakeRules, t, true, false)
      return rules.length === 0 ? [] : [{ t, rules }]
    }),
)

/** The records among these events that the bearing kernel reads. */
const bearingRead = defineRead(
  "autonomy/triage/bearing",
  (db, lines: string, events: readonly StoredEvent[]) =>
    events.flatMap((e) => {
      const t = recordOf(db, asRecord(db, e), linesOf(lines).line)
      return t !== null && bears(db, t) ? [t] : []
    }),
)

/** The tags the fast path decides on: news, on time, in no conversation the user handles. */
const fastTagsRead = defineRead(
  "autonomy/triage/fast-tags",
  (db, lines: string, tags: readonly StoredEvent[], now: number) =>
    readTags(db, tags, linesOf(lines).line).filter(
      (t) =>
        t.line.home === undefined &&
        t.line.fast !== true &&
        !ownWords(t) &&
        !cameLate(t, now) &&
        !historicalMessage(t, now) &&
        // A message said again is no news; one in a conversation the user handles
        // themselves waits for its batch, which weighs what it asks.
        !recordedBefore(db, t) &&
        handledBy(db, t) === null &&
        // Read again after a restart, one it woke already isn't decided twice.
        db.query("SELECT 1 FROM triage_woke WHERE seq = ?").get(t.event.seq) === null,
    ),
)

const readThroughRead = defineRead("autonomy/triage/read-through", readThrough)

const notesSinceRead = defineRead(
  "autonomy/triage/notes-since",
  (db, space: SpaceId, since: number) => notesSince(db, space, since),
  { urgent: "heavy" },
)

/** Sorts the tags in each batch the brain commits; returns the turns to wake. */
export const makeTriage = (config: TriageConfig) =>
  Effect.gen(function* triaging() {
    const brain = yield* Brain
    const models = yield* Models
    // Its functions, for its reads in this thread; the core's are registered for every thread.
    const registeredAs = config.lines ?? TRIAGE
    registerTriage(registeredAs, config)

    // A line's condition, and the line it revises: the one the model named for its subject (a line
    // in its space's chat, or one an earlier event of the batch makes), else the same condition
    // said the same way. `shown` holds each condition's line as the batch leaves it; `made`, the
    // line each event of the batch made or revised.
    const shownLine = (
      shown: Map<string, OpenLine>,
      made: Map<string, number>,
      t: Tagged,
      at: { readonly id: string; readonly space: SpaceId; readonly lines: ReadonlySet<number> },
      a: ReturnType<typeof answerOf>,
      note: string,
    ) =>
      Effect.gen(function* revise() {
        if (!a.line || a.note === "") {
          return {}
        }
        const { space } = at
        const key = conditionKey(t.event, t.line)
        const where = `${space}\n${key}`
        const open = shown.get(where) ?? (yield* brain.read(openLineRead, registeredAs, space, key))
        const said =
          open !== null && original(t).time - open.updated < LINE_FRESH && open.said === t.line.text
            ? open.seq
            : null
        const id = Number(a.same.slice(1))
        const chosen = a.same.startsWith("L") && at.lines.has(id) ? id : made.get(a.same)
        const same = chosen ?? said
        made.set(at.id, same ?? t.event.seq)
        shown.set(where, {
          seq: same ?? t.event.seq,
          note,
          updated: original(t).time,
          said: t.line.text,
        })
        return same === null ? { line: true, key } : { line: true, key, same }
      })

    // What it wakes waits in the record with its `sorted`, in one write. `late`: read long after it
    // came, it wakes only the spaces whose work hasn't had a turn since `through`.
    const sort = (
      batch: readonly Tagged[],
      through: number,
      model?: { readonly provider: "gateway"; readonly id: string },
      late = false,
      also: readonly Incoming[] = [],
    ) =>
      Effect.gen(function* sorting() {
        const rules = yield* rulesFor(
          config,
          [...new Set(batch.map((t) => t.home))],
          batch.map((t) => t.line.text).join("\n"),
        )
        const wakeRules = config.wakeRules
          ? yield* config.wakeRules([...new Set(batch.map((t) => t.home))])
          : []
        const read = [
          wakeRules.length === 0
            ? ""
            : `When to wake (the user's wake rules):\n${wakeRules.map((r) => `- ${r.words}`).join("\n")}`,
          rules,
        ]
          .filter((x) => x !== "")
          .join("\n\n")
        const instructions = instructionsFor(batch.length)
        const stable = read === "" ? instructions : `${instructions}\n\n${read}`
        const handled = yield* brain.read(handledRead, batch)
        const sortedIn = yield* brain.read(contextRead, registeredAs, batch, handled)
        const c = {
          ...sortedIn,
          lines: (space: SpaceId): ReadonlySet<number> => sortedIn.shown.get(space) ?? new Set(),
        }
        const ask = (system: string, item: string, size: number) =>
          (model === undefined
            ? models.complete("triage", system, askedOf(item, size), [], catchUpEffort(size, late))
            : models.completeOn(model, system, askedOf(item, size))
          ).pipe(Effect.provideService(OnServer, true))
        const { done, reply } = yield* answerAll(batch.length, (events) =>
          Effect.gen(function* asking() {
            if (events === undefined) {
              return yield* ask(stable, c.item, batch.length)
            }
            const rest = events.map((i) => batch[i]).filter((t) => t !== undefined)
            const restIn = yield* brain.read(contextRead, registeredAs, rest, handled)
            const system = instructionsFor(rest.length)
            return yield* ask(
              read === "" ? system : `${system}\n\n${read}`,
              restIn.item,
              rest.length,
            )
          }),
        )
        // What the fast path woke already: noted here, not woken twice.
        const woke = yield* brain.read(fastWokeRead, batch)
        // The work that started each job a record reports on: its record wakes that work, never
        // the user's chat, and only when it says something new.
        const owners = yield* brain.read(ownersRead, batch)
        const later = yield* brain.read(laterRead, batch, owners)
        const items: (typeof TriageSorted.payload.Type)["items"][number][] = []
        const wakes = new Map<ThreadId, string[]>()
        // Work someone's message wakes: a turn since may not have heard it.
        const owed = new Set<ThreadId>()
        const extra: Incoming[] = []
        const conditions = new Map<string, OpenLine>()
        const made = new Map<string, number>()
        for (const [i, t] of batch.entries()) {
          const owner = owners.get(t.event.seq)
          const a = answerOf(field(reply, `e${i}`), t, c.byId, c.meetable, owner !== undefined)
          for (const id of a.meets.filter((m) => c.resolving.has(m))) {
            extra.push({
              id: EventId.make(`resolved:${id}`),
              type: ItemClosed.type,
              source: "triage",
              payload: { id: ItemId.make(id), status: "resolved", why: clip(t.line.text, 200) },
            })
          }
          for (const id of a.meets.filter((m) => !c.resolving.has(m))) {
            extra.push({
              id: EventId.make(`met:${id}:${t.event.id}`),
              type: ExpectationMet.type,
              source: "triage",
              payload: { id, seq: t.event.seq },
            })
          }
          const { home } = t
          const { mentions } = a
          if (mentions.length > 0) {
            // A tag again, with the mentions: membership's projection takes the latest.
            extra.push({
              id: EventId.make(`triage:${t.event.id}`),
              type: SpaceTagged.type,
              source: "triage",
              payload: { ...t.tagged, home, mentions },
            })
          }
          const judged = woke.has(t.event.seq)
            ? "wake"
            : settle(verdictOf(a, t, handled.has(t.event.seq)), t, mentions.length > 0)
          const verdict =
            judged === "wake" &&
            !woke.has(t.event.seq) &&
            held(t, later, wakeRules.length > 0, owners)
              ? "note"
              : judged
          if (verdict !== "ignore") {
            const note = a.note === "" ? clip(t.line.text, 120) : a.note
            const shown = yield* shownLine(
              conditions,
              made,
              t,
              { id: `e${String(i)}`, space: home, lines: c.lines(home) },
              a,
              note,
            )
            items.push({
              seq: t.event.seq,
              time: original(t).time,
              space: home,
              verdict,
              note,
              mentions,
              ...shown,
            })
            if (verdict === "wake" && !woke.has(t.event.seq)) {
              const to = owner ?? config.threadOf(home)
              wakes.set(to, [...(wakes.get(to) ?? []), `- ${note} (seq ${String(t.event.seq)})`])
              if (fromSomeone(t)) {
                owed.add(to)
              }
            }
          }
        }
        const waking = yield* brain.read(wakingRead, [...wakes], late, owed, through)
        yield* Effect.orDie(
          brain.ingest([
            ...extra,
            ...also,
            sorted(through, items, done.ms, done.cost),
            ...waking.map(([thread, lines]) =>
              waitingEvent(`sorted:${String(through)}:${thread}`, {
                thread,
                text: "",
                note: wokenWith(lines),
                from: "sensed",
              }),
            ),
          ]),
        )
        return waking.map(([thread]): Wake => ({ thread }))
      })

    const wakes = (events: readonly StoredEvent[]) =>
      Effect.gen(function* waking() {
        // Its own tags are its answers, not new events.
        const tags = events.filter(
          (e) => e.type === SpaceTagged.type && e.source !== "triage" && e.source !== "retag",
        )
        const out: Wake[] = []
        let size = CATCH_UP
        for (let i = 0; i < tags.length;) {
          const chunk = tags.slice(i, i + size)
          const through = chunk.at(-1)?.seq ?? 0
          const read = yield* brain.read(readTagsRead, registeredAs, chunk)
          // A known import's old messages pass unread by the model, said with its `sorted`.
          const { batch, skipped } = passImports(read, through)
          if (batch.length === 0) {
            yield* Effect.orDie(brain.ingest([...skipped, sorted(through, [], 0, 0)]))
            i += chunk.length
            continue
          }
          // Keep the measured batch size for live traffic. Only pack history,
          // including a source replaying old messages under fresh tags.
          if (batch.length > BATCH) {
            const now = Date.now()
            if (!batch.every((t) => cameLate(t, now))) {
              size = BATCH
              continue
            }
          }
          const woke = yield* Effect.result(sort(batch, through, undefined, false, skipped))
          if (woke._tag === "Success") {
            out.push(...woke.success)
            i += chunk.length
            continue
          }
          if (chunk.length > BATCH) {
            size = BATCH
            continue
          }
          i += chunk.length
          // Read again later (`due`), not dropped.
          yield* Effect.logWarning(`Triage couldn't read a batch: ${String(woke.failure)}`)
          deferrals += 1
          deferredDue = Math.min(deferredDue, Date.now() + MINUTE_MS)
          yield* Effect.orDie(
            brain.ingest([
              {
                id: EventId.make(`deferred:${through}`),
                type: TriageDeferred.type,
                source: "triage",
                payload: { through, tags: chunk.map((e) => e.seq) },
              },
            ]),
          )
        }
        return out
      })

    // Each rule's burst, gathering (ponder.rs:180-196): due its `batch_s` after the first record.
    interface Burst {
      readonly rule: WakeRule
      readonly records: Map<number, Tagged>
      due: number
    }
    const bursts = new Map<string, Burst>()
    // What it reads again after a restart (from where it left off) that a rule decided already.
    const startedAt = yield* brain.read(headRead)
    const decidedBefore = yield* brain.read(decidedRead)
    const gather = (rule: WakeRule, t: Tagged, due: number) =>
      Effect.gen(function* gathering() {
        if (t.event.seq <= startedAt && decidedBefore.has(`${rule.name}\n${String(t.event.seq)}`)) {
          return
        }
        const was = bursts.get(rule.name)
        if (was !== undefined) {
          addRecord(was.records, t)
          return
        }
        bursts.set(rule.name, { rule, records: new Map([[t.event.seq, t]]), due })
        yield* Effect.orDie(
          brain.ingest([
            {
              id: EventId.make(`gathering:${rule.name}:${String(t.event.seq)}`),
              type: TriageGathering.type,
              source: "triage",
              payload: { rule: rule.name, seq: t.event.seq, tag: t.tag.seq },
            },
          ]),
        )
      })

    /**
     * Reads a due burst against its rule's question, a probability each, keeping the decision; what's
     * at its threshold wakes its space (ponder.rs:279-341 `flush`). A rule at 0, or a trigger, wakes
     * for all of it without a decision. Fails when a decision can't be had: the burst is tried again.
     */
    const flush = (burst: Burst) =>
      Effect.gen(function* flushing() {
        const { rule } = burst
        // The bearing kernel's body reads it against the work running now, whatever woke a turn.
        if (rule.name === BEARING.name) {
          return yield* bore(Array.from(burst.records.values(), (t) => t.event)).pipe(
            Effect.provideService(Brain, brain),
            Effect.provideService(Models, models),
          )
        }
        const fresh = yield* brain.read(burstFreshRead, [...burst.records.values()])
        if (fresh.length === 0) {
          return []
        }
        const at = rule.wakes?.at ?? 0
        let through: { readonly t: Tagged; readonly p: number }[] = []
        // Its decisions, what they woke and the wakes are one write: a restart before it gathers the
        // burst again whole.
        const decisions: Incoming[] = []
        if (at <= 0) {
          through = fresh.map((t) => ({ t, p: 1 }))
          decisions.push(decided(rule, 0, through, "wake", 0, 0))
        } else {
          // One decision per 40, as Switchboard asked it (ponder.rs:292-366): its guide, the kernel's
          // name and question, each record's line; a predicate each, at the rule's threshold.
          const stable = `${GUIDE}\n\nThe kernel: ${rule.title}. Its question: ${rule.question}`
          const machines = yield* brain.read(
            machinesRead,
            fresh.map((t) => t.event.source),
          )
          for (let i = 0; i < fresh.length; i += AT_ONCE) {
            const chunk = fresh.slice(i, i + AT_ONCE)
            const now = Date.now()
            const listed = chunk.map(
              (t, j) =>
                `Record ${String(j + 1)}:\n${recordLine(t.event, machines.get(t.event.source) ?? null, now)}`,
            )
            const d = yield* models.decide(
              { stable, item: listed.join("\n\n") },
              Object.fromEntries(
                chunk.map((_, j) => [`r${String(j)}`, recordQuestion(j)] as const),
              ),
            )
            const read = chunk.map((t, j) => ({
              t,
              p: d.answers[`r${String(j)}`]?.probabilities.yes ?? 0,
            }))
            const passed = read.filter((r) => r.p >= at)
            through.push(...passed)
            decisions.push(
              decided(rule, at, read, passed.length > 0 ? "wake" : "rest", d.ms, d.cost),
            )
          }
        }
        if (through.length === 0) {
          yield* Effect.orDie(brain.ingest(decisions))
          return []
        }
        // A woken record per space, as Switchboard's `woken` listed what came in (ponder.rs:347-374;
        // its words as core/context.rs:1926-1950 gave them to the turn).
        const { title } = rule
        const goal = rule.goal === "" ? rule.question : rule.goal
        const head =
          rule.wakes?.at === null
            ? `# Woken: ${title}\nA trigger (${rule.name}) started this turn: it matches what your senses record by its rules alone, and no model chose what it let through. What it's for: ${goal}\n\n${String(fresh.length)} came in:`
            : `# Woken: ${title}\nYou set a wake rule (${rule.name}) to be woken by what your senses record. What it's for: ${goal}\n\nIts decision let ${String(through.length)} of the ${String(fresh.length)} that came in through:`
        const bySpace = new Map<SpaceId, string[]>()
        for (const { t, p } of through) {
          const why = at <= 0 ? "" : `: ${String(Math.round(p * 100))}% likely worth it`
          const said = `- ${oneLine(t.line.text, 300)} (${text(field(t.event.payload, "stream"))}, seq ${String(t.event.seq)})${why}`
          const lines = bySpace.get(t.home)
          if (lines === undefined) {
            bySpace.set(t.home, [said])
          } else {
            lines.push(said)
          }
        }
        yield* Effect.orDie(
          brain.ingest([
            ...decisions,
            ...through.map(({ t, p }) => ({
              id: EventId.make(`woke:${String(t.event.seq)}`),
              type: TriageWoke.type,
              source: "triage",
              payload: {
                seq: t.event.seq,
                time: original(t).time,
                space: t.home,
                note: clip(t.line.text, 120),
                probability: p,
                ms: 0,
                cost: 0,
              },
            })),
            ...[...bySpace].map(([space, lines]) =>
              waitingEvent(`woke:${rule.name}:${String(through[0]?.t.event.seq ?? 0)}:${space}`, {
                thread: config.threadOf(space),
                text: "",
                note: wokenWith([head, ...lines]),
                from: "sensed",
              }),
            ),
          ]),
        )
        return [...bySpace.keys()].map((space): Wake => ({ thread: config.threadOf(space) }))
      })

    /**
     * After a restart, each rule gathers again what it was gathering (ponder.rs:205-207, the cursor at
     * the earliest record still gathering): within six hours, every record past its last decision
     * from its first `gathering` on. A burst cut off partway through its decisions picks up after the
     * last one it kept; one fully decided has nothing past it but a burst gathering since.
     */
    const refill = Effect.gen(function* refilling() {
      const pending = yield* brain.read(pendingRead, Date.now() - GIVE_UP_MS)
      if (pending.length === 0) {
        return
      }
      const from = Math.min(...pending.map((p) => p.seq))
      const now = Date.now()
      const head = yield* brain.read(headRead)
      const wakeRules = config.wakeRules ? yield* config.wakeRules([HOME]) : []
      for (let start = from; start <= head; start += REFILL_ROWS) {
        const records = yield* brain.read(
          recordsFromRead,
          registeredAs,
          wakeRules,
          start,
          Math.min(head, start + REFILL_ROWS - 1),
          now - GIVE_UP_MS,
        )
        for (const { t, hit } of records) {
          const hits = [
            ...hit.rules.flatMap((i) => wakeRules[i] ?? []),
            ...(hit.bears ? [BEARING] : []),
          ]
          for (const rule of hits) {
            const p = pending.find((x) => x.rule === rule.name)
            if (p !== undefined && t.event.seq >= p.seq) {
              yield* gather(rule, t, now + batchMs(rule))
            }
          }
        }
      }
    }).pipe(Effect.ignore({ log: "Warn", message: "Wake rules couldn't gather again" }))
    let refilled = false

    // Batches deferred and not read since, read again in order, a few at a time so the wake rules'
    // bursts aren't held up behind them; the first that still can't be read leaves the rest for the
    // next try, a minute on. None left: not read again until one is deferred.
    let deferredDue = 0
    let deferrals = 0
    const again = Effect.gen(function* readingAgain() {
      const before = deferrals
      const left = yield* brain.read(deferredRead, AGAIN_AT_ONCE)
      const out: Wake[] = []
      for (const d of left) {
        const seqs = parseSeqs(d.tags)
        const { batch, skipped } = passImports(
          yield* brain.read(tagsAtRead, registeredAs, seqs),
          d.through,
        )
        const woke = yield* Effect.result(
          batch.length === 0
            ? Effect.as(Effect.orDie(brain.ingest([...skipped, sorted(d.through, [], 0, 0)])), [])
            : sort(
                batch,
                d.through,
                d.model === null ? undefined : parseModel(d.model),
                d.late === 1,
                skipped,
              ),
        )
        if (woke._tag === "Failure") {
          deferredDue = Date.now() + MINUTE_MS
          break
        }
        out.push(...woke.success)
      }
      if (deferredDue <= Date.now()) {
        // A full handful: more wait, read on the next step.
        deferredDue = left.length < AGAIN_AT_ONCE ? Number.POSITIVE_INFINITY : 0
      }
      if (deferrals !== before) {
        deferredDue = Math.min(deferredDue, Date.now() + MINUTE_MS)
      }
      return out
    })

    /**
     * The bursts whose time has come, read and woken: one turn per space. One that couldn't be read
     * waits five minutes and is tried again, and is let go once it's six hours old (ponder.rs:164-180).
     */
    const dueWakes = Effect.gen(function* dueing() {
      if (!refilled) {
        refilled = true
        yield* refill
      }
      const now = Date.now()
      const ready = [...bursts.values()].filter((b) => b.due <= now)
      const out: Wake[] = now >= deferredDue ? yield* again : []
      for (const burst of ready) {
        bursts.delete(burst.rule.name)
        const woke = yield* Effect.result(flush(burst))
        if (woke._tag === "Success") {
          out.push(...woke.success)
          continue
        }
        const entries = [...burst.records.values()]
        const kept = entries.filter((t) => t.event.time > now - GIVE_UP_MS)
        const lost = entries.filter((t) => t.event.time <= now - GIVE_UP_MS)
        if (lost.length > 0) {
          const at = burst.rule.wakes?.at ?? 0
          yield* Effect.orDie(
            brain.ingest([
              decided(
                burst.rule,
                at,
                lost.map((t) => ({ t, p: 0 })),
                "lost",
                0,
                0,
              ),
            ]),
          )
        }
        if (kept.length > 0) {
          // What came in while it was read joins it.
          const records = new Map(kept.map((t) => [t.event.seq, t]))
          for (const t of bursts.get(burst.rule.name)?.records.values() ?? []) {
            addRecord(records, t)
          }
          bursts.set(burst.rule.name, {
            rule: burst.rule,
            records,
            due: now + RETRY_MS,
          })
        }
      }
      return out
    }).pipe(Effect.orElseSucceed((): Wake[] => []))
    const due = dueWakes.pipe(
      Effect.map((woke) => {
        const next = Math.min(deferredDue, ...[...bursts.values()].map((b) => b.due))
        return { wakes: woke, next: Number.isFinite(next) ? next : null }
      }),
    )

    // The general question, on the first record about a thing or on someone's message.
    const byGeneral = (t: Tagged, item: string) =>
      Effect.gen(function* generally() {
        if (!fromSomeone(t) && !(yield* brain.read(firstAboutRead, t, t.line.entity))) {
          return null
        }
        const d = yield* models.decide({ stable: FAST, item }, { wake: WAKE })
        return { probability: d.answers.wake?.probabilities.wake ?? 0, ms: d.ms, cost: d.cost }
      })

    // The fast path: with wake rules, each record a rule lets in joins that rule's burst (Switchboard's
    // kernels, docs.md "Being woken"), and someone's message no rule reads gets the general question;
    // without, one decision per event, so an urgent one wakes its space in under a second. The
    // user's own messages are turns already, and fast streams (UI analytics) never wake.
    const quickly = (t: Tagged, wakeAt: number) =>
      Effect.gen(function* deciding() {
        const wakeRules = config.wakeRules ? yield* config.wakeRules([t.home]) : []
        const ruled =
          wakeRules.length > 0 &&
          (!fromSomeone(t) ||
            // A rule reads its kind: one it lets go as not the first about its thing (a mail seen
            // again) is no news (ponder.rs:252-257).
            wakeRules.some((rule) => rule.wakes !== null && lets(rule.wakes, t.event)))
        if (ruled) {
          return null
        }
        const read = yield* brain.read(quickRead, registeredAs, t)
        const rules = yield* rulesFor(config, [t.home], t.line.text)
        const item = rules === "" ? read : `${rules}\n\n${read}`
        const general = yield* byGeneral(t, item)
        if (general === null || general.probability < wakeAt) {
          return null
        }
        const { probability, ms, cost } = general
        const note = clip(t.line.text, 120)
        const thread = config.threadOf(t.home)
        // What it woke and the wake, in one write.
        yield* Effect.orDie(
          brain.ingest([
            {
              id: EventId.make(`woke:${t.event.seq}`),
              type: TriageWoke.type,
              source: "triage",
              payload: {
                seq: t.event.seq,
                time: original(t).time,
                space: t.home,
                note,
                probability,
                ms,
                cost,
              },
            },
            waitingEvent(`woke:${String(t.event.seq)}:wake`, {
              thread,
              text: "",
              note: wokenWith([`- ${note} (seq ${String(t.event.seq)})`]),
              from: "sensed",
            }),
          ]),
        )
        const woke: Wake = { thread }
        return woke
      }).pipe(Effect.orElseSucceed(() => null))

    const urgent = (events: readonly StoredEvent[]) =>
      Effect.gen(function* hurrying() {
        const wakeRules = config.wakeRules ? yield* config.wakeRules([HOME]) : []
        if (wakeRules.length > 0) {
          const now = Date.now()
          for (let start = 0; start < events.length; start += URGENT_ROWS) {
            const records = yield* brain.read(
              recordsOfRead,
              registeredAs,
              wakeRules,
              events.slice(start, start + URGENT_ROWS),
            )
            for (const { t, rules } of records) {
              for (const rule of rules.flatMap((i) => wakeRules[i] ?? [])) {
                yield* gather(rule, t, now + batchMs(rule))
              }
            }
          }
        }
        // The bearing kernel reads what comes in whatever the rules (builtin.rs:305-329).
        const at = Date.now() + batchMs(BEARING)
        const bearing = yield* brain.read(bearingRead, registeredAs, events)
        for (const t of bearing) {
          yield* gather(BEARING, t, at)
        }
        const tags = events.filter(
          (e) => e.type === SpaceTagged.type && e.source !== "triage" && e.source !== "retag",
        )
        if (tags.length === 0) {
          return []
        }
        // One that came late (a source catching up) waits for its batch, which reads it with the
        // time now: a backlog arriving at once wakes no space per event.
        const now = Date.now()
        const fresh = yield* brain.read(fastTagsRead, registeredAs, tags, now)
        const wakeAt = config.wakeAt ? yield* config.wakeAt : 0.5
        const out = yield* Effect.forEach(fresh, (t) => quickly(t, wakeAt), {
          concurrency: "unbounded",
        })
        return out.filter((w) => w !== null)
      })

    const note = (space: SpaceId, seq: number) =>
      delta(space, seq).pipe(
        Effect.provideService(Brain, brain),
        Effect.orElseSucceed(() => ""),
      )

    return { wakes, urgent, due, delta: note, from: brain.read(readThroughRead) }
  })

/** The Triage slot the core leaves open. */
export const triageLayer = (config: TriageConfig) => Layer.effect(TriageSlot, makeTriage(config))

/** What a space's notes take before a turn: nine in ten runs of them past 600 characters fit whole. */
const DELTA_CHARS = 3000

const noteTime = (time: number) =>
  new Date(time).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })

/**
 * Notes as a turn reads them, oldest first, whole: the same words again are one line, at its
 * latest. Too long for `max`, what woke the space stays before what didn't, newest first in each,
 * and a line says how many were left out.
 */
export const notesText = (
  notes: readonly Pick<Note, "home" | "verdict" | "note" | "time">[],
  max = DELTA_CHARS,
) => {
  const last = new Map<string, { note: (typeof notes)[number]; times: number }>()
  for (const note of notes) {
    const key = `${String(note.home)} ${note.note}`
    const times = (last.get(key)?.times ?? 0) + 1
    last.delete(key)
    last.set(key, { note, times })
  }
  const lines = [...last.values()].map(({ note, times }) => ({
    wake: note.verdict === "wake",
    times,
    text: `- ${noteTime(note.time)} ${note.note}${times > 1 ? ` (${String(times)} times)` : ""}${note.home === 1 ? "" : " (mentioned)"}`,
  }))
  const newest = lines.toReversed()
  const kept = new Set<(typeof lines)[number]>()
  let size = 0
  for (const line of [...newest.filter((l) => l.wake), ...newest.filter((l) => !l.wake)]) {
    size += line.text.length + 1
    if (size > max) {
      break
    }
    kept.add(line)
  }
  const out = lines.filter((l) => !kept.has(l)).reduce((n, l) => n + l.times, 0)
  return [
    ...(out > 0 ? [`- (${String(out)} more not shown: brain_query has their events)`] : []),
    ...lines.filter((l) => kept.has(l)).map((l) => l.text),
  ].join("\n")
}

/** What changed in a space since `since` (a seq): its notes, as triage wrote them. No model: a turn waits on it. */
export const delta = (space: SpaceId, since: number) =>
  Effect.gen(function* delting() {
    const brain = yield* Brain
    return notesText(yield* brain.read(notesSinceRead, space, since))
  })
