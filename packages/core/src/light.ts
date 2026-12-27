// The client view (view.ts) for the phone, which may be on one bar of LTE: some 50 KB a second, a
// quarter to half a second to answer. Whole, a snapshot is megabytes, nearly all of it rows of
// threads that ended long ago, and ten minutes of the log are too, nearly all what tools gave back:
// most of a minute before it showed anything new (Dec 26). So it's sent what its pages draw: the
// threads at work and each space's own, the newest of each chat, a step cut to what its line says
// and, after a gap, how threads stand now in place of the steps that led there. It asks for the rest
// as it's opened (`transcript`, `entries`, `chat`). T3 Code's sync does the same with its shell
// (docs/internals/16_performance-regressions.md): no tool's body, and windows of what's old.
import type { Database } from "bun:sqlite"
import { postsOf } from "@switch/agent"
import { items as allItems, getItem, shownEdits, spaceOfWork } from "@switch/autonomy"
import {
  defineRead,
  EventId,
  HOME,
  installedExtensions,
  isCompletion,
  prefs,
  reads,
  ThreadId,
  watches,
} from "@switch/brain"
import type { LightEvent, Missed, StoredEvent, View } from "@switch/brain"
import { Option, Schema } from "effect"

import { threadOf } from "./context.ts"
import { runningActivities } from "./system.ts"
import {
  actions,
  background,
  backgroundJobs,
  CHAT_PAGE,
  chats,
  clientView,
  closedActions,
  items,
  labeledAccounts,
  live,
  replies,
  snapshotClock,
  spaces,
  THREAD_PAGE,
  threadArgs,
  threads,
  toItem,
  warm,
  widgets,
} from "./view.ts"
import type { ItemRow } from "./view.ts"

/** A chat's lines in the snapshot, but the one on screen's (`CHAT_PAGE`): more than fill a phone. */
const CHAT_LINES = 15
/** The end of a running thread's transcript, in characters as sent: its page opens on it, on one bar
 * of LTE seconds before the page itself is in. */
const TAIL = 4000
/** What a step was given is cut to this many characters a string, what came back to this many. */
const GIVEN = 300
const CAME_BACK = 200
/** Or this many of one in lines, as old Switchboard's brain tool gave it: what it holds names its step. */
const LINED = 2000
/** A list or an object in what a step was given is cut to this many. */
const LISTED = 50
/** Why a turn stopped, as its thread's page says it. */
const RESULT = 4000
/** What was missed is sent when it's less than this, or than a snapshot is, about; and isn't read
 * when there may be far more: an hour or so of the log, at its busiest. */
const MISSED_BYTES = 192 * 1024
const MISSED_EVENTS = 100_000

/** Whose each account is. A whole client has it from its snapshot, a new one at every start. */
const CATALOG = "model.catalog"

/**
 * The events the phone folds into what it holds (apps/iphone/Switchboard/Core/Brain.swift, held to
 * it by light.test.ts). `widget.` ones it takes them all of.
 */
export const FOLDED: ReadonlySet<string> = new Set([
  "space.created",
  "space.inked",
  "space.renamed",
  "space.described",
  "space.cover_set",
  "space.moved",
  "space.archived",
  "space.unarchived",
  "space.promoted",
  "space.tagged",
  "space.read",
  "pref.set",
  "message.posted",
  "message.moved",
  "message.removed",
  "message.restored",
  "message.reacted",
  "message.edited",
  "message.revised",
  "message.unsent",
  "extension.installed",
  "extension.updated",
  "extension.removed",
  "spur.installed",
  "spur.updated",
  "spur.removed",
  "triage.sorted",
  "item.opened",
  "item.revised",
  "item.reopened",
  "item.edited",
  "item.closed",
  "item.answered",
  "item.ran",
  "thread.blocked",
  "task.dropped",
  "background.changed",
  "iphone.activity",
  "account.state",
  "account.removed",
  CATALOG,
  "memory.written",
  "memory.forgotten",
  "setting.set",
  "thread.opened",
  "thread.halted",
  "thread.staged",
  "thread.updates",
  "thread.posted",
  "thread.settled",
  "turn.started",
  "turn.delta",
  "turn.text",
  "turn.tool",
  "turn.result",
  "turn.injected",
  "turn.ended",
  "turn.suggested",
])

const folds = (type: string) => FOLDED.has(type) || type.startsWith("widget.")

type Rec = Readonly<Record<string, unknown>>

const rec = (v: unknown): Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? { ...v } : {}

