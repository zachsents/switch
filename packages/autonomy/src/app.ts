// The agent's ways out besides a reply, as an app's tools: an expectation, an action item (through
// the gate, revising the open one it means), closing or following an item, a memory (through the
// write path).
import { createHash } from "node:crypto"
import type { Database } from "bun:sqlite"
import { Caller, defineApp, Rejected, tool } from "switch-ext-kit"
import {
  Brain,
  BYPASS,
  Bypass,
  bypassOf,
  defineRead,
  EventId,
  hashOf,
  HOME,
  ItemId,
  localFiles,
  machines,
  PostMessage,
  ReviseMessage,
  unheardTask,
  Query,
  safeName,
  SpaceCoverSet,
  spaceFor,
  sideOfThread,
  SpaceId,
  spaceNamed,
  ThreadId,
  TurnId,
  typeOf,
  unlessBypassed,
  whoOf,
  saidSql,
  readingQueries,
} from "@switch/brain"
import type { Found, ModelTag, Blobs, BlobsShape } from "@switch/brain"
import { WidgetGiven } from "@switch/gateway"
import type { Hosts } from "@switch/agent"
import {
  getThread,
  modelOfThread,
  modelOfTurn,
  ThreadPosted,
  updatesOn,
  liveWork,
} from "@switch/agent"
import type { Models } from "@switch/models"
import { Effect, Option, Schema, Stream } from "effect"

import { ItemLink, itemCall, PreparedAsk, preparedFields } from "./prepared-ask.ts"
import { sensedIn, theirsIn } from "./bypass.ts"
import { callerOf, gave } from "./caller.ts"
import { turnBlobs } from "./turn-files.ts"
import { bannerOf } from "./banner.ts"
import {
  brief,
  DropExpectation,
  Expect,
  getExpectation,
  openExpectations,
  scoped,
  ownJobs,
  unconditioned,
} from "./expect.ts"
import { ExpectGiven, readExpect } from "./expect-input.ts"
import type { Dropping, ExpectInput } from "./expect-input.ts"
import { DraftCopies } from "./draft-copies.ts"
import { dueOf } from "./due.ts"
import { lost } from "./draft-words.ts"
import { Abilities, CLOSING, FILLER, gate, lookedUp, NEWS } from "./gate.ts"
import { Images } from "./image.ts"
import {
  Attachment,
  CloseItem,
  Draft,
  ItemCheck,
  ItemCommand,
  Portal,
  fieldsOf,
  FollowItem,
  getItem,
  items,
  OpenItem,
  ReviseItem,
} from "./items.ts"
import type { ActionItem, ItemFields, ItemWidget } from "./items.ts"
import { ItemWidgets } from "./item-widgets.ts"
import { field } from "./json.ts"
import {
  ForgetMemory,
  MemoryForgotten,
  MemoryWritten,
  rulesFor,
  remember,
  saidFrom,
} from "./memory.ts"
import { queryWarning, wakesWarning } from "./names.ts"
import { prepare, run } from "./records-query.ts"
import { rulesAt, wakeRuleMemory, wakeRuleName } from "./rules.ts"
import { dropped, REPEAT_MS, repeats } from "./said.ts"
import { adjust, DIALS, dialsNow, railsOf } from "./settings.ts"
import { closingRecord } from "./steer.ts"
import { DismissSurprise, isTrouble, raise, TROUBLE_STAYS } from "./surprise.ts"

const headSeq = (db: Database) =>
  db.query<{ seq: number | null }, []>("SELECT max(seq) AS seq FROM events").get()?.seq ?? 0

const headRead = defineRead("autonomy/app/head", headSeq)

const spaceForRead = defineRead(
  "autonomy/app/space-for",
  (db, given: string | undefined, asker: string | null) => spaceFor(db, given, asker),
)

const itemRead = defineRead("autonomy/app/item", (db, id: string) => getItem(db, id))

const SPACE = "space:"
const spaceOfThread = (thread: ThreadId) =>
  thread.startsWith(SPACE) ? SpaceId.make(thread.slice(SPACE.length)) : null

const short = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 10)
/** An item's page in the apps, as its row in the items source carries it (items.ts). */
const itemLink = (id: string) => `switchboard://item/${id}`

/** Where what a tool makes lives: the space given, else the asking work's, else Home (`spaceFor`). */
const spaceId = (given: string | undefined) =>
  Effect.gen(function* resolving() {
    const brain = yield* Brain
    const caller = yield* Caller
    return yield* brain.read(spaceForRead, given, caller.space)
  })

/** Whose words a line in a space is, as I read them. */
const SAID_BY = { agent: "I", peer: "Another agent", user: "User" } as const

/** What the user and I said here last, for the expectation check: a time someone gave is there. */
const lastSaid = (db: Database, space: string) =>
  db
    .query<{ source: string; text: string }, [string]>(
      `SELECT source, ${saidSql("messages")} AS text FROM messages WHERE space = ? ORDER BY seq DESC LIMIT 8`,
    )
    .all(space)
    .toReversed()
    .map((m) => `- ${SAID_BY[whoOf(m.source)]}: ${m.text.replaceAll(/\s+/gu, " ").slice(0, 400)}`)
    .join("\n")