const pick = (p: Rec, ...keys: readonly string[]): Rec =>
  Object.fromEntries(keys.flatMap((k) => (p[k] === undefined ? [] : [[k, p[k]]])))

/** The first `most` characters, never half of one: the phone's JSON reader refuses a lone surrogate. */
const start = (s: string, most: number) => (s.length > most ? s.slice(0, most).toWellFormed() : s)

/** `v` with its strings, lists and objects cut short; `v` itself when none was. */
const short = (v: unknown, most: number): unknown => {
  if (typeof v === "string") {
    return start(v, most)
  }
  if (Array.isArray(v)) {
    const out = v.slice(0, LISTED).map((x) => short(x, most))
    return out.length === v.length && out.every((x, i) => x === v[i]) ? v : out
  }
  if (typeof v === "object" && v !== null) {
    const all = Object.entries(v)
    const out = all.slice(0, LISTED).map(([k, x]) => [k, short(x, most)] as const)
    return out.length === all.length && out.every(([, x], i) => x === all[i]?.[1])
      ? v
      : Object.fromEntries(out)
  }
  return v
}

/** What a step was given, or what came back, as its line and its `cut` (`entries` has it whole). */
const given = (input: unknown) => {
  const less = short(input, GIVEN)
  return { input: less, ...(less !== input && { cut: true }) }
}
const cameBack = (output: unknown) => {
  const whole = typeof output === "string" ? output : ""
  const less = start(whole, whole.startsWith("{\n") ? LINED : CAME_BACK)
  return { output: less, ...(less !== whole && { cut: true }) }
}

/** A transcript entry without what its page doesn't draw: what came with a turn's words, why it woke. */
const brief = (i: Rec): Rec => {
  const own = pick(i, "seq", "turn", "kind")
  switch (i.kind) {
    case "tool": {
      return { ...own, ...pick(i, "id", "name"), ...given(i.input) }
    }
    case "result": {
      return { ...own, ...pick(i, "id", "error"), ...cameBack(i.output) }
    }
    case "wake": {
      return own
    }
    default: {
      return { ...own, text: i.text }
    }
  }
}

/** Whether a turn's end is one its thread's page says why of. */
const cutShort = (status: unknown) =>
  status === "failed" || status === "limited" || status === "interrupted"

/**
 * These threads as rows, each with its space said outright (the parents it might have it from aren't
 * held), and of what a running one has said and done its end, with any call still out: its step.
 */
const rows = (
  db: Database,
  ids: Iterable<string>,
  mark: ReturnType<typeof snapshotClock>["mark"] = () => null,
) =>
  threads(
    db,
    mark,
    [...new Set(ids)].map((id) => ThreadId.make(id)),
  ).map(({ items: held, ...t }) => {
    const done = new Set(held.flatMap((i) => (rec(i).kind === "result" ? [rec(i).id] : [])))
    let sent = 0
    const end = held
      .map(brief)
      .toReversed()
      .filter((i) => {
        const out = i.turn === t.turn && i.kind === "tool" && !done.has(i.id)
        const kept = out || sent < TAIL
        sent += JSON.stringify(i).length
        return kept
      })
      .toReversed()
    return {
      ...t,
      home: spaceOfWork(db, t.id),
      result: cutShort(t.status) ? start(t.result, RESULT) : "",
      items: end,
    }
  })

/** The threads at work: a turn running, or a job of theirs still going. */
const atWork = (db: Database) => [
  ...db
    .query<{ thread: string }, []>("SELECT thread FROM threads WHERE status = 'running'")
    .all()
    .map((r) => r.thread),
  ...backgroundJobs(db).map((j) => j.thread),
]

const snapshot = (db: Database, front: string) => {
  const { mark, finish } = snapshotClock()
  const tree = spaces(db)
  const open = tree.filter((s) => !s.archived)
  const cards = allItems(db)
  mark("itemRows")
  const base = {
    spaces: tree,
    warm: warm(db),
    reads: reads.snapshot(db),
    replies: replies(db),
    widgets: widgets(db),
    prefs: prefs(db),
    extensions: installedExtensions(db).map((e) => ({ extension: e.extension })),
    accounts: labeledAccounts(db),
    activities: runningActivities(db),
    threads: rows(db, [...atWork(db), ...open.map((s) => threadOf(s.id))], mark),
    backgroundJobs: backgroundJobs(db),
    actions: actions(cards),
    closedActions: closedActions(cards),
  }
  mark("base")
  // As much as ever of the chat on screen.
  const shown = open.some((s) => s.id === front) ? front : HOME
  const all = chats(db, open, mark, (space) => (space === shown ? CHAT_PAGE : CHAT_LINES))
  finish()
  return { ...base, chats: all }
}