const when = (ms: number) =>
  Temporal.Instant.fromEpochMilliseconds(ms)
    .toZonedDateTimeISO(Temporal.Now.timeZoneId())
    .toLocaleString("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })

/** What the expectation check reads beside the wait: their open items, what was said, their rules. */
const waitContextRead = defineRead(
  "autonomy/app/wait-context",
  (db, space: SpaceId, what: string) => ({
    open:
      items(db, { status: "open" })
        .map((i) => `${i.id}: ${i.title} (${i.space})`)
        .join("; ") || "none",
    said: lastSaid(db, space),
    preferences: rulesAt(db, [space], what),
  }),
)

/** What an id a wait names is: an expectation, an item, or neither. */
const waitTargetRead = defineRead("autonomy/app/wait-target", (db, id: string | undefined) => {
  if (id === undefined) {
    return null
  }
  if (getExpectation(db, id)) {
    return "expectation"
  }
  return items(db).some((i) => i.id === id) ? "item" : null
})

const modelOfThreadRead = defineRead("autonomy/app/model-of-thread", (db, thread: ThreadId) =>
  modelOfThread(db, thread),
)

const modelOfTurnRead = defineRead("autonomy/app/model-of-turn", (db, turn: string | null) =>
  modelOfTurn(db, turn),
)

const machineNamesRead = defineRead("autonomy/app/machine-names", (db) =>
  machines(db).map((m) => m.machine),
)

/**
 * The first row an item's `resolve_when` finds now, as JSON, or why it can't run: a query error
 * stays a message here, as it crosses back from the reader.
 */
const resolveFindsRead = defineRead(
  "autonomy/app/resolve-finds",
  (
    db,
    check: string,
    zone: string,
  ): { readonly row: string | null } | { readonly error: string } => {
    try {
      const [row] = run(db, prepare(check, zone), Date.now(), zone).rows
      return { row: row === undefined ? null : JSON.stringify(row) }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  },
)

/** What an item's gate reads: the open items, this space's expectations, the item it revises, rules. */
const proposeRead = defineRead(
  "autonomy/app/propose",
  (db, space: SpaceId, id: string | undefined, asked: string) => ({
    open: items(db, { status: "open" }),
    expected: openExpectations(db, [space]),
    given: id === undefined ? null : getItem(db, id),
    preferences: rulesAt(db, [space], asked),
  }),
)

const saidFromRead = defineRead("autonomy/app/said-from", (db, quote: string, space: SpaceId) =>
  saidFrom(db, quote, space),
)

const placeOfRead = defineRead("autonomy/app/place-of", (db, thread: string) => placeOf(db, thread))

const unheardTaskRead = defineRead("autonomy/app/unheard-task", (db, thread: string) =>
  unheardTask(db, thread),
)

const saidLatelyRead = defineRead("autonomy/app/said-lately", (db, space: SpaceId, since: number) =>
  saidLately(db, space, since),
)

const theirsInRead = defineRead("autonomy/app/theirs-in", (db, turn: string) => theirsIn(db, turn))

const sensedInRead = defineRead("autonomy/app/sensed-in", (db, turn: string) => sensedIn(db, turn))

/** What a reply's gate reads beside it: how its turn started, the queue, what the turn looked up. */
const sayContextRead = defineRead(
  "autonomy/app/say-context",
  (
    db,
    at: {
      readonly own: boolean
      readonly sensed: boolean
      readonly thread: string
      readonly turn: string | null
      readonly space: SpaceId
      readonly text: string
    },
  ) => ({
    context: [
      at.own
        ? `This turn started itself${at.sensed ? ": the senses woke it, and" : ":"} none of the user's words are in it.`
        : lastAskIn(db, at.thread),
      `Their open items: ${
        items(db, { status: "open" })
          .map((i) => `${i.title} (${i.space})`)
          .join("; ") || "none"
      }`,
      `Open expectations: ${
        openExpectations(db, [at.space])
          .map((x) => x.what)
          .join("; ") || "none"
      }`,
      "Current records (not evidence of future work):",
      ...liveWork(db, at.thread, `${at.text} ${lastAskIn(db, at.thread)}`),
      `What this turn looked up:\n${(at.turn === null ? [] : lookedUp(db, at.turn)).join("\n") || "nothing"}`,
    ]
      .filter((x) => x !== "")
      .join("\n\n"),
    preferences: rulesAt(db, [at.space], at.text),
  }),
)

const dialsRead = defineRead("autonomy/app/dials", (db) => dialsNow(db))

const spaceNamedRead = defineRead("autonomy/app/space-named", (db, name: string) =>
  spaceNamed(db, name),
)

/** Its time, or what's wrong with it. */
const timeFor = (input: ExpectInput, now: number) => {
  if (input.item !== undefined && input.when !== undefined) {
    return new Error("Give item or when, not both")
  }
  return input.by === undefined ? null : dueOf(input.by, now)
}

// A wait needs what brings it back, in plain code: a watch, the ask in the user's queue it hangs
// on, or a real time with its source (the user, Nov 22: "Why would it just silently wait till
// Tuesday to check?"). Why it's refused, or null.
const unanchored = (input: ExpectInput) => {
  if (input.by === undefined) {
    return input.when === undefined && input.item === undefined
      ? "Nothing would bring this back: give a when to watch for, the item in their queue it waits on, or a real time (by, with its source). When it waits on them and no item asks for it, put one up first (action_item)."
      : null
  }
  return (input.source ?? "").trim() === ""
    ? "A time needs its source: where it comes from (a date someone gave, an ETA, a schedule, a print's end). Without a real one, give no time: a when to watch for, or the item it waits on."
    : null
}

/** Hanging on an item is watching for it to close. */
const watchOf = (input: ExpectInput): Query | undefined =>
  input.item === undefined
    ? input.when
    : {
        from: "items",
        where: [
          { field: "id", op: "==", value: input.item },
          { field: "status", op: "!=", value: "open" },
        ],
      }

const ownJobsRead = defineRead("autonomy/app/own-jobs", (db, space: string, q: Query) =>
  ownJobs(db, space, q),
)

/**
 * The gate's expect check: what code can't tell. Does it wait on the user with no ask, is its time
 * made up, could it be settled now.
 */
const judgeWait = (
  input: ExpectInput,
  at: {
    readonly space: SpaceId
    readonly by: number | null
    readonly asked: ActionItem | null
    readonly key: string
    readonly work: string
  },
) =>
  Effect.gen(function* judging() {
    const brain = yield* Brain
    const kind = [
      at.asked === null ? "" : `It hangs on their open item ${at.asked.id}: ${at.asked.title}.`,
      input.when === undefined ? "" : `It watches for: ${JSON.stringify(input.when)}.`,
      at.by === null ? "No time." : `Time: ${when(at.by)}, from its source: ${input.source ?? ""}.`,
      input.otherwise === undefined ? "" : `Otherwise: ${input.otherwise}`,
    ]
      .filter((l) => l !== "")
      .join("\n")
    const lately = yield* brain.read(waitContextRead, at.space, input.what)
    const jobs = input.when !== undefined && (yield* brain.read(ownJobsRead, at.space, input.when))
    const read = {
      context: [
        `It's now ${when(Date.now())}.`,
        `Their open items: ${lately.open}`,
        `Said here lately:\n${lately.said || "nothing"}`,
      ].join("\n\n"),
      preferences: lately.preferences,
    }
    return yield* gate("expect", {
      key: at.key,
      space: at.space,
      bypass: input.bypass,
      work: at.work,
      text: `${input.what}\n${kind}`,
      own: [input.what, input.otherwise ?? ""],
      context: read.context,
      preferences: read.preferences,
      // No time is invented without one; one hanging on their item waits on them rightly, and only
      // their answer settles it (hangsOn found it open). A job of mine runs to its end by itself:
      // Dec 26, watches on test runs' and builds' ends were sent back as waiting on the user, about
      // 30 a day, for what they'd do after. One set as a watch may look for something they do, so it's still asked.
      without: [
        ...(at.by === null ? ["invented", "scriptable"] : []),
        ...(at.asked === null ? [] : ["user", "now"]),
        ...(jobs ? ["user"] : []),
      ],
    })
  }).pipe(Effect.orElseSucceed(() => UNGATED))

/**
 * The open item a wait hangs on, or null for none; the watch it keeps, which must find nothing yet.
 */
const hangsOn = (input: ExpectInput, after: number) =>
  Effect.gen(function* hanging() {
    const brain = yield* Brain
    const asked = input.item === undefined ? null : yield* brain.read(itemRead, input.item)
    if (input.item !== undefined && asked?.status !== "open") {
      return yield* new Rejected({
        reason: `${input.item} isn't open in their queue: give an open item's id`,
        check: true,
      })
    }
    const watch = watchOf(input)
    for (const [name, q] of [
      ["when", watch],
      ["check", input.check],
    ] as const) {
      const wrong = q === undefined ? null : unconditioned(q)
      if (wrong !== null) {
        return yield* new Rejected({ reason: `${name}: ${wrong}`, check: true })
      }
    }
    const already = watch === undefined ? null : yield* brain.query(scoped(watch, after))
    if (already !== null && already.rows.length > 0) {
      return yield* new Rejected({
        reason: `when finds ${brief(already)} already: it's happened, so act on it now.`,
        check: true,
      })
    }
    return { asked, watch }
  })

/** The id of one set with no id of its own: the same `what` again moves it. */
const idFor = (space: string, what: string) => `x-${short(`${space}\n${what}`)}`

/** The open ones a drop that named none may have meant: this work's, else its space's. */
const openHereRead = defineRead(
  "autonomy/app/open-here",
  (db, space: string, thread: string | null) => {
    const here = openExpectations(db, [space])
    const own = here.filter((x) => x.thread === thread)
    return (own.length > 0 ? own : here).map((x) => x.id)
  },
)

const expectationRead = defineRead("autonomy/app/expectation", (db, id: string) =>
  getExpectation(db, id),
)

const dropping = (named: Dropping, given: SpaceId | undefined) =>
  Effect.gen(function* cancelling() {
    const brain = yield* Brain
    const space = yield* spaceId(given)
    const id = named.id ?? idFor(space, named.what ?? "")
    if ((yield* brain.read(expectationRead, id)) === null) {
      const open = yield* brain.read(openHereRead, space, (yield* Caller).thread)
      const more = open.length > 10 ? `, and ${open.length - 10} more` : ""
      return yield* new Rejected({
        reason: `No expectation ${named.id ?? `was set in ${space} with that what`}. ${
          open.length === 0
            ? `None is open in ${space}.`
            : `Open in ${space}: ${open.slice(0, 10).join(", ")}${more}. Give one's id with drop: true.`
        }`,
        check: true,
      })
    }
    yield* brain.dispatch({
      id: crypto.randomUUID(),
      type: DropExpectation.type,
      source: "agent",
      payload: { id },
    })
    return { id, dropped: true }
  })

const settingOne = (input: ExpectInput) =>
  Effect.gen(function* expecting() {
    const brain = yield* Brain
    const space = yield* spaceId(input.space)
    const id = input.id ?? idFor(space, input.what)
    const by = timeFor(input, Date.now())
    if (by instanceof Error) {
      return yield* new Rejected({ reason: by.message, check: true })
    }
    const thread = yield* callerOf("autonomy_expect", gave("what", input.what))
    const work = thread ?? space
    const bypass = bypassOf(input.bypass)
    const loose = yield* unlessBypassed(unanchored(input), bypass, {
      check: "expect",
      objections: ["unanchored"],
      work,
      space,
    })
    if (loose !== null) {
      return yield* new Rejected({ reason: `${loose} ${BYPASS}`, check: true })
    }
    const warning = yield* unlessBypassed(yield* queryWarning([input.when, input.check]), bypass, {
      check: "expect",
      objections: ["names"],
      work,
      space,
    })
    if (warning !== null) {
      return { warning }
    }
    const after = yield* brain.read(headRead)
    const { asked, watch } = yield* hangsOn(input, after)
    // A check is said back as it stands.
    const checked =
      input.check === undefined ? null : yield* brain.query(scoped(input.check, after))
    const verdict = yield* judgeWait(input, {
      space,
      by,
      asked,
      key: `expect:${work}`,
      work,
    })
    if (!verdict.pass) {
      return yield* new Rejected({
        reason: `Before this is set: ${verdict.reasons.join(" ")} ${BYPASS}`,
        check: true,
      })
    }
    yield* brain.dispatch({
      id: crypto.randomUUID(),
      type: Expect.type,
      source: "agent",
      payload: {
        id,
        space,
        what: input.what,
        ...(by !== null && { by, source: (input.source ?? "").trim() }),
        otherwise: input.otherwise ?? "",
        ...(thread !== null && { thread }),
        ...(watch !== undefined && { when: watch }),
        ...(input.check !== undefined && { check: input.check }),
        ...(by !== null &&
          input.when === undefined &&
          input.check === undefined && { promise: true }),
      },
    })
    return {
      id,
      ...(by !== null && { by: new Date(by).toISOString() }),
      ...(checked !== null && { checkNow: brief(checked) }),
    }
  })

const expect = tool(
  "expect",
  {
    closed: true,
    description: `X by T, else wake: one primitive for scheduled work, watches and confirmations, judged against the brain. The work that sets it is what it wakes. Each needs what brings it back: a when, the item it hangs on, or a real time.
- when: a query (as brain_query takes) that finds nothing until it happens: a print done, a reply landing, a page changing. The moment it finds something, you're woken to do \`what\`, and again with anything more it finds after. Use it instead of waiting or polling in a turn: set it and end your turn. It has no time: it waits until it fires or its work is dropped. On the log it looks only at events after now, and stays open after it wakes you: each new event it matches wakes you again, until you drop it or its check holds. It wakes only for what's new: a record that only says something changed (read, delivered, edited) doesn't wake you unless the watch names one of its facts (payload.data.facts.…) or its entity. One that wakes you 3 times in a row with nothing done is closed. On any other source (a work's status, an item) it's met once the turn it woke is over.
- item: the open item in the user's queue it waits on. You're woken to do \`what\` when they answer it; no time.
- by, with source: a real time (epoch ms, an ISO time with its offset, or a duration like "90m", "2h", "3d") and where it comes from (a date someone gave, an ETA, a schedule, a print's end). Never a guess.
- check: a query that finds rows once it held. Run at by: holding, done; not, you wake with \`otherwise\`, and it's checked again after: still nothing is a surprise. With a when on the log, what shows it's all over: once it holds after a wake, the watch is met.
- by alone schedules what to do at that time.
Setting the same \`what\` again, or giving one's \`id\` (as listed), moves it; {id, drop: true} cancels one, with nothing else.`,
    input: ExpectGiven,
  },
  (given) =>
    Effect.gen(function* reading() {
      const read = readExpect(given)
      if (read instanceof Error) {
        return yield* new Rejected({ reason: read.message, check: true })
      }
      return "drop" in read ? yield* dropping(read.drop, given.space) : yield* settingOne(read.set)
    }),
)

export const expectTool = readingQueries(expect, ["when", "check"])

// Under the agent's own limits on a call: 5 min silent ends it (Claude Code's idle limit), so a
// wait answers before. What takes longer is an expect, not a wait (Nov 2026: waits of up to 20 min
// were cut by the client at 60 s, 64% of them).
const WAIT_MINUTES = 2
const WAIT_MAX = 4

/**
 * What a wait that names nothing is told. Those read (Dec 24) meant their own background command or
 * agent, or a file one was writing: the first two come back by themselves, a file takes a script.
 */
const WAIT_FOR = `Say what to wait for, minutes alone is no wait: id (an expectation's or an action item's) or query, such as {"query":{"from":"events","where":[{"field":"type","value":"script.ended"},{"field":"payload.script","value":"<name>"}]},"minutes":${WAIT_MAX}}. Your own background command or agent needs no wait: go on with other work, or end your turn, and its end brings you back. A file, a port or a page: a script (scripts_set) that ends when it's there, then expect on its script.ended.`

export const waitTool = tool(
  "wait",
  {
    description: `Only for what comes out within ${WAIT_MAX} minutes, while you hold this turn. Give id or query, never minutes alone: an expectation (its id) wakes or closes, an action item (its id) closes, or a query (as brain_query takes; on the log, only events after now count) finds rows. Gives way when the user speaks. minutes: default ${WAIT_MINUTES}, at most ${WAIT_MAX}; past it, it answers timeout. Your own background command or agent needs no wait: its end brings you back. For anything longer or unsure (a task, a build, a reply, a print), don't wait: set expect with when and end your turn; you're woken when it comes.`,
    readOnly: true,
    input: Schema.Struct({
      id: Schema.optionalKey(
        Schema.String.annotate({
          description: "An expectation's or an action item's. This or query is needed.",
        }),
      ),
      query: Schema.optionalKey(
        Query.annotate({ description: "What to find, as brain_query takes it. This or id." }),
      ),
      minutes: Schema.optionalKey(
        Schema.Finite.annotate({ description: "How long at most, with id or query." }),
      ),
    }),
  },
  (input) =>
    Effect.gen(function* waiting() {
      const brain = yield* Brain
      const started = Date.now()
      const after = yield* brain.read(headRead)
      const target = yield* brain.read(waitTargetRead, input.id)
      let q: Query
      if (input.query !== undefined) {
        const wrong = unconditioned(input.query)
        if (wrong !== null) {
          return yield* new Rejected({ reason: `query: ${wrong}`, check: true })
        }
        q = scoped(input.query, after)
      } else if (target === "expectation") {
        q = {
          from: "expectations",
          where: [{ field: "id", op: "==", value: input.id }],
          fields: ["id", "status", "woke_at", "closed_at"],
        }
      } else if (target === "item") {
        q = { from: "items", where: [{ field: "id", op: "==", value: input.id }] }
      } else {
        return yield* new Rejected({
          reason: input.id === undefined ? WAIT_FOR : `No expectation or item ${input.id}`,
          check: true,
        })
      }
      const out = (found: Found) => {
        const [row] = found.rows
        if (target === "expectation") {
          return row !== undefined && (row.status !== "open" || row.woke_at !== null)
        }
        if (target === "item") {
          return row !== undefined && row.status !== "open"
        }
        return found.rows.length > 0
      }
      const thread = yield* callerOf(
        "autonomy_wait",
        (given) =>
          JSON.stringify(field(given, "id") ?? field(given, "query")) ===
          JSON.stringify(input.id ?? input.query),
      )
      const space = thread === null ? null : spaceOfThread(thread)
      const came = brain.live(q, 500).pipe(
        Stream.filter(out),
        Stream.take(1),
        Stream.runHead,
        Effect.map((found) => ({ ended: "found", rows: Option.getOrNull(found)?.rows ?? [] })),
      )
      const spoke = brain.changes(after).pipe(
        Stream.filter(
          (e) =>
            space !== null &&
            e.type === "message.posted" &&
            e.source !== "agent" &&
            field(e.payload, "space") === space,
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.as({ ended: "user spoke", rows: [] }),
      )
      const minutes = Math.min(Math.max(0.1, input.minutes ?? WAIT_MINUTES), WAIT_MAX)
      const result = yield* Effect.raceFirst(came, spoke).pipe(
        Effect.timeoutOption(`${Math.round(minutes * 60_000)} millis`),
      )
      const waited = Math.round((Date.now() - started) / 1000)
      return Option.match(result, {
        onNone: () => ({
          ended: "timeout",
          rows: [],
          waitedS: waited,
          next: `Nothing in ${minutes} min. Don't wait again: set expect with when (this query, or the id's) and end your turn.`,
        }),
        onSome: (r) => ({ ...r, waitedS: waited }),
      })
    }),
)

const surpriseTool = tool(
  "surprise",
  {
    closed: true,
    description:
      "Note what didn't go as expected so it isn't lost: two senses that disagree (disagree), something a space needed that no sense gives you (blind), something that stopped (stopped). The same id again only counts it. dismiss: true with its id and why takes down one that doesn't matter. Trouble in Switch (an id starting stopped:, crashing:, failing:, quiet:, calls:, link: or push:) is never dismissed: it closes itself once it works again; fix it, fix its source if it doesn't matter, or put one ask in the user's queue if only they can.",
    input: Schema.Struct({
      id: Schema.String,
      space: Schema.optionalKey(SpaceId),
      kind: Schema.optionalKey(Schema.Literals(["disagree", "blind", "stopped", "other"])),
      text: Schema.optionalKey(Schema.String),
      dismiss: Schema.optionalKey(Schema.Boolean),
      /** With dismiss: why it doesn't matter. */
      why: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* surprising() {
      const brain = yield* Brain
      if (input.dismiss === true) {
        if (isTrouble(input.id)) {
          return yield* new Rejected({ reason: TROUBLE_STAYS, check: true })
        }
        const why = (input.why ?? input.text ?? "").trim()
        if (why === "") {
          return yield* new Rejected({ reason: "Say why it doesn't matter (why)", check: true })
        }
        yield* brain.dispatch({
          id: crypto.randomUUID(),
          type: DismissSurprise.type,
          source: "agent",
          payload: { id: input.id, why },
        })
        return { id: input.id, dismissed: true }
      }
      const space = yield* spaceId(input.space)
      yield* raise({
        id: input.id,
        space,
        kind: input.kind ?? "other",
        text: input.text ?? input.id,
      })
      return { id: input.id }
    }),
)

const ITEM_KIND = Schema.Literals(["task", "question", "approval"])

const itemInput = Schema.Struct({
  space: SpaceId,
  title: Schema.optionalKey(Schema.String),
  /** What's prepared, and the one thing left to them. */
  body: Schema.optionalKey(Schema.String),
  /** A provider approval receipt: pass result.ask intact, preserving its Gmail draft and actions. */
  ask: Schema.optionalKey(PreparedAsk),
  links: Schema.optionalKey(Schema.Array(ItemLink)),
  kind: Schema.optionalKey(ITEM_KIND),
  options: Schema.optionalKey(Schema.Array(Schema.String)),
  drafts: Schema.optionalKey(Schema.Array(Draft)),
  /** Files on the card: each a `path` on this machine (stored for every device), a `blob` already stored, or an https `url`. */
  attachments: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ...Attachment.fields,
        type: Schema.optionalKey(Schema.String),
        path: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  /** Widgets on the card, as show_widget takes one: an app's by name, or one made; `option` with that option. */
  widgets: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ ...WidgetGiven.fields, option: Schema.optionalKey(Schema.Finite) }),
    ),
  ),
  /** What Approve runs: a tool by its name as listed to you (app_tool, like browser_act; `app` only for an existing item's call) and its args; `{{draft:name}}` in a string arg is that draft as approved. */
  send: Schema.optionalKey(
    Schema.Struct({
      app: Schema.optionalKey(Schema.String),
      tool: Schema.String,
      args: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
  resolve_when: Schema.optionalKey(Schema.String),
  /** A command that succeeds once their step is done: run until it does, which closes the item. */
  check: Schema.optionalKey(ItemCheck),
  notify: Schema.optionalKey(Schema.Boolean),
  /** A live view on the card: the app whose screen it shows, and its session. */
  portal: Schema.optionalKey(Portal),
  /** A shell command it asks them to run, and its folder: the card opens it in a terminal. */
  command: Schema.optionalKey(ItemCommand),
  /** A deadline close by: the notification breaks through Focus. */
  urgent: Schema.optionalKey(Schema.Boolean),
  /** An open item's id: revise it in place. */
  id: Schema.optionalKey(Schema.String),
  /** With `id`: out of their queue while you rework it. */
  revising: Schema.optionalKey(Schema.Boolean),
  /** Why a check that refused it is wrong this time (brain's bypass.ts). */
  bypass: Bypass,
})
type GivenFile = NonNullable<typeof itemInput.Type.attachments>[number]

/** What a link's file may be, fetched to keep. */
const FETCHED_MAX = 100_000_000

/**
 * A file at a link, kept as a blob so every device draws it as a chat draws its files; null for a
 * page (it stays a link), or one that can't be had.
 */
const fetchedFile = (blobs: BlobsShape, url: string, type: string) =>
  Effect.gen(function* fetching() {
    if (type === "text/html") {
      return null
    }
    const got = yield* Effect.tryPromise(
      async () => await fetch(url, { signal: AbortSignal.timeout(20_000), redirect: "follow" }),
    ).pipe(Effect.orElseSucceed(() => null))
    const said = got?.headers.get("content-type")?.split(";")[0]?.trim() ?? ""
    const size = Number(got?.headers.get("content-length") ?? 0)
    if (
      got === null ||
      !got.ok ||
      got.body === null ||
      said === "text/html" ||
      size > FETCHED_MAX
    ) {
      return null
    }
    const stored = yield* blobs.put(got.body).pipe(Effect.orElseSucceed(() => null))
    return stored === null ? null : { ...stored, type: typeOf("", type === "" ? said : type) }
  })

/**
 * Its files as every device fetches them: a path here is stored as a blob, a blob must be in the
 * store, and a `url`'s file is fetched and stored (a page stays a link). A path that's only on this
 * machine never reaches a client.
 */
const storedFiles = (given: readonly GivenFile[]) =>
  Effect.gen(function* storing() {
    const blobs = yield* turnBlobs((yield* Caller).thread)
    const out: Attachment[] = []
    for (const { path: at, ...a } of given) {
      const local = at ?? (a.url !== undefined && !/^https?:\/\//u.test(a.url) ? a.url : undefined)
      // The type given, else the path's extension, else the name's: a display name ("B: Waypoint")
      // often has none, and the file's own is what it is.
      const type = typeOf(a.name, typeOf(local ?? "", a.type ?? ""))
      if (local !== undefined) {
        const file = local.replace(/^file:\/\//u, "")
        const stored = yield* blobs
          .putFile(file)
          .pipe(Effect.mapError((reason) => new Error(reason)))
        out.push({
          name: a.name || safeName(file),
          type,
          size: stored.size,
          blob: stored.hash,
          ...(a.option !== undefined && { option: a.option }),
        })
      } else if (a.blob === undefined) {
        const named = typeOf(a.name, a.type ?? "")
        const fetched =
          a.url === undefined
            ? null
            : yield* fetchedFile(blobs, a.url, named === "application/octet-stream" ? "" : named)
        out.push(
          fetched === null
            ? { ...a, type }
            : {
                name: a.name,
                type: fetched.type,
                size: fetched.size,
                blob: fetched.hash,
                ...(a.option !== undefined && { option: a.option }),
              },
        )
      } else {
        const hash = hashOf(a.blob)
        if (hash === null || (yield* blobs.path(hash)) === null) {
          return yield* new Rejected({
            reason: `No blob ${a.blob} (${a.name}) in this core's store: give the file's path instead`,
            check: true,
          })
        }
        out.push({ ...a, type, blob: hash })
      }
    }
    return out
  })

const normalizeItem = (input: typeof itemInput.Type) => {
  const prepared = input.ask ? preparedFields(input.ask) : undefined
  const title = input.title ?? prepared?.title
  const body = input.body ?? prepared?.body
  if (title === undefined || body === undefined) {
    throw new Error("Give title and body, or the provider's ask receipt")
  }
  return { ...prepared, ...input, title, body }
}
type ItemInput = Omit<ReturnType<typeof normalizeItem>, "attachments" | "widgets"> & {
  readonly attachments?: readonly Attachment[]
  readonly widgets?: readonly ItemWidget[]
}

/** Its input as given, with its files stored and its widgets kept. */
const withFiles = (raw: typeof itemInput.Type) =>
  Effect.gen(function* storingFiles() {
    const { attachments, widgets, send, ...rest } = yield* Effect.try({
      try: () => normalizeItem(raw),
      catch: (e) =>
        new Rejected({ reason: e instanceof Error ? e.message : String(e), check: true }),
    })
    // What Approve will call, as the gateway lists it now: one that calls nothing is refused here.
    const at = Option.match(yield* Effect.serviceOption(Abilities), {
      onNone: () => null,
      onSome: (a) => a.at(),
    })
    const call =
      send &&
      (yield* Effect.try({
        try: () => itemCall(send, at),
        catch: (e) =>
          new Rejected({ reason: e instanceof Error ? e.message : String(e), check: true }),
      }))
    const input: ItemInput = {
      ...rest,
      ...(call && { send: call }),
      ...(attachments && { attachments: yield* storedFiles(attachments) }),
      ...(widgets && { widgets: yield* (yield* ItemWidgets).kept(widgets) }),
    }
    return input
  })

const UNGATED = { pass: true, reasons: [], withheld: false, bypassed: false, decision: "" }

/** Its buttons as its card draws them, for the gate: what Approve runs, then each link. */
const buttonsOf = (input: ItemInput) => [
  ...(input.kind === "approval"
    ? [
        `Approve runs: ${input.send === undefined ? "nothing" : [input.send.app, input.send.tool].filter((x) => x !== undefined).join("_")}`,
      ]
    : []),
  ...(input.links ?? []).map((l) => `Button "${l.label}": opens ${l.url}`),
]

/** It closes itself: a query or a check, given or kept from what it revises (kernels/gates.rs:583-585). */
const selfClosing = (input: ItemInput, was: ItemFields | null) =>
  Boolean(input.resolve_when ?? input.check ?? was?.resolveWhen ?? was?.check)

/** What the card says in the agent's words: read for em dashes apart (gate.ts). */
const ownWords = (input: ItemInput) => [
  input.title,
  input.body,
  ...(input.options ?? []),
  ...(input.drafts ?? []).flatMap((d) => [d.label, d.text]),
  ...(input.links ?? []).map((l) => l.label),
]

/** What's on the card: the input's, else what `was` held. */
const contentOf = (input: ItemInput, was: ItemFields | null) => {
  const options = input.options ?? was?.options
  // A draft revised keeps where it also lives (its email draft), when the revision doesn't say.
  const drafts =
    input.drafts?.map((d) => {
      const copy = d.copy ?? was?.drafts?.find((w) => w.name === d.name)?.copy
      return copy ? { ...d, copy } : d
    }) ?? was?.drafts
  const attachments = (input.attachments ?? was?.attachments)?.map((a) => {
    if (a.blob === undefined) {
      return a
    }
    const blob = hashOf(a.blob)
    if (blob === null) {
      throw new Error(`Invalid attachment blob: ${a.name}`)
    }
    return { ...a, blob }
  })
  const links = input.links ?? was?.links
  const widgets = input.widgets ?? was?.widgets
  return {
    ...(options && { options }),
    ...(drafts && { drafts }),
    ...(attachments && { attachments }),
    ...(widgets && { widgets }),
    ...(links && { links }),
  }
}

/** How it closes itself, if it does: the input's, else what `was` held. */
const closingOf = (input: ItemInput, was: ItemFields | null) => {
  const resolveWhen = input.resolve_when ?? was?.resolveWhen
  const check = input.check ?? was?.check
  return {
    ...(resolveWhen !== undefined && { resolveWhen }),
    ...(check && { check }),
  }
}

/** What it does and how it closes: the input's, else what `was` held. */
const controlOf = (input: ItemInput, was: ItemFields | null) => {
  const send = input.send ? itemCall(input.send) : was?.send
  const notify = input.notify ?? was?.notify
  const portal = input.portal ?? was?.portal
  const command = input.command ?? was?.command
  return {
    ...(was?.action && { action: was.action }),
    ...(was?.completion && { completion: was.completion }),
    ...((input.urgent ?? was?.urgent) === true && { urgent: true }),
    ...(send && { send }),
    ...closingOf(input, was),
    ...(notify !== undefined && { notify }),
    ...(portal && { portal }),
    ...(command && { command }),
  }
}

const kindOf = (
  input: ItemInput,
  content: ReturnType<typeof contentOf>,
  control: ReturnType<typeof controlOf>,
  was: ItemFields | null,
) => {
  if (input.kind) {
    return input.kind
  }
  if (control.send || content.drafts) {
    return "approval"
  }
  if (content.options && content.options.length > 0) {
    return "question"
  }
  return was?.kind ?? "task"
}

/** The fields an item's tool input gives, with what it leaves out kept from `was`. */
const fieldsFrom = (
  input: ItemInput,
  space: SpaceId,
  was: ItemFields | null,
): Omit<ItemFields, "id" | "decision"> => {
  const content = contentOf(input, was)
  const control = controlOf(input, was)
  return {
    space,
    title: input.title,
    body: input.body,
    kind: kindOf(input, content, control, was),
    ...content,
    ...control,
  }
}

/** An open item out of their queue while the work that marks it reworks it; a revise puts it back. */
const markRevising = (id: string | undefined) =>
  Effect.gen(function* marking() {
    if (id === undefined) {
      return yield* new Rejected({ reason: "Give the open item's id", check: true })
    }
    const brain = yield* Brain
    const was = yield* brain.read(itemRead, id)
    if (was?.status !== "open") {
      return yield* new Rejected({
        reason: was ? `${id} is ${was.status} already` : `No item ${id}`,
        check: true,
      })
    }
    const thread = yield* callerOf("autonomy_action_item", gave("id", id))
    yield* brain.dispatch({
      id: crypto.randomUUID(),
      type: ReviseItem.type,
      source: "agent",
      payload: { ...fieldsOf(was), revising: thread ? { thread } : {} },
    })
    return { revising: true, id: was.id, link: itemLink(was.id) }
  })

/**
 * What of the user's own words in its drafts a revision would lose, as a warning; null when none.
 * Each copied draft (an email draft he may have edited there) is read first.
 */
const dropsTheirs = (id: string, { drafts }: ItemInput) =>
  Effect.gen(function* checking() {
    if (drafts === undefined) {
      return null
    }
    const copies = yield* DraftCopies
    yield* copies.sync(id)
    const now = yield* (yield* Brain).read(itemRead, id)
    const gone = drafts.flatMap((d) => {
      const e = now?.edits[d.name]
      const lines = e ? lost(e, d.text) : []
      return lines.length === 0 ? [] : [`${d.name}: ${lines.map((l) => `“${l}”`).join(", ")}`]
    })
    return gone.length === 0
      ? null
      : `Not revised: it drops what the user wrote in its drafts (${gone.join("; ")}). Keep it. ${BYPASS}`
  })

/** It asks the user for a one-time code. */
const asksForCode = (asked: string) =>
  /\b(?:one[ -]?time|verification|authentication|sign[ -]?in|security)\s+(?:code|password)\b/iu.test(
    asked,
  ) && /\b(?:reply|paste|provide|send|enter)\b/iu.test(asked)

/** The model field for what the calling work writes: the model it runs on, else what was there. */
const modelField = (thread: ThreadId | null, was?: ModelTag) =>
  Effect.gen(function* reading() {
    const brain = yield* Brain
    const model = thread === null ? null : yield* brain.read(modelOfThreadRead, thread)
    const by = model ?? was
    return by === undefined ? {} : { model: by }
  })

/** Why an item that asks the user for a one-time code is refused, or null. */
const codeRefusal = (asked: string) =>
  asksForCode(asked)
    ? `A one-time code is yours to get: read it from the user's email or texts, and give it to the browser's sign_in as otp. Never ask them for one. ${BYPASS}`
    : null

/** A check runs on a Mac Switch knows, until it succeeds (core's item-checks.ts). */
const checkRuns = (check: ItemInput["check"]) =>
  Effect.gen(function* checking() {
    const known = check?.machine === undefined ? [] : yield* (yield* Brain).read(machineNamesRead)
    if (check?.run.trim() === "") {
      yield* new Rejected({ reason: "check.run has to be a command", check: true })
    }
    if (check?.machine !== undefined && !known.includes(check.machine)) {
      yield* new Rejected({
        reason: `No machine ${check.machine}: ${known.join(", ")}`,
        check: true,
      })
    }
  })

/** A new item, or a revision of an open one, through the gate. */
const propose = (raw: typeof itemInput.Type) =>
  Effect.gen(function* proposing() {
    const input = yield* withFiles(raw)
    const brain = yield* Brain
    const space = yield* spaceId(input.space)
    const asked = [input.title, input.body].join("\n")
    const bypass = bypassOf(input.bypass)
    // Its key is the asking work (kernels/gates.rs:648).
    const asker = yield* callerOf("autonomy_action_item", gave("title", input.title))
    const work = asker ?? "nowhere"
    const code = yield* unlessBypassed(codeRefusal(asked), bypass, {
      check: "item",
      objections: ["code"],
      work,
      space,
    })
    if (code !== null) {
      return yield* new Rejected({ reason: code, check: true })
    }
    // A check that can't run would never close it; one that already finds something closes it at once (sb/mcp.rs `ask`).
    const check = input.resolve_when
    if (check !== undefined) {
      const zone = Temporal.Now.timeZoneId()
      const found = yield* brain.read(resolveFindsRead, check, zone)
      if ("error" in found) {
        return yield* new Rejected({
          reason: `resolve_when has to be a query that runs: ${found.error}`,
          check: true,
        })
      }
      if (found.row !== null) {
        return yield* new Rejected({
          reason: `resolve_when already finds ${found.row}, so the item would close at once: it should find something only once they've done it`,
          check: true,
        })
      }
    }
    yield* checkRuns(input.check)
    const { open, expected, given, preferences } = yield* brain.read(
      proposeRead,
      space,
      input.id,
      asked,
    )
    if (input.id !== undefined && given?.status !== "open") {
      return yield* new Rejected({
        reason: given ? `${input.id} is ${given.status} already` : `No item ${input.id}`,
        check: true,
      })
    }
    const others = open.filter((i) => i.id !== input.id)
    const context = [
      // What this revises isn't asked twice (Switchboard's gate left the card it replaces out).
      `Their open items: ${others.length === 0 ? "none" : others.map((i) => `${i.title} (${i.space})`).join("; ")}`,
      expected.length === 0
        ? ""
        : `Open expectations here: ${expected.map((x) => x.what).join("; ")}`,
      given ? `This revises the open item "${given.title}".` : "",
    ]
      .filter((s) => s !== "")
      .join("\n")
    const drafted = (input.drafts ?? []).map((d) => `${d.label}: ${d.text}`).join("\n")
    // A gate that can't be asked lets it through: it never stalls work (Switchboard's sb mcp.rs).
    const verdict = yield* gate("item", {
      key: `item:${work}`,
      space,
      bypass: input.bypass,
      work,
      text: [
        input.title,
        input.body,
        ...(input.options ?? []),
        drafted,
        ...buttonsOf(input),
        selfClosing(input, given) ? "It closes itself once my senses see it done." : "",
      ]
        .filter((s) => s !== "")
        .join("\n"),
      context,
      preferences,
      own: ownWords(input),
    }).pipe(Effect.orElseSucceed(() => UNGATED))
    if (!verdict.pass) {
      return { opened: false, why: `${verdict.reasons.join(" ")} ${BYPASS}` }
    }
    // One that means the same as an open item went back from the gate's "waiting" (kernels/builtin.rs:158-162):
    // the agent follows that item, so both spaces hear its answer. Only an item given by id is revised.
    const was = given
    if (was) {
      const warning = yield* unlessBypassed(yield* dropsTheirs(was.id, input), bypass, {
        check: "item",
        objections: ["drafts"],
        work,
        space,
      })
      if (warning !== null) {
        return { warning }
      }
      const before = fieldsOf(was)
      const revised = {
        id: was.id,
        decision: verdict.decision,
        ...fieldsFrom(input, space, before),
        ...(yield* modelField(asker, before.model)),
      } satisfies typeof ReviseItem.payload.Type
      yield* brain.dispatch({
        id: crypto.randomUUID(),
        type: ReviseItem.type,
        source: "agent",
        payload: revised,
      })
      return { revised: true, id: was.id, link: itemLink(was.id), objections: verdict.reasons }
    }
    const id = ItemId.make(`i-${short(`${space}\n${input.title}\n${String(Date.now())}`)}`)
    const model = yield* modelField(asker)
    yield* brain.dispatch({
      id: crypto.randomUUID(),
      type: OpenItem.type,
      source: "agent",
      payload: {
        id,
        decision: verdict.decision,
        ...fieldsFrom(input, space, null),
        ...(input.urgent === true && { urgent: true }),
        ...model,
      } satisfies typeof OpenItem.payload.Type,
    })
    return { opened: true, id, link: itemLink(id), objections: verdict.reasons }
  })

const item = tool(
  "action_item",
  {
    closed: true,
    description:
      "Put something in the user's queue: only what needs them, after you've taken it as far as you can without them. " +
      "kind: task (Done), question (options as keys and/or a typed answer), approval (Approve runs `send`, the committal call: `tool` by its name as listed to you, like browser_act, no `app`; with `drafts` as they left them; put every message you'd send for them in drafts and `{{draft:name}}` in send's args). " +
      'For an approval receipt an extension tool returns (its result.ask), pass it entire in `ask`; do not rebuild it or create another draft. links: navigation buttons. attachments: files on the card (pictures, video, sound, 3D models, anything), each its `path` on this machine or an https `url` (stored so every device opens it) and name. widgets: live widgets on the card, drawn as in chat, each as show_widget takes one: an app\'s (`app`, `name`, `input`), one you made before (`app` `brain`, its `name`), or a new one in Jot (`title`, `jot` and `data`): a chart, a table, a grid of widgets. `option` on a file or a widget puts it with that option. When it leaves them a step outside Switch (a setting, an approval elsewhere, a sign-in, a payment, something by hand) that a command or a record can see done, give it a way to close itself, so they never tap Done just to tell you: check, a sh command that succeeds once it\'s done (`ssh -o BatchMode=yes -o ConnectTimeout=10 user@host true`), run every 10 s on `machine` (the core\'s own by default) until it does; or resolve_when, a query that finds something once they\'ve done it (entities | where id == "device:studio" and facts.accessibility == true). The item then closes itself and you hear about it. Either must not hold yet when you ask. notify: false for no notification. portal: a live view of the Mac an app runs on, about one of its sessions ({"app": "<app>", "session": "<session>"}), which the user drives from the card; `url` in it is the address that starts its page over when it has timed out, if nothing you filled in would be lost; the app\'s own instructions say when. ' +
      "command: whenever it asks them to run something in a terminal, the shell line as {run, cwd?} (cwd its folder, ~ for home), not in the body: the card shows it and opens it in a terminal on the Mac they're at, typed and waiting for their ↵; give it a check too when its effect can be seen. " +
      "Give `id` to revise an open item in place. " +
      "One answered anywhere (on the card, in chat, elsewhere) or moot leaves their queue: close it (close_item), never revise it to say so. " +
      "A revision that drops words the user wrote in its drafts comes back listing them. " +
      "Take an item out of their queue while you rework it (`id` and `revising: true`), and put it back when it's ready: revise it. " +
      "`urgent` only when a deadline is close: it breaks through Focus. When they answer, do or dismiss it, this space wakes with how. The gate may send it back with what to do first.",
    input: itemInput,
  },
  (raw) =>
    Effect.gen(function* acting() {
      if (raw.revising === true) {
        return yield* markRevising(raw.id)
      }
      return yield* propose(raw)
    }),
)

const closingRead = defineRead(
  "autonomy/closing",
  (db, thread: string, target: ActionItem, text: string, now: number) => {
    const { turn } = placeOf(db, thread)
    const rules = rulesFor(db, target.space, text, 4)
    return {
      context: [
        closingRecord(db, target, text, now),
        `What this turn looked up:\n${(turn === null ? [] : lookedUp(db, turn).slice(-12)).join("\n") || "nothing"}`,
        `Rules of theirs that share words with it:\n${rules.map((r) => `- ${r.text}`).join("\n") || "none"}`,
      ].join("\n\n"),
    }
  },
)

const closeItem = tool(
  "close_item",
  {
    closed: true,
    description:
      "Take an item out of the user's queue yourself: done once it's done (you did it, or it no longer needs them), dismissed when it's moot. Say why.",
    input: Schema.Struct({
      id: ItemId,
      status: Schema.Literals(["done", "dismissed"]),
      why: Schema.String,
    }),
  },
  (input) =>
    Effect.gen(function* closing() {
      const brain = yield* Brain
      const thread = yield* callerOf("autonomy_close_item", gave("id", input.id))
      const target = yield* brain.read(itemRead, input.id)
      if (
        !target ||
        !thread ||
        !input.why.trim() ||
        (target.completion === "owner" && input.status === "done")
      ) {
        return yield* new Rejected({
          reason:
            "Check the target and give evidence. Owner completion requires extension verification.",
          check: true,
        })
      }
      if (target.status !== "open") {
        return { closed: input.id }
      }
      const text = `Close ${target.title} as ${input.status}: ${input.why}`
      const at = yield* brain.read(closingRead, thread, target, text, Date.now())
      const verdict = yield* gate("report", {
        key: `close:${input.id}`,
        work: thread,
        space: target.space,
        text,
        context: at.context,
        firm: true,
        without: ["hands"],
        also: [CLOSING],
      }).pipe(
        Effect.orElseSucceed(() => ({ pass: false, reasons: ["Closure review unavailable"] })),
      )
      if (!verdict.pass) {
        return yield* new Rejected({ reason: verdict.reasons.join(" "), check: true })
      }
      yield* brain.dispatch({
        id: crypto.randomUUID(),
        type: CloseItem.type,
        source: "agent",
        payload: { ...input, ...(thread !== null && { thread }) },
      })
      return { closed: input.id }
    }),
)

const followItem = tool(
  "follow_item",
  {
    closed: true,
    description:
      "Wait on an item already in their queue (one another space or an extension opened) rather than asking twice: when it closes, this space wakes with how. follow false stops waiting.",
    input: Schema.Struct({
      id: ItemId,
      space: SpaceId,
      follow: Schema.optionalKey(Schema.Boolean),
    }),
  },
  (input) =>
    Effect.gen(function* following() {
      const brain = yield* Brain
      const space = yield* spaceId(input.space)
      const follow = input.follow ?? true
      yield* brain.dispatch({
        id: crypto.randomUUID(),
        type: FollowItem.type,
        source: "agent",
        payload: { id: input.id, space, follow },
      })
      return { id: input.id, following: follow }
    }),
)

const rememberTool = tool(
  "remember",
  {
    closed: true,
    description:
      "Keep a lesson for good: a rule or preference of the user's, a lasting fact, a procedure that worked. It's merged with what's held and generalized, or dropped if it won't hold next time. When it corrects or updates a held memory (the user changed a fact or a rule it states), give id: that memory's id, and it's written there, the rest of it kept. When it's the user's own rule, give quote: their exact words, as they said them; they're kept with it, and the message they came from. After a mistake in a call (the user corrected what it did, or it failed) or a go-ahead for a kind of call, say in how which call (the tool, and words in its input): it's shown before the next such call runs.",
    input: Schema.Struct({
      space: SpaceId,
      lesson: Schema.String,
      id: Schema.optionalKey(Schema.String),
      why: Schema.optionalKey(Schema.String),
      how: Schema.optionalKey(Schema.String),
      quote: Schema.optionalKey(Schema.String),
      bypass: Bypass,
    }),
  },
  (input) =>
    Effect.gen(function* remembering() {
      const space = yield* spaceId(input.space)
      const thread = yield* callerOf("autonomy_remember", gave("lesson", input.lesson))
      return yield* remember({ ...input, space, thread, fromTurn: true })
    }),
)

const forgetTool = tool(
  "forget",
  {
    closed: true,
    description:
      "Forget held memories for good, by id: one the user said is wrong or gone, a rule about something that no longer exists. Each is marked forgotten and leaves your context; nothing it replaced comes back. Say why. To change what one says instead, use remember with its id.",
    input: Schema.Struct({
      ids: Schema.Array(Schema.String),
      why: Schema.String,
    }),
  },
  (input) =>
    Effect.gen(function* forgetting() {
      const brain = yield* Brain
      if (input.ids.length === 0 || !input.why.trim()) {
        return yield* new Rejected({ reason: "Give the memories' ids and why", check: true })
      }
      const forgotten: string[] = []
      const missing: string[] = []
      for (const id of new Set(input.ids)) {
        const done = yield* Effect.result(
          brain.dispatch({
            id: crypto.randomUUID(),
            type: ForgetMemory.type,
            source: "agent",
            payload: { id, restore: [] },
          }),
        )
        ;(done._tag === "Success" ? forgotten : missing).push(id)
      }
      return missing.length === 0 ? { forgotten } : { forgotten, not_live: missing }
    }),
)

/** A resource alarm as its wake rule keeps it, or null without a question or a line to cross. */
const alarmRule = (
  name: string,
  question: string,
  goal: string,
  alarm: Readonly<Record<string, unknown>>,
  from: string,
) =>
  question === "" ||
  (alarm.above === undefined && alarm.below === undefined && alarm.is === undefined)
    ? null
    : wakeRuleMemory({ name, question, goal, wakes: {}, at: null, alarm, from })

// docs.md "Being woken" (Switchboard's): the agent adds a kernel whose body is a turn, or a trigger,
// as data; here a wake rule the user's triage reads (rules.ts), global as kernels were.
const wakeRuleTool = tool(
  "wake_rule",
  {
    closed: true,
    description:
      "Be woken by what your senses record. Nothing they record starts a turn by itself: when something should (the user asks to be woken for it, new mail that needs them, a failed payment, an order), add a wake rule. `wakes` picks the records: `streams` and `kinds` as they're recorded (a record's `stream` and `kind`, like comms/gmail and observation); `match`: fields that must equal a value, by dotted path into the record (body.facts.inbox); `not_from`: sources it leaves out; `first`: only the first record about a thing counts, not the ones that say it changed; `batch_s`: how long a burst gathers, so it wakes one turn (default 120). A decision model reads each burst against `question` and lets through what's at least `at` likely (default 0.5) to be worth a turn; with `at` 0 every match wakes one, so keep that for what's rare. `trigger: true` makes it rules alone, no model, for what's rule-tight (a DM from someone else, an order paid): `unless` names fields that rule a record out, and a burst gathers 60 s by default. What it lets through starts a turn in the space the record belongs to, for `goal`. `alarm` in the place of `wakes` makes it a resource alarm on machines' vitals, rules alone: `on` a field of a reading (diskFreeGb, swapGb, swapGrowthGbPerHour, pressure, load5, or one over another, load5/cores), `above` or `below` a number or `is` some words, `clear` where it's over (a number, or words), `forMinutes` how long it stays past the line before it rings (left out, the first reading rings), `by` memory or cpu for whose processes are heaviest. It rings once an episode, on each machine, and wakes the work whose processes are heaviest there, else Home, with the numbers and those processes. The same name again changes it; `retired: true` ends it. Give quote: the user's exact words, when it rests on them.",
    input: Schema.Struct({
      space: SpaceId,
      name: Schema.String,
      question: Schema.optionalKey(Schema.String),
      wakes: Schema.optionalKey(
        Schema.Struct({
          streams: Schema.Array(Schema.String),
          kinds: Schema.optionalKey(Schema.Array(Schema.String)),
          match: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
          not_from: Schema.optionalKey(Schema.Array(Schema.String)),
          first: Schema.optionalKey(Schema.Boolean),
          batch_s: Schema.optionalKey(Schema.Number),
          at: Schema.optionalKey(Schema.Number),
        }),
      ),
      trigger: Schema.optionalKey(Schema.Boolean),
      unless: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
      alarm: Schema.optionalKey(
        Schema.Struct({
          on: Schema.String,
          above: Schema.optionalKey(Schema.Number),
          below: Schema.optionalKey(Schema.Number),
          is: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
          clear: Schema.optionalKey(
            Schema.Union([Schema.Number, Schema.String, Schema.Array(Schema.String)]),
          ),
          forMinutes: Schema.optionalKey(Schema.Number),
          by: Schema.optionalKey(Schema.Literals(["memory", "cpu"])),
        }),
      ),
      goal: Schema.optionalKey(Schema.String),
      retired: Schema.optionalKey(Schema.Boolean),
      quote: Schema.optionalKey(Schema.String),
      bypass: Bypass,
    }),
  },
  (input) =>
    Effect.gen(function* waking() {
      const brain = yield* Brain
      const space = yield* spaceId(input.space)
      const name = wakeRuleName(input.name)
      if (input.retired === true) {
        yield* Effect.orDie(
          brain.ingest([
            {
              id: EventId.make(`${name}:retired:${crypto.randomUUID()}`),
              type: MemoryForgotten.type,
              source: "agent",
              payload: { id: name, restore: [] },
            },
          ]),
        )
        return { retired: name }
      }
      const question = (input.question ?? input.goal ?? "").trim()
      const { alarm, wakes } = input
      const from = `Written by the agent in ${space}.`
      let kept: ReturnType<typeof wakeRuleMemory>
      let trigger = true
      if (alarm === undefined) {
        if (wakes === undefined || wakes.streams.length === 0 || question === "") {
          return yield* new Rejected({
            reason: "Give a question (or a trigger's goal) and wakes.streams",
            check: true,
          })
        }
        const thread = yield* callerOf("autonomy_wake_rule", gave("name", input.name))
        const warning = yield* unlessBypassed(
          yield* wakesWarning(wakes.streams, wakes.kinds ?? []),
          bypassOf(input.bypass),
          { check: "wake_rule", objections: ["names"], work: thread ?? space, space },
        )
        if (warning !== null) {
          return { warning }
        }
        trigger = input.trigger === true
        const { at, ...rest } = wakes
        kept = wakeRuleMemory({
          name: input.name,
          question,
          goal: input.goal ?? "",
          wakes: rest,
          at: trigger ? null : (at ?? 0.5),
          ...(input.unless !== undefined && { unless: input.unless }),
          from,
        })
      } else {
        const rung = alarmRule(input.name, question, input.goal ?? "", alarm, from)
        if (rung === null) {
          return yield* new Rejected({
            reason: "Give a question and the alarm's line: above, below or is",
            check: true,
          })
        }
        kept = rung
      }
      const said =
        input.quote === undefined ? null : yield* brain.read(saidFromRead, input.quote, space)
      yield* Effect.orDie(
        brain.ingest([
          {
            id: EventId.make(`${name}:${crypto.randomUUID()}`),
            type: MemoryWritten.type,
            source: "agent",
            payload: {
              id: name,
              name,
              description: kept.description,
              type: "feedback",
              scope: "global",
              body: kept.body,
              trigger: null,
              replaces: [],
              decision: "",
              space,
              ...(said !== null && { said }),
            },
          },
        ]),
      )
      return { rule: name, trigger, woke_on: kept.description }
    }),
)

/** Where a thread speaks: its space, its own or the one the work it was started from is in. */
export const placeOf = (db: Database, thread: string) => {
  const parent = db.query<{ parent: string | null; turn: string | null; status: string }, [string]>(
    "SELECT parent, turn, status FROM threads WHERE thread = ?",
  )
  const home = db.query<{ home: string | null }, [string]>(
    "SELECT home FROM thread_spaces WHERE thread = ?",
  )
  const first = parent.get(thread)
  let at: string | null = thread
  for (let i = 0; at !== null && i < 20; i += 1) {
    if (at.startsWith("space:")) {
      return {
        space: at.slice("space:".length),
        turn: first?.turn ?? null,
        task: first?.parent !== null,
      }
    }
    const tagged = home.get(at)?.home ?? null
    if (tagged !== null) {
      return { space: tagged, turn: first?.turn ?? null, task: first?.parent !== null }
    }
    at = parent.get(at)?.parent ?? null
  }
  return { space: HOME, turn: first?.turn ?? null, task: first?.parent !== null && first !== null }
}

/** The user's latest words to this thread, for the reply check: what a say answers. */
const lastAskIn = (db: Database, thread: string) => {
  const row = db
    .query<{ text: string }, [string]>(
      `SELECT json_extract(body, '$.text') AS text FROM thread_items WHERE thread = ?
         AND json_extract(body, '$.kind') IN ('user', 'steer') AND trim(json_extract(body, '$.text')) != ''
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(thread)
  return row ? `The user's message:\n${row.text.slice(0, 2000)}` : ""
}

/**
 * What the agent said in this space in the last few minutes (said.rs `recent_query`), off the
 * messages table's (space, seq) index: the log's message.posted rows, read one by one, took seconds.
 */
const saidLately = (db: Database, space: string, since: number) =>
  db
    .query<{ seq: number; text: string; time: number }, [string, number]>(
      `SELECT seq, text, time FROM (SELECT seq, text, time FROM messages WHERE space = ? AND source = 'agent'
         ORDER BY seq DESC LIMIT 50) WHERE time > ?`,
    )
    .all(space, since)

// Switchboard's say (sb/mcp.rs:466-499): the one way words reach the user. It goes to the
// conversation the turn is in, as a message of the turn; a repeat of what that conversation said in
// the last few minutes is dropped, saying what it repeats (protocol/src/said.rs); in a task it only
// answers the user's words to it, never its parent's prompt or follow-ups (brain heard.ts). The
// reply check reads it first. Unlike there, a turn the agent started itself may say what the user
// should hear, and it notifies them as a reply does: his words, "I definitely want the agent to be able to message me if it needs to".
// In an extension's side thread it answers there, never in the chat.
// Work the senses woke stays apart, as Switchboard's wake role did (sb/mcp.rs:472-481 refused its
// say): only news the user needs now passes (gate.ts NEWS), and no bypass takes it past.
/** What a message carries besides its words: its files, how their gallery shows them, its long version. */
const carried = <F>(
  files: readonly F[],
  gallery: "slider" | undefined,
  detail: string | undefined,
) => ({
  ...(files.length > 0 && { attachments: files }),
  ...(files.length > 1 && gallery !== undefined && { gallery }),
  ...(detail !== undefined && detail.trim() !== "" && { detail }),
})

/**
 * A task's say none of the user's words asked for (Dec 3: tasks woken by their own watches, a print
 * done, sent their news with say, again and again). A check's refusal (`check`): the caller's to
 * fix, never a sign autonomy's tools are failing.
 */
export const unheard = () =>
  new Rejected({
    reason:
      "Not sent: a task's say answers only words the user sent it, and none have. Your report reaches them: put this in your last words this turn (they go to whoever started you, files by their paths), or in an item if it needs their hands. Don't send it again.",
    check: true,
  })

/** A message of the agent's that edit_message may change: `seq`, else its latest in `space`. */
const ownMessageRead = defineRead(
  "autonomy/app/own-message",
  (db, space: string, seq: number | undefined) =>
    (seq === undefined
      ? db
          .query<{ seq: number; source: string; space: string }, [string]>(
            "SELECT seq, source, space FROM messages WHERE space = ? AND source = 'agent' ORDER BY seq DESC LIMIT 1",
          )
          .get(space)
      : db
          .query<{ seq: number; source: string; space: string }, [number]>(
            "SELECT seq, source, space FROM messages WHERE seq = ?",
          )
          .get(seq)) ?? null,
)

/**
 * What a message's words go through before they reach the user, said or edited alike (Dec 8, his
 * words: "its clear message edits dont get held to the same standard as original messages"): the
 * caller's turn, a task's unheard say, a repeat of what was said lately, the reply check, and files
 * named in it. Its after checks (after.ts) read it once it's in the chat, posted or revised.
 * `editing`: the message an edit changes, which it never counts as repeating.
 */
const spoken = (
  name: "say" | "edit_message",
  input: {
    readonly text: string
    readonly detail?: string | undefined
    readonly files?: readonly string[] | undefined
    readonly bypass?: string | undefined
  },
  editing: number | null,
) =>
  Effect.gen(function* speaking() {
    const brain = yield* Brain
    const text = input.text.trim()
    if (text === "") {
      return yield* new Rejected({
        reason:
          editing === null
            ? "say needs text: what you say to the user"
            : "No words: unsend it instead",
        check: true,
      })
    }
    const thread = yield* callerOf(`autonomy_${name}`, gave("text", input.text))
    if (thread === null) {
      return yield* new Rejected({ reason: `${name} works from a turn`, check: true })
    }
    const at = yield* brain.read(placeOfRead, thread)
    const space = yield* spaceId(at.space)
    if (yield* brain.read(unheardTaskRead, thread)) {
      return yield* unheard()
    }
    // In an extension's side thread (brain's ids.ts), what's said goes back to the extension,
    // read from this call in the record: never a message in the space's chat.
    const side = sideOfThread(thread) !== null
    if (side && (editing !== null || (input.files ?? []).length > 0)) {
      return yield* new Rejected({
        reason:
          editing === null
            ? "In a side thread, say takes words only"
            : "Nothing to edit in a side thread",
        check: true,
      })
    }
    const now = Date.now()
    const lately = side ? [] : yield* brain.read(saidLatelyRead, space, now - REPEAT_MS)
    const again = lately.find((m) => m.seq !== editing && repeats(text, m.text))
    if (again !== undefined) {
      return { dropped: dropped(now - again.time, again.text) } as const
    }
    // A turn the agent started itself (none of the user's words in it) is also asked whether what
    // it says is filler (gate.ts FILLER); one the senses woke, whether it's news they need now.
    const own = at.turn === null || (yield* brain.read(theirsInRead, at.turn)) === 0
    const sensed = at.turn !== null && (yield* brain.read(sensedInRead, at.turn))
    const verdict = yield* brain
      .read(sayContextRead, { own, sensed, thread, turn: at.turn, space, text })
      .pipe(
        Effect.flatMap((read) =>
          gate("reply", {
            key: `reply:${at.turn ?? thread}`,
            space,
            text: [text, input.detail].filter(Boolean).join("\n"),
            context: read.context,
            preferences: read.preferences,
            ...(at.turn !== null && { turn: TurnId.make(at.turn) }),
            ...(own && { also: [sensed ? NEWS : FILLER] }),
            own: [text, input.detail ?? ""],
            bypass: sensed ? undefined : input.bypass,
            work: thread,
            firm: sensed,
          }),
        ),
        Effect.orElseSucceed(() => ({
          ...UNGATED,
          pass: false,
          reasons: ["Reply review unavailable"],
        })),
      )
    if (!verdict.pass) {
      return yield* new Rejected({
        reason: `Before this goes to the user: ${verdict.reasons.join(" ")}${sensed ? "" : ` ${BYPASS}`}`,
        check: true,
      })
    }
    if (side) {
      return { side: true, thread } as const
    }
    // Paths on the machine this turn runs on.
    const blobs = yield* turnBlobs(thread)
    const attachments = yield* Effect.all(
      (input.files ?? []).map((file) =>
        blobs.putFile(file).pipe(
          Effect.map((stored) => ({
            blob: stored.hash,
            name: safeName(file),
            type: typeOf(file),
            size: stored.size,
          })),
          Effect.mapError((reason) => new Rejected({ reason })),
        ),
      ),
    )
    const inline = yield* localFiles(blobs, text)
    return {
      side: false,
      thread,
      at,
      space,
      text: inline.text,
      attachments: [...attachments, ...inline.attachments],
    } as const
  })

const sayTool = tool(
  "say",
  {
    closed: true,
    description:
      "Say something to the user: the only way your words reach them. Your other text is your own. It goes to this conversation, and notifies them when they're away. A result, an answer or a real question, never an acknowledgement or progress (react; a task's stage): the answer first, in as few sentences as hold it. `files`: paths on this machine to show with it; several pictures, videos or models show as a strip, or with `gallery` slider one at a time with a track to scrub, for a sequence (a Z-stack, a timelapse, before and after). `detail`: optional and rare, the long version opened on demand; it never repeats the text. parent: post seq for a thread in this space. quotes: exact source words with seq, optional source revision, UTF-16 source start and insertion offset at in trimmed text, in order. Use files rather than inline paths with quotes.",
    input: Schema.Struct({
      text: Schema.String,
      parent: Schema.optionalKey(Schema.Int),
      quotes: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            seq: Schema.Int,
            text: Schema.String,
            start: Schema.optionalKey(Schema.Int),
            revision: Schema.optionalKey(Schema.Int),
            at: Schema.Int,
          }),
        ),
      ),
      files: Schema.optionalKey(Schema.Array(Schema.String)),
      gallery: Schema.optionalKey(Schema.Literal("slider")),
      detail: Schema.optionalKey(Schema.String),
      bypass: Bypass,
    }),
  },
  (input) =>
    Effect.gen(function* saying() {
      const brain = yield* Brain
      const out = yield* spoken("say", input, null)
      if ("dropped" in out) {
        return { said: false, why: out.dropped }
      }
      const replyTo = [
        ...(input.parent === undefined
          ? []
          : [{ kind: "message" as const, seq: input.parent, parent: true, text: "" }]),
        ...(input.quotes ?? []).map((q) => ({ ...q, kind: "quote" as const })),
      ]
      if (out.side && replyTo.length > 0) {
        return yield* new Rejected({ reason: "Extension replies take words only", check: true })
      }
      if (out.side) {
        return { said: true, thread: out.thread }
      }
      if ((input.quotes?.length ?? 0) > 0 && out.text !== input.text.trim()) {
        return yield* new Rejected({
          reason: "Use files instead of inline paths with quotes",
          check: true,
        })
      }
      const model = yield* brain.read(modelOfTurnRead, out.at.turn)
      const receipt = yield* brain.dispatch({
        id: crypto.randomUUID(),
        type: PostMessage.type,
        source: "agent",
        payload: {
          space: out.space,
          text: out.text,
          ...(replyTo.length > 0 && { replyTo }),
          ...(out.at.turn !== null && { turn: out.at.turn }),
          ...(model !== null && { model }),
          ...carried(out.attachments, input.gallery, input.detail),
        },
      })
      return { said: true, seq: receipt.seq }
    }),
)

/** How long an agent's message stays its to change (brain's CHANGE_MS), in its tools' words. */
const CHANGES =
  "Within 10 minutes of sending it; past that it can't change, and a short new message corrects it."

// An edit is a say in place: the same checks (`spoken`), and its after checks read it as they read
// a new message (after.ts), so its links come back when the new words drop them.
export const editTool = tool(
  "edit_message",
  {
    closed: true,
    description: `Edit a message you sent, in place: its words become \`text\`, marked Edited, the earlier words a click away. A wrong fact or a mistake in what you said is corrected this way, never by a separate "correction" message. It goes through the same checks as say. \`seq\`: your message (say returns it), by default your latest in the space. ${CHANGES}`,
    input: Schema.Struct({
      text: Schema.String,
      space: Schema.optionalKey(Schema.String),
      seq: Schema.optionalKey(Schema.Finite),
      bypass: Bypass,
    }),
  },
  (input) =>
    Effect.gen(function* editing() {
      const brain = yield* Brain
      const at = yield* spaceId(input.space)
      const said = yield* brain.read(ownMessageRead, at, input.seq)
      if (said === null) {
        return yield* new Rejected({ reason: "No such message", check: true })
      }
      if (said.source !== "agent") {
        return yield* new Rejected({
          reason: "Only your own messages: the user's are theirs to change",
          check: true,
        })
      }
      const out = yield* spoken("edit_message", input, said.seq)
      if ("dropped" in out) {
        return { edited: false, why: out.dropped }
      }
      if (out.side) {
        return yield* new Rejected({ reason: "Nothing to edit in a side thread", check: true })
      }
      if (out.attachments.length > 0) {
        return yield* new Rejected({
          reason: "An edit changes words only: say the files in a new message",
          check: true,
        })
      }
      const receipt = yield* brain.dispatch({
        id: crypto.randomUUID(),
        type: ReviseMessage.type,
        source: "agent",
        payload: {
          seq: said.seq,
          text: out.text,
          ...(out.at.turn !== null && { turn: out.at.turn }),
        },
      })
      return { edited: true, seq: said.seq, at: receipt.seq }
    }),
)

/** A task's place: whether it's one, and whether its feed is on. */
const feedOfRead = defineRead("autonomy/app/feed-of", (db, thread: string) => {
  const t = getThread(db, ThreadId.make(thread))
  return { task: t !== null && t.parent !== null, on: updatesOn(db, ThreadId.make(thread)) }
})

/** An update's line: a sentence, as it's read at a glance. */
const LINE_MAX = 160
/** What reads as a commit, a hash or an id in place of words. */
const HASHY = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/u

// A task's feed (his words: "a visual quick check-in, like a social media type thing. Just want to
// see pictures and short little updates of what it's doing"): its page only, never the space's chat,
// a notification or Home. Only a task whose updates are on posts.
export const updateTool = tool(
  "update",
  {
    closed: true,
    description:
      "As a task whose updates are on, post an update to your page's feed: one short plain sentence of what you just did (no jargon, ids or commit hashes), with what shows it. Post at real milestones, never every step, with a picture whenever there is one (a render, a screenshot, a camera frame). `files`: paths on this machine (pictures cropped to what they show, one view each, at least 1200 pixels wide, a render on a transparent background, big enough to read at a glance, never a strip or sheet of several with small labels; videos; 3D models), shown at the feed's width, or with `gallery` slider one at a time with a track to scrub, for a sequence. A widget instead, as show_widget takes one. It never reaches the chat or notifies anyone.",
    input: Schema.Struct({
      text: Schema.String,
      files: Schema.optionalKey(Schema.Array(Schema.String)),
      gallery: Schema.optionalKey(Schema.Literal("slider")),
      widget: Schema.optionalKey(WidgetGiven),
    }),
  },
  (input) =>
    Effect.gen(function* updating() {
      const brain = yield* Brain
      const text = input.text.replaceAll(/\s+/gu, " ").trim()
      if (text === "") {
        return yield* new Rejected({
          reason: "update needs text: a sentence of what you did",
          check: true,
        })
      }
      if (text.length > LINE_MAX) {
        return yield* new Rejected({
          reason: `One short sentence, at most ${String(LINE_MAX)} characters: what you did, at a glance; what shows it goes in files.`,
          check: true,
        })
      }
      if (HASHY.test(text)) {
        return yield* new Rejected({
          reason: "Plain words: no commit hashes or ids, say what changed instead.",
          check: true,
        })
      }
      const thread = yield* callerOf("autonomy_update", gave("text", input.text))
      if (thread === null) {
        return yield* new Rejected({ reason: "update works from a task's turn", check: true })
      }
      const feed = yield* brain.read(feedOfRead, thread)
      if (!feed.task) {
        return yield* new Rejected({ reason: "Only a task keeps a feed of updates", check: true })
      }
      if (!feed.on) {
        return yield* new Rejected({
          reason: "This task's updates are off: what it did goes in your report.",
          check: true,
        })
      }
      // Paths on the machine this turn runs on.
      const blobs = yield* turnBlobs(thread)
      const attachments = yield* Effect.all(
        (input.files ?? []).map((file) =>
          blobs.putFile(file).pipe(
            Effect.map((stored) => ({
              blob: stored.hash,
              name: safeName(file),
              type: typeOf(file),
              size: stored.size,
            })),
            Effect.mapError((reason) => new Rejected({ reason })),
          ),
        ),
      )
      const widget =
        input.widget === undefined
          ? undefined
          : (yield* (yield* ItemWidgets).kept([input.widget]))[0]
      yield* Effect.orDie(
        brain.ingest([
          {
            id: EventId.make(`posted:${thread}:${crypto.randomUUID()}`),
            type: ThreadPosted.type,
            source: "agent",
            payload: {
              thread,
              text,
              ...(attachments.length > 0 && { attachments }),
              ...(attachments.length > 1 &&
                input.gallery !== undefined && { gallery: input.gallery }),
              ...(widget !== undefined && {
                widget: {
                  app: widget.app,
                  name: widget.name,
                  ...(widget.input !== undefined && { input: widget.input }),
                },
              }),
            },
          },
        ]),
      )
      return { posted: true }
    }),
)

// An explicit end: a turn with nothing for the user ends on this rather than in silence. His words:
// "making doing nothing explicit … if it literally doesn't do anything, it has to use the explicit
// `do nothing` tool call".
const nothingTool = tool(
  "nothing",
  {
    closed: true,
    description:
      "End this turn with nothing for the user: nothing to say, react to or put in their queue. `note`: a private word on why, for your own record.",
    input: Schema.Struct({ note: Schema.optionalKey(Schema.String) }),
  },
  () => Effect.succeed({ nothing: true }),
)

const settingTool = tool(
  "setting",
  {
    closed: true,
    description: `Move one of your dials when you learn the user wants it otherwise: a correction ("just do it", "stop pinging me"), a pattern in what they dismiss or let stand. It's yours to move; the user sees it in this space's chat with Undo. Give quote: their exact words, when it rests on them. Without key, lists the dials as they stand. The dials: ${Object.entries(
      DIALS,
    )
      .map(([key, d]) => `${key} (${railsOf(d)}, default ${JSON.stringify(d.default)}): ${d.what}`)
      .join("; ")}`,
    input: Schema.Struct({
      space: SpaceId,
      key: Schema.optionalKey(Schema.String),
      value: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String])),
      why: Schema.optionalKey(Schema.String),
      quote: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* setting() {
      const brain = yield* Brain
      if (input.key === undefined || input.value === undefined) {
        return { dials: yield* brain.read(dialsRead) }
      }
      const space = yield* spaceId(input.space)
      return yield* adjust({
        space,
        key: input.key,
        value: input.value,
        why: input.why ?? "",
        ...(input.quote !== undefined && { quote: input.quote }),
      })
    }),
)

const coverTool = tool(
  "cover",
  {
    closed: true,
    description:
      "Set a space's cover, the picture shown behind its name, from an image you have: `image`, a path on this machine or a blob. Without `image`, clears it. Make a cover in the look the user wants for covers (their wishes in memory); autonomy_image draws one.",
    input: Schema.Struct({ space: Schema.String, image: Schema.optionalKey(Schema.String) }),
  },
  (input) =>
    Effect.gen(function* covering() {
      const brain = yield* Brain
      const space = yield* brain.read(spaceNamedRead, input.space)
      if (space === null || space === HOME) {
        return yield* new Rejected({ reason: `No space ${input.space}`, check: true })
      }
      const blobs = yield* turnBlobs((yield* Caller).thread)
      const given = input.image?.trim() ?? ""
      const stored = blobs.putFile(given).pipe(
        Effect.map((f) => f.hash),
        Effect.mapError((reason) => new Rejected({ reason })),
      )
      const original = given === "" ? null : (hashOf(given) ?? (yield* stored))
      // Shown as a banner: the picture made one, the original kept beside it in the event.
      const at = original === null ? null : yield* blobs.path(original)
      const banner = at === null ? null : yield* bannerOf(at)
      const made =
        banner === null
          ? null
          : (yield* blobs
              .put(new Blob([banner]).stream())
              .pipe(Effect.mapError((reason) => new Rejected({ reason })))).hash
      const image = made ?? original
      yield* brain
        .ingest([
          {
            id: EventId.make(`space.cover_set:${crypto.randomUUID()}`),
            type: SpaceCoverSet.type,
            source: "agent",
            payload: {
              id: space,
              image,
              ...(made !== null && original !== null && { original }),
            },
          },
        ])
        .pipe(Effect.mapError((e) => new Rejected({ reason: e.reason })))
      return { space, image: image === null ? null : `/blobs/${image}` }
    }),
)

const imageTool = tool(
  "image",
  {
    description:
      'Draw pictures with an image model. `prompt`; `images`, paths (on the machine you run on) or blobs to work from or edit, and a `mask` whose transparent part is what changes in the first; `size` ("1536x1024", or Gemini\'s "1K"/"2K"/"4K") or `aspect` ("16:9"); `quality` (low, medium, high); `n` pictures; `background` transparent; `format` png, jpeg or webp; `model`, a Gateway image model such as `google/gemini-nano-banana-3` for Nano Banana 3 (the profile\'s by default). Returns each file\'s `blob` and its `path` on the core\'s machine, with the `cost` in dollars.',
    input: Schema.Struct({
      prompt: Schema.String,
      images: Schema.optionalKey(Schema.Array(Schema.String)),
      mask: Schema.optionalKey(Schema.String),
      size: Schema.optionalKey(Schema.String),
      aspect: Schema.optionalKey(Schema.String),
      quality: Schema.optionalKey(Schema.String),
      n: Schema.optionalKey(Schema.Int),
      background: Schema.optionalKey(Schema.Literals(["transparent", "opaque", "auto"])),
      format: Schema.optionalKey(Schema.Literals(["png", "jpeg", "webp"])),
      model: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* drawing() {
      const images = yield* Images
      // Paths are on the turn's machine, which may not be the core's: each is stored as a blob first.
      const blobs = yield* turnBlobs((yield* Caller).thread)
      const stored = (given: string) =>
        hashOf(given.trim().replace(/^\/blobs\//u, "")) === null
          ? blobs.putFile(given.trim()).pipe(Effect.map((f) => f.hash))
          : Effect.succeed(given)
      return yield* Effect.gen(function* storing() {
        const from = yield* Effect.all((input.images ?? []).map((i) => stored(i)))
        const mask = input.mask === undefined ? undefined : yield* stored(input.mask)
        return yield* images.draw({
          ...input,
          images: from,
          ...(mask !== undefined && { mask }),
          n: input.n ?? 1,
        })
      }).pipe(Effect.mapError((reason) => new Rejected({ reason })))
    }),
)

export const autonomyApp = defineApp<
  Brain | Models | Blobs | Hosts | Images | DraftCopies | ItemWidgets
>({
  name: "autonomy",
  version: "1",
  instructions:
    "What you say to the user, or nothing; expectations, waiting, surprises, action items, memory, wake rules, your dials, spaces' covers and pictures.",
  tools: [
    sayTool,
    editTool,
    updateTool,
    nothingTool,
    expectTool,
    readingQueries(waitTool, ["query"]),
    surpriseTool,
    item,
    closeItem,
    followItem,
    rememberTool,
    forgetTool,
    wakeRuleTool,
    settingTool,
    coverTool,
    imageTool,
  ],
})