/** An event with what the phone reads of it, and no more. */
const slim = (db: Database, e: StoredEvent): LightEvent => {
  const p = rec(e.payload)
  const at = pick(p, "thread", "turn")
  const payload = (): unknown => {
    switch (e.type) {
      case "thread.opened": {
        return {
          ...pick(p, "thread", "parent", "title"),
          permissions: pick(rec(p.permissions), "effort"),
          home: spaceOfWork(db, ThreadId.make(String(p.thread))),
        }
      }
      // With its row: one that ended before isn't held.
      case "turn.started": {
        return {
          ...at,
          ...pick(p, "text", "sensed"),
          row: rows(db, [String(p.thread)]).map(({ items: _, ...row }) => row)[0],
        }
      }
      case "turn.tool": {
        return { ...at, ...pick(p, "id", "name"), ...given(p.input) }
      }
      case "turn.result": {
        return { ...at, ...pick(p, "id", "error"), ...cameBack(p.output) }
      }
      case "turn.injected": {
        return { ...at, ...pick(p, "kind", "sensed"), ...(p.kind !== "wake" && { text: p.text }) }
      }
      case "turn.ended": {
        const result = typeof p.result === "string" ? p.result : ""
        const most = cutShort(p.status) ? RESULT : CAME_BACK
        return { ...at, ...pick(p, "status", "going"), result: start(result, most) }
      }
      case "background.changed": {
        const jobs = Array.isArray(p.backgroundJobs) ? p.backgroundJobs : []
        return {
          ...p,
          threads: rows(
            db,
            jobs.map((j) => String(rec(j).thread)),
          ),
        }
      }
      // As a snapshot has it: since when, and the user's edits that the core kept through a revision.
      case "item.opened":
      case "item.revised":
      case "item.reopened": {
        const item = getItem(db, String(p.id))
        return item === null ? p : { ...p, seq: item.openedAt, edits: shownEdits(item) }
      }
      case CATALOG: {
        const accounts = Array.isArray(p.accounts) ? p.accounts : []
        return { accounts: accounts.map((a) => pick(rec(a), "host", "email", "same")) }
      }
      default: {
        return e.payload
      }
    }
  }
  return {
    seq: e.seq,
    // The user's own message is told by it.
    ...(e.type === "message.posted" && { id: e.id }),
    time: e.time,
    type: e.type,
    source: e.source,
    payload: payload(),
  }
}

/** `e` as whole clients get it, when the phone folds it. */
const shown = (db: Database, e: StoredEvent) => {
  const public_ = clientView.project?.get(e.type)
  const out = public_ === undefined ? e : public_.run(db, e)
  if (out === null || !folds(out.type)) {
    return null
  }
  const sent = public_ !== undefined || out.type === CATALOG || live(db, out)
  return sent ? slim(db, out) : null
}

/** Whether what `e` says is the jobs under way, as they stand now. */
const saysJobs = (e: StoredEvent) => clientView.project?.get(e.type) === background

const liveEvents = (
  db: Database,
  events: readonly StoredEvent[],
  watched: readonly string[],
): LightEvent[] => {
  // Of several that say how the same thing stands, the last says it.
  const jobs = events.findLast(saysJobs)
  return events.flatMap((e) => {
    if (saysJobs(e) && e !== jobs) {
      return []
    }
    const own = shown(db, e)
    if (own !== null) {
      return [own]
    }
    // A widget on screen refreshes on it: that it came is all it needs.
    return watches(watched, e.type) && !projected(e.type)
      ? [{ seq: e.seq, time: e.time, type: e.type, source: e.source, payload: {} }]
      : []
  })
}

interface Logged {
  readonly seq: number
  readonly id: string
  readonly time: number
  readonly type: string
  readonly v: number
  readonly source: string
  readonly payload: string
}

const parseJson: (json: string) => unknown = JSON.parse

const stored = ({ id, payload, ...e }: Logged): StoredEvent => ({
  ...e,
  id: EventId.make(id),
  payload: parseJson(payload),
})

/** The events whose fold is a thread's row, which is sent instead of them. */
const isThreads = (type: string) => type.startsWith("turn.") || type.startsWith("thread.")
/** Of those, the ones that change a row that isn't running now, or stop it. */
const TURNS = [...FOLDED].filter(
  (t) => isThreads(t) && !["turn.delta", "turn.text", "turn.tool", "turn.result"].includes(t),
)

/**
 * What came after `since`: what changes a chat, a space or an ask as it happened, and each thread
 * that did anything as it stands now. Its steps in between are on its page.
 */
const missed = (db: Database, since: number): Missed | null => {
  const seq =
    db.query<{ seq: number | null }, []>("SELECT max(seq) AS seq FROM events").get()?.seq ?? 0
  if (since > seq || seq - since > MISSED_EVENTS) {
    return null
  }
  // Each type by a seek in its index: a night away is tens of thousands of events.
  const types = db
    .query<{ type: string }, [number]>(
      `WITH RECURSIVE t(type) AS (
         SELECT min(type) FROM events
         UNION ALL SELECT (SELECT min(type) FROM events WHERE type > t.type) FROM t WHERE t.type IS NOT NULL)
       SELECT type FROM t WHERE type IS NOT NULL
         AND EXISTS (SELECT 1 FROM events e WHERE e.type = t.type AND e.seq > ?)`,
    )
    .all(since)
    .map((r) => r.type)
  const one = types.filter((t) => !isThreads(t) && !t.startsWith("script.") && drawn(t))
  let bytes = 0
  const events: LightEvent[] = []
  for (const row of db
    .query<Logged, [number, ...string[]]>(
      `SELECT * FROM events WHERE seq > ? AND type IN (${one.map(() => "?").join(", ")}) ORDER BY seq`,
    )
    .iterate(since, ...one)) {
    const e = shown(db, stored(row))
    if (e !== null) {
      bytes += JSON.stringify(e).length
      events.push(e)
    }
    if (bytes > MISSED_BYTES) {
      return null
    }
  }
  const did = db
    .query<{ thread: string | null }, [number, ...string[]]>(
      `SELECT DISTINCT json_extract(payload, '$.thread') AS thread FROM events
       WHERE seq > ? AND type IN (${TURNS.map(() => "?").join(", ")})`,
    )
    .all(since, ...TURNS)
    .flatMap((r) => (r.thread === null || isCompletion(ThreadId.make(r.thread)) ? [] : [r.thread]))
  const state = { threads: rows(db, [...did, ...atWork(db)]), backgroundJobs: backgroundJobs(db) }
  return bytes + JSON.stringify(state).length > MISSED_BYTES
    ? null
    : { seq, events, state, types: types.filter((t) => !projected(t)) }
}

/** Whether clients get an event of `type` only as what it's projected to. */
const projected = (type: string) => clientView.project?.has(type) === true

/** Whether an event of `type` can be one the phone draws, itself or as that. */
const drawn = (type: string) => folds(type) || projected(type)

const entriesArgs = Schema.decodeUnknownOption(
  Schema.Struct({ thread: ThreadId, seqs: Schema.Array(Schema.Int) }),
)

/** The client view, with the phone's: its snapshot, its events, and the pages it asks for. */
export const syncView: View = {
  ...clientView,
  pages: {
    ...clientView.pages,
    /** A page of a thread's transcript, its steps as their lines; its feed; and its row. */
    transcript: defineRead("core/light/transcript", (db, args: unknown) =>
      Option.match(threadArgs(args), {
        onNone: () => null,
        onSome: ({ thread, before }) => {
          const page = items(db, thread, before ?? Number.MAX_SAFE_INTEGER, THREAD_PAGE)
          return {
            thread,
            more: page.more,
            items: page.items.map(brief),
            posts: postsOf(db, thread),
            row: rows(db, [thread])[0] ?? null,
          }
        },
      }),
    ),
    /** Entries of a transcript, whole. */
    entries: defineRead("core/light/entries", (db, args: unknown) =>
      Option.match(entriesArgs(args), {
        onNone: () => null,
        onSome: ({ thread, seqs }) => ({
          items: db
            .query<ItemRow, [string, ...number[]]>(
              `SELECT seq, turn, body FROM thread_items WHERE thread = ? AND seq IN (${seqs.map(() => "?").join(", ")}) ORDER BY seq`,
            )
            .all(thread, ...seqs)
            .map(toItem),
        }),
      }),
    ),
  },
  light: {
    snapshot: defineRead("core/light/snapshot", snapshot),
    missed: defineRead("core/light/missed", missed),
    live: defineRead("core/light/live", liveEvents, { urgent: "heavy" }),
  },
}
