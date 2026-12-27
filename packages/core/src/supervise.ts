// The supervisor: what goes wrong with tasks that nothing else flags, read from the work and the
// log each minute, with no store of its own. A task idle 10 min with all it started (subagents,
// commands; past a call known to take long), waiting 2 min for a host, working 10 min on changes it hasn't shown when its goal shows as it
// goes, the same work as another task (by meaning, across spaces), or a loop that sleeps and polls
// in its shell, or a list of independent items walked one at a time with no subagent, or a task
// waiting or blocked 10 min on what can't fire or on what holds already (held.ts), or a task cut off
// 10 min ago that nothing carried on (cut.ts). Each finding is a surprise, raised once. A task's
// lack of progress goes to its parent task if it has one, and an overlap of two parts of one task to
// that task; otherwise the space steers, merges or cancels. It closes itself once its task shows a result, moves or ends. The user hears none of it.
// The user, Dec 8: "theres a bunch of tasks running and shit like this keeps happening.
// its your job to manage all of them, not mine" (a queue cleanup that held its results, two tasks in
// two spaces on one iMessage sign-in, a task polling a deploy log every 30 s).
import type { Database } from "bun:sqlite"
import { Sessions, TurnBegun, TurnMoved } from "@switch/agent"
import { openSurprises, resolveSurprise, spaceOfWork, troubledWith } from "@switch/autonomy"
import type { SpaceId } from "@switch/brain"
import { Brain, defineRead, HOME, ThreadId } from "@switch/brain"
import { Models } from "@switch/models"
import type { Question } from "@switch/models"
import { Effect, Layer, Schedule } from "effect"

import { threadOf } from "./context.ts"
import { cutsOf, cutText } from "./cut.ts"
import type { Cut } from "./cut.ts"
import { sleeps } from "./guard.ts"
import { heldOf, heldText } from "./held.ts"
import type { Held } from "./held.ts"
import { bare, HostLoops, LOOPS_MS } from "./loops.ts"

const MIN = 60_000
/** Idle this long, past what its call in flight may take, is stalled. */
const IDLE_MS = 10 * MIN
/** Waiting for a host this long is stuck. */
const QUEUED_MS = 2 * MIN
/** Working this long on changes it hasn't shown, when its goal shows as it goes, is batching. */
const QUIET_MS = 10 * MIN
/** The longer window for a task with no file changes or one reporting to another task. */
const LONG_QUIET_MS = 20 * MIN
/** A call that takes this long is work of its own (a suite, a job on a box), not holding results. */
const LONG_CALL_MS = MIN
/** A command in the background counts as work this long at most: the log never sees its end. */
const BACKGROUND_MS = 10 * MIN
/** A subagent's call answered this fast only started it: it works on in the background. */
const STARTED_MS = 10_000
/** Walking a list of independent items alone this long, still at it, is serial. */
const SERIAL_MS = 5 * MIN
/** Results shown one after another that say a task is walking a list. */
const WALKED = 3
/** A task raised for its pace (serial, batching) isn't raised for it again this soon: its space
 * steered it, and the steer needs time to take. */
const PACE_COOLDOWN_MS = 15 * MIN
/** A task's pace is raised as serial once in this long, and as batching each time after twice the
 * quiet of the last: its space has seen it and answered. */
const SEEN_MS = 24 * 3_600_000
/** A subagent's call runs this long at most before it's idle. */
const SUBAGENT_MS = 60 * MIN
/** A loop left in a task's shell is looked for this far back. */
const POLL_BACK_MS = 3 * 3_600_000
/** How sure the decision model must be. */
export const SAME_AT = 0.3
const SHOWS_AT = 0.6

export const PREFIX = "task:"
/** A held wait's surprises (held.ts): each resolves once its task moves (no longer found held). */
export const HELD = `${PREFIX}held:`
/** Surprises that stand only while they're found: each resolves the look that no longer finds it. */
const QUEUED = `${PREFIX}queued:`
const CUT = `${PREFIX}cut:`
const WHILE = [HELD, `${PREFIX}stalled:`, `${PREFIX}unclaimed:`, QUEUED, CUT]
/** Of those, the ones about a task that isn't running: that it isn't is no sign they're over. */
const RESTING = [HELD, QUEUED, CUT]

type Json = Readonly<Record<string, unknown>>
const isJson = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)
const str = (v: unknown) => (typeof v === "string" ? v : "")
const num = (v: unknown) => (typeof v === "number" ? v : null)

interface Entry {
  readonly seq: number
  readonly turn: string
  readonly time: number
  readonly body: Json
}

/**
 * Where a task's current run began, the one place its windows (serial, batching, poll) start: its
 * latest turn's first entry. A turn begins only when the task resumes from done or waiting, so a run
 * never reaches back past it (Dec 8: a task done at 17:00, steered one new item at 19:49, was raised
 * as 182 min serial and 241 min batching).
 */
const runOf = (db: Database) => {
  const q = db.query<{ seq: number | null; time: number | null }, [string, number, string, number]>(
    `SELECT i.seq, e.time FROM thread_items i JOIN events e ON e.seq = i.seq
     WHERE i.thread = ? AND i.seq <= ? AND i.turn = (
       SELECT turn FROM thread_items WHERE thread = ? AND seq <= ? ORDER BY seq DESC LIMIT 1)
     ORDER BY i.seq LIMIT 1`,
  )
  return (thread: string, upto: number) => {
    const row = q.get(thread, upto, thread, upto)
    return { seq: row?.seq ?? 0, time: row?.time ?? 0 }
  }
}

// Each entry's small fields only: a result's output and a long text stay in the brain.
const entriesOf = (db: Database, thread: string, upto: number): Entry[] =>
  db
    .query<
      {
        seq: number
        turn: string
        time: number
        kind: string
        id: string | null
        name: string | null
        input: string | null
        text: string | null
      },
      [string, number]
    >(
      `SELECT i.seq, i.turn, e.time, json_extract(i.body, '$.kind') AS kind,
         json_extract(i.body, '$.id') AS id, json_extract(i.body, '$.name') AS name,
         CASE WHEN json_extract(i.body, '$.kind') = 'tool' THEN json_extract(i.body, '$.input') END AS input,
         substr(json_extract(i.body, '$.text'), 1, 1500) AS text
       FROM thread_items i JOIN events e ON e.seq = i.seq
       WHERE i.thread = ? AND i.seq <= ? ORDER BY i.seq`,
    )
    .all(thread, upto)
    .map((r) => {
      const input: unknown = r.input === null ? null : JSON.parse(r.input)
      return {
        seq: r.seq,
        turn: r.turn,
        time: r.time,
        body: { kind: r.kind, id: r.id, name: r.name, input, text: r.text },
      }
    })

/** A tool's own name: an app's tool called through call_tool goes by the app tool's name. */
const toolName = (b: Json) => {
  const name = str(b.name)
  const input = isJson(b.input) ? b.input : {}
  return name.endsWith("call_tool") && typeof input.name === "string" ? input.name : name
}
const inputOf = (b: Json): Json => {
  const input = isJson(b.input) ? b.input : {}
  return str(b.name).endsWith("call_tool") && isJson(input.arguments) ? input.arguments : input
}

/** What shows outside a task as it's done: an item closed or put up, a message, a send, a commit. */
const OUTCOME_TOOL =
  /close_item|action_item|autonomy_say|(?:^|_)(?:send|post|reply|publish|react)(?:_|$)|edit_message/u
export const OUTCOME_SHELL =
  /\bgit\s+(?:-[Cc]\s+\S+\s+)*(?:commit|merge|push)\b|\bgh\s+pr\s+(?:create|merge)\b/u
/** One that stands on its own: an item, a message, a send (a folder sent to a machine is no send). */
const isResult = (b: Json) =>
  b.kind === "tool" && OUTCOME_TOOL.test(toolName(b)) && typeof inputOf(b).folder !== "string"
const isOutcome = (b: Json) => {
  if (isResult(b)) {
    return true
  }
  const name = toolName(b)
  return name === "Bash" && OUTCOME_SHELL.test(str(inputOf(b).command))
}

/** What changes a file: an edit, or a shell command that writes one. */
const EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"])
export const WRITES =
  /\bcat\s*>|<<-?\s*['"]?\w+['"]?\s*>|\bsed\s+-i|\bperl\s+-pi|\btee\s|\.write(?:_text)?\(/u
const isChange = (b: Json) =>
  EDITS.has(str(b.name)) || (toolName(b) === "Bash" && WRITES.test(str(inputOf(b).command)))

/**
 * A loop that sleeps between looks: polling, where an event or a watch belongs. Read as the guard
 * reads it (`sleeps`: a `sleep` run inside the loop's body), so a `sleep` after a loop's `done`
 * isn't one (Dec 18: `while read d; do rm …; done < f; sleep 20` was raised).
 */
const WATCH = /\bwatch\s+-n\b/u
/** A here-document's body: a script written to a file, not run in the turn. */
const HEREDOC = /<<-?\s*(?<q>['"]?)(?<tag>\w+)\k<q>[\s\S]*?\n\s*\k<tag>\b/gu
const isPoll = (b: Json) => {
  const name = toolName(b)
  const command = str(inputOf(b).command).replaceAll(HEREDOC, "")
  return (name === "Bash" || name.endsWith("_exec")) && (sleeps(command) || WATCH.test(command))
}

/** What the agent itself did in a turn; the rest was sent to it (its start, a steer, a wake). */
const OWN = new Set(["text", "tool", "result"])

/**
 * Whether a turn's host never took it up: nothing of the agent's own in it, nor its program's word
 * that it began (`turn.begun`). Its first output is no sign: Dec 21, three turns began within a
 * second, then compacted their sessions for 3 min in silence, and were raised as never begun.
 */
const unbegunOf = (db: Database, inTurn: readonly Entry[], upto: number) => {
  const [first] = inTurn
  return (
    first?.body.kind === "user" &&
    !inTurn.some((e) => OWN.has(str(e.body.kind))) &&
    db
      .query(
        `SELECT 1 FROM events WHERE type = ? AND seq > ? AND seq <= ?
           AND json_extract(payload, '$.turn') = ? LIMIT 1`,
      )
      .get(TurnBegun.type, first.seq, upto, first.turn) === null
  )
}

/**
 * When what a task started last moved, since its own last step. Dec 26: a task that ended its step on
 * words, its turn open for a 20 min suite or nine subagents at work, was raised as stalled each time.
 */
const movedOf = (db: Database, thread: ThreadId, since: number, upto: number) =>
  db
    .query<{ time: number }, [string, number, number, string]>(
      `SELECT time FROM events WHERE type = ? AND seq > ? AND seq <= ?
         AND json_extract(payload, '$.thread') = ? ORDER BY seq DESC LIMIT 1`,
    )
    .get(TurnMoved.type, since, upto, thread)?.time ?? null

/** How long a call in flight may take before its task reads as idle. */
const allowance = (b: Json) => {
  const name = toolName(b)
  const input = inputOf(b)
  if (name === "Agent" || name === "Task") {
    return SUBAGENT_MS
  }
  if (name === "Bash") {
    return input.run_in_background === true ? 0 : (num(input.timeout) ?? 120_000)
  }
  if (name.endsWith("_exec")) {
    return (num(input.timeout_s) ?? 0) * 1000
  }
  if (name.includes("wait")) {
    return (num(input.minutes) ?? 2) * MIN
  }
  return 0
}

export const ITEM = /\bi-[0-9a-f]{10}\b/gu
/** Files most changes touch, which say nothing about the work. */
const SHARED_FILES = /(?:^|\/)(?:package\.json|bun\.lock|Cargo\.(?:toml|lock)|[A-Z]+\.md)$/u
/** A file from its repository's root: worktrees and checkouts of one repository name it the same. */
const rooted = (file: string) =>
  file.replace(/^.*?\/(?:worktrees\/[^/]+|code\/[^/]+|\.switch\/src|tmp\/[^/]+)\//u, "")

/** What an act on an item answers once it took, naming the item. */
export const ACTED = /^\{"(?:(?:opened|revised|revising)":true,"id|closed)":"(?<item>[^"]+)"/u
const ACT_TOOL = /(?:^|_)(?:action_item|close_item)$/u

/**
 * The items a task itself put up, revised, took back or closed, by its calls' answers. Reading one,
 * waiting on it or naming it in a message is no work on it, nor is an act on one already closed
 * (Dec 25: siblings that had each looked up their parent's closed card were raised as the same work).
 */
const workedOf = (db: Database, all: readonly Entry[]) => {
  const worked = new Set<string>()
  const acts = new Map(
    all
      .filter((e) => e.body.kind === "tool" && ACT_TOOL.test(toolName(e.body)))
      .map((e) => [str(e.body.id), e]),
  )
  if (acts.size === 0) {
    return worked
  }
  const output = db.query<{ output: string | null }, [number]>(
    "SELECT substr(json_extract(body, '$.output'), 1, 200) AS output FROM thread_items WHERE seq = ?",
  )
  for (const e of all) {
    const act = e.body.kind === "result" ? acts.get(str(e.body.id)) : undefined
    const item = act && ACTED.exec(output.get(e.seq)?.output ?? "")?.groups?.item
    if (act === undefined || item === undefined) {
      continue
    }
    // Closing one that's closed already answers the same as closing it.
    const late =
      toolName(act.body).endsWith("close_item") &&
      db.query("SELECT 1 FROM action_items WHERE id = ? AND closed_at < ?").get(item, act.time) !==
        null
    if (!late) {
      worked.add(item)
    }
  }
  return worked
}

/** What a task works on: the items it acted on (`workedOf`), the files it changed. */
interface Work {
  readonly worked: readonly string[]
  readonly files: readonly string[]
}

/** What two tasks both work on. */
export const anchorsOf = (a: Work, b: Work) => ({
  items: a.worked.filter((i) => b.worked.includes(i)),
  files: a.files.filter((x) => b.files.includes(x)),
})
const anchored = (x: { readonly items: readonly string[]; readonly files: readonly string[] }) =>
  x.items.length > 0 || x.files.length > 0
const anchorText = (x: { readonly items: readonly string[]; readonly files: readonly string[] }) =>
  [
    x.items.length > 0 ? `items ${x.items.join(", ")}` : "",
    x.files.length > 0 ? `files ${x.files.slice(0, 5).join(", ")}` : "",
  ]
    .filter((w) => w !== "")
    .join(" and ")

/** A running task as the supervisor reads it. */
export interface Watched {
  readonly thread: ThreadId
  readonly parent: ThreadId | null
  readonly title: string
  readonly space: SpaceId
  readonly host: string | null
  readonly brief: string
  /** What it last said it's doing. */
  readonly said: string
  /** The items its calls, or what it was sent, name. */
  readonly items: readonly string[]
  /** The items it acted on itself (`workedOf`). */
  readonly worked: readonly string[]
  /** The files it changed, from its repository's root. */
  readonly files: readonly string[]
  readonly startedAt: number
  /** When its current run began (`runOf`): its pace counts from here. */
  readonly runAt: number
  readonly turnAt: number
  /** Its host never took its turn up (`unbegunOf`). */
  readonly unbegun: boolean
  readonly lastAt: number
  readonly lastWhat: string
  /** When a subagent or a command of its last moved since its last step (`turn.moved`). */
  readonly movedAt: number | null
  readonly pending: { readonly name: string; readonly at: number; readonly allow: number } | null
  readonly outcomeAt: number | null
  /** How many results it has shown: items closed or put up, messages, sends, commits. */
  readonly outcomes: number
  /** Its latest subagent's call: fanning out. */
  readonly fannedAt: number | null
  /** When it started each subagent. */
  readonly subagents: readonly number[]
  /** When it showed each result that stands on its own (an item, a message, a send), not a commit. */
  readonly outcomeTimes: readonly number[]
  /** Its expectations, from set to closed (or now): waiting on a watch, not working. */
  readonly waits: readonly (readonly [number, number])[]
  /** Its long calls (a suite, a job on a box), from start to answer (or now). */
  readonly busy: readonly (readonly [number, number])[]
  /** Its subagents at work, from start to answer (or as long as one may take). */
  readonly fanned: readonly (readonly [number, number])[]
  /** When it first changed a file since its last result: what it holds. */
  readonly changedAt: number | null
  /** When it was last raised for its pace. */
  readonly pacedAt: number | null
  /** Raised as serial lately, and how many times as batching (`SEEN_MS`). */
  readonly serialSeen: boolean
  readonly batchings: number
}

export interface Queued {
  readonly parent: ThreadId | null
  readonly thread: ThreadId
  readonly title: string
  readonly space: SpaceId
  readonly since: number
  readonly status: string
}

export interface Poll {
  readonly thread: ThreadId
  readonly title: string
  readonly space: SpaceId
  readonly tool: string
  readonly at: number
  readonly command: string
  readonly background: boolean
  readonly machine: string
}

const clip = (text: string, n: number) => {
  const flat = text.replaceAll(/\s+/gu, " ").trim()
  return flat.length > n ? `${flat.slice(0, n)}…` : flat
}

const whatOf = (b: Json) => {
  const kind = str(b.kind)
  if (kind === "tool") {
    const input = inputOf(b)
    const cmd = str(input.command)
    return `${toolName(b)}${cmd === "" ? "" : ` \`${clip(cmd, 80)}\``}`
  }
  if (kind === "result") {
    return "a tool's result"
  }
  if (kind === "text") {
    return `saying "${clip(str(b.text), 80)}"`
  }
  return kind
}

type Span = readonly [number, number]

/** What a run spent on long calls, and its subagents' work, by its calls and their answers. */
const spansOf = (run: readonly Entry[], now: number) => {
  const answers = new Map(
    run.filter((e) => e.body.kind === "result").map((e) => [str(e.body.id), e.time]),
  )
  const busy: Span[] = []
  const fanned: Span[] = []
  for (const e of run) {
    if (e.body.kind !== "tool") {
      continue
    }
    const end = answers.get(str(e.body.id)) ?? now
    if (e.body.name === "Agent" || e.body.name === "Task") {
      const started = end - e.time < STARTED_MS
      fanned.push([e.time, started ? Math.min(e.time + SUBAGENT_MS, now) : end])
    } else if (inputOf(e.body).run_in_background === true) {
      busy.push([e.time, Math.min(e.time + BACKGROUND_MS, now)])
    } else if (end - e.time >= LONG_CALL_MS) {
      busy.push([e.time, end])
    }
  }
  return { busy, fanned }
}

const watchedOf = (db: Database, t: TaskRow, upto: number, now: number): Watched | null => {
  const all = entriesOf(db, t.thread, upto)
  const [first] = all
  const last = all.at(-1)
  if (!first || !last) {
    return null
  }
  const { turn } = last
  const inTurn = all.filter((e) => e.turn === turn)
  const answered = new Set(
    inTurn.filter((e) => e.body.kind === "result").map((e) => str(e.body.id)),
  )
  const open = inTurn.findLast((e) => e.body.kind === "tool" && !answered.has(str(e.body.id)))
  const run = runOf(db)(t.thread, upto)
  // Its pace is this run's: results and subagents of a run before it are done with.
  const mine = all.filter((e) => e.seq >= run.seq)
  const outcome = mine.findLast((e) => e.body.kind === "tool" && isOutcome(e.body))
  const said = all.findLast((e) => e.body.kind === "text")
  const fans = mine.filter(
    (e) => e.body.kind === "tool" && (e.body.name === "Agent" || e.body.name === "Task"),
  )
  const fanned = fans.at(-1)
  const outcomeTimes = mine.filter((e) => isResult(e.body)).map((e) => e.time)
  const changed = mine.find(
    (e) => e.body.kind === "tool" && isChange(e.body) && e.time > (outcome?.time ?? 0),
  )
  const raised = db
    .query<{ id: string; at: number }, [string, number]>(
      `SELECT id, raised_at AS at FROM surprises WHERE thread = ? AND raised_at <= ?
         AND (id LIKE 'task:serial:%' OR id LIKE 'task:batching:%')`,
    )
    .all(t.thread, now)
  const lately = raised.filter((x) => now - x.at < SEEN_MS)
  const named = new Set<string>()
  for (const e of all) {
    if (e.body.kind === "tool" || e.body.kind === "user") {
      for (const m of JSON.stringify(e.body.kind === "user" ? e.body.text : e.body.input).matchAll(
        ITEM,
      )) {
        named.add(m[0])
      }
    }
  }
  const files = new Set(
    all.flatMap((e) => {
      if (e.body.kind !== "tool" || !EDITS.has(str(e.body.name))) {
        return []
      }
      const input = inputOf(e.body)
      const file = rooted(str(input.file_path) || str(input.notebook_path))
      return file === "" || SHARED_FILES.test(file) ? [] : [file]
    }),
  )
  return {
    thread: t.thread,
    parent: t.parent,
    title: t.title,
    space: spaceOfWork(db, t.thread) ?? HOME,
    host: t.host,
    brief: clip(str(first.body.text), 700),
    said: said ? clip(str(said.body.text), 400) : "",
    items: [...named].slice(0, 20),
    worked: [...workedOf(db, all)],
    files: [...files].slice(0, 200),
    startedAt: first.time,
    runAt: run.time,
    turnAt: inTurn[0]?.time ?? last.time,
    unbegun: unbegunOf(db, inTurn, upto),
    lastAt: last.time,
    lastWhat: whatOf(last.body),
    movedAt: movedOf(db, t.thread, last.seq, upto),
    pending: open
      ? { name: toolName(open.body), at: open.time, allow: allowance(open.body) }
      : null,
    outcomeAt: outcome ? outcome.time : null,
    outcomes: mine.filter((e) => e.body.kind === "tool" && isOutcome(e.body)).length,
    fannedAt: fanned ? fanned.time : null,
    subagents: fans.map((e) => e.time),
    outcomeTimes,
    waits: db
      .query<{ set_at: number; closed_at: number | null }, [string, number]>(
        "SELECT set_at, closed_at FROM expectations WHERE thread = ? AND set_at <= ?",
      )
      .all(t.thread, now)
      .map((w) => [w.set_at, Math.min(w.closed_at ?? now, now)] as const),
    ...spansOf(mine, now),
    changedAt: changed?.time ?? null,
    pacedAt: raised.length === 0 ? null : Math.max(...raised.map((x) => x.at)),
    serialSeen: lately.some((x) => x.id.startsWith(`${PREFIX}serial:`)),
    batchings: lately.filter((x) => x.id.startsWith(`${PREFIX}batching:`)).length,
  }
}

interface TaskRow {
  readonly thread: ThreadId
  readonly parent: ThreadId | null
  readonly title: string
  readonly status: string
  readonly host: string | null
  readonly ended_at: number
}

const taskRows = (db: Database) =>
  db
    .query<TaskRow, []>(
      "SELECT thread, parent, title, status, host, ended_at FROM threads WHERE thread LIKE 'task-%' AND parent IS NOT NULL",
    )
    .all()

/** Tasks waiting for a host: what waits for them, with nothing running to take it in. */
const queuedOf = (db: Database, rows: readonly TaskRow[]): Queued[] => {
  const oldest = db.query<{ time: number | null }, [string]>(
    "SELECT min(e.time) AS time FROM thread_waiting w JOIN events e ON e.seq = w.seq WHERE w.thread = ?",
  )
  return rows.flatMap((t) => {
    if (t.status === "running" || t.status === "limited") {
      return []
    }
    const since = oldest.get(t.thread)?.time ?? null
    return since === null
      ? []
      : [
          {
            thread: t.thread,
            parent: t.parent,
            title: t.title,
            space: spaceOfWork(db, t.thread) ?? HOME,
            since,
            status: t.status,
          },
        ]
  })
}

/** What a refused call answers: a hook's or the harness's refusal, so the command never ran. */
const REFUSED = /^(?:PreToolUse:\S+ hook error|<tool_use_error>)/u

/**
 * Whether a loop's call is over by its result: one in the turn's own shell once answered, one in
 * the background never (it outlives its turn), unless refused, as it never ran (Dec 8: the guard
 * refused a background loop and the supervisor raised it anyway).
 */
const over = (input: Json, result: { body: string } | null) => {
  if (result === null) {
    return false
  }
  if (input.run_in_background !== true) {
    return true
  }
  const body: unknown = JSON.parse(result.body)
  return isJson(body) && REFUSED.test(str(body.output).trimStart())
}

/** A machine's sleep loops as its host last listed them by `upto`, bared (loops.ts); null if never. */
const loopsOn = (db: Database, machine: string, upto: number) => {
  const row = db
    .query<{ commands: string; time: number }, [string, string, number]>(
      `SELECT json_extract(payload, '$.commands') AS commands, time FROM events
       WHERE type = ? AND json_extract(payload, '$.machine') = ? AND seq <= ?
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(HostLoops.type, machine, upto)
  if (!row) {
    return null
  }
  const commands: unknown = JSON.parse(row.commands)
  return {
    at: row.time,
    commands: Array.isArray(commands) ? commands.map((c) => bare(str(c))) : [],
  }
}

/**
 * Whether a loop a task ran at `at` on `machine` still runs: on the list its machine's host last
 * sent, by its first words, bared. A list sent before the loop began doesn't know it yet, nor a
 * machine whose host never sent one: a loop that new counts as running for a host's look or two.
 */
const liveness = (db: Database, now: number, upto = Number.MAX_SAFE_INTEGER) => {
  const lists = new Map<string, ReturnType<typeof loopsOn>>()
  return (machine: string, command: string, at: number) => {
    if (!lists.has(machine)) {
      lists.set(machine, loopsOn(db, machine, upto))
    }
    const list = lists.get(machine) ?? null
    if (list === null || list.at < at) {
      return now - at < 3 * LOOPS_MS
    }
    const needle = bare(command).slice(0, 160)
    return list.commands.some((c) => c.includes(needle))
  }
}

/**
 * Open poll surprises whose loops are all gone: each loop the task left, in the background or
 * unanswered, no longer runs (`liveness`).
 */
const goneOf = (
  db: Database,
  open: readonly { id: string; thread: string | null }[],
  now: number,
  upto: number,
) => {
  const tools = db.query<{ seq: number; body: string; time: number }, [string, number]>(
    `SELECT i.seq, i.body, e.time FROM thread_items i JOIN events e ON e.seq = i.seq
     WHERE i.thread = ? AND i.seq <= ? AND i.body LIKE '%sleep%' ORDER BY i.seq`,
  )
  const answered = db.query<{ body: string }, [string, number, number, string]>(
    `SELECT body FROM thread_items WHERE thread = ? AND seq > ? AND seq <= ?
       AND json_extract(body, '$.kind') = 'result' AND json_extract(body, '$.id') = ? LIMIT 1`,
  )
  const host = db.query<{ host: string | null }, [string]>(
    "SELECT host FROM threads WHERE thread = ?",
  )
  const live = liveness(db, now, upto)
  return open.flatMap((s) => {
    if (s.thread === null || !s.id.startsWith(`${PREFIX}poll:`)) {
      return []
    }
    const { thread } = s
    const ranOn = (host.get(thread)?.host ?? "").split(":")[0] ?? ""
    const running = tools.all(thread, upto).some((r) => {
      const body: unknown = JSON.parse(r.body)
      if (!isJson(body) || body.kind !== "tool" || !isPoll(body)) {
        return false
      }
      const input = inputOf(body)
      if (over(input, answered.get(thread, r.seq, upto, str(body.id)))) {
        return false
      }
      const machine = /^macos-(?<machine>.+)_exec$/u.exec(toolName(body))?.groups?.machine ?? ranOn
      return live(machine, str(input.command), r.time)
    })
    return running ? [] : [s.id]
  })
}

/** Loops a task ran in its shell lately that sleep between looks. */
const pollsOf = (db: Database, rows: readonly TaskRow[], now: number, upto: number): Poll[] => {
  const recent = db.query<
    { seq: number; body: string; time: number },
    [string, number, number, number]
  >(
    `SELECT i.seq, i.body, e.time FROM thread_items i JOIN events e ON e.seq = i.seq
     WHERE i.thread = ? AND i.seq <= ? AND i.seq >= ? AND e.time > ? AND i.body LIKE '%sleep%'
     ORDER BY i.seq`,
  )
  const run = runOf(db)
  const answered = db.query<{ body: string }, [string, number, string]>(
    `SELECT body FROM thread_items WHERE thread = ? AND seq > ?
       AND json_extract(body, '$.kind') = 'result' AND json_extract(body, '$.id') = ? LIMIT 1`,
  )
  const live = liveness(db, now, upto)
  return rows.flatMap((t) => {
    if (t.status !== "running" && t.status !== "limited" && t.ended_at < now - POLL_BACK_MS) {
      return []
    }
    return recent.all(t.thread, upto, run(t.thread, upto).seq, now - POLL_BACK_MS).flatMap((r) => {
      const body: unknown = JSON.parse(r.body)
      if (!isJson(body) || body.kind !== "tool" || !isPoll(body)) {
        return []
      }
      const input = inputOf(body)
      if (over(input, answered.get(t.thread, r.seq, str(body.id)))) {
        return []
      }
      const name = toolName(body)
      const exec = /^macos-(?<machine>.+)_exec$/u.exec(name)
      const machine = exec?.groups?.machine ?? (t.host ?? "").split(":")[0] ?? ""
      // Only a loop still running is news: one long gone, or one from before a restart, isn't
      // (Dec 8: loops from 12:50 to 14:00, all gone, were raised again after a deploy at 15:49).
      if (!live(machine, str(input.command), r.time)) {
        return []
      }
      return [
        {
          thread: t.thread,
          title: t.title,
          space: spaceOfWork(db, t.thread) ?? HOME,
          tool: str(body.id),
          at: r.time,
          command: clip(str(input.command), 400),
          background: input.run_in_background === true,
          machine,
        },
      ]
    })
  })
}

/** The thread `from` and every thread above it. */
const lineageOf = (rows: readonly TaskRow[], from: ThreadId) => {
  const byId = new Map(rows.map((r) => [r.thread, r]))
  const out = new Set<string>()
  let at: string | null = from
  while (at !== null && !out.has(at)) {
    out.add(at)
    at = byId.get(ThreadId.make(at))?.parent ?? null
  }
  return out
}

const OVERLAP = `${PREFIX}overlap:`
const isPace = (id: string) =>
  id.startsWith(`${PREFIX}serial:`) || id.startsWith(`${PREFIX}batching:`)

/** Whether a task has shown a result, or started a subagent, since `at`. */
const movedSince = (db: Database, thread: ThreadId, at: number, upto: number) =>
  entriesOf(db, thread, upto).some(
    (e) =>
      e.time > at &&
      e.body.kind === "tool" &&
      (isOutcome(e.body) || e.body.name === "Agent" || e.body.name === "Task"),
  )

export interface Facts {
  readonly running: readonly Watched[]
  readonly queued: readonly Queued[]
  readonly polls: readonly Poll[]
  /** Pairs of running tasks where neither is above the other, not raised as the same work before. */
  readonly pairs: readonly (readonly [ThreadId, ThreadId])[]
  /** Open supervisor surprises, and the tasks they're about that no longer go on. */
  readonly open: readonly string[]
  readonly over: readonly string[]
  /** Open poll surprises whose loops no longer run. */
  readonly gone: readonly string[]
  /** Tasks waiting or blocked on what can't fire, or on what holds already (held.ts). */
  readonly held?: readonly Held[]
  /** Tasks cut off partway that nothing carried on (cut.ts). */
  readonly cut?: readonly Cut[]
}

/**
 * What the supervisor reads, as of `now` and the log up to `upto`. `running` names the tasks to read
 * as running (a look back at a past moment); by default, the ones whose status says so.
 */
export const factsOf = (
  db: Database,
  now: number,
  upto = Number.MAX_SAFE_INTEGER,
  running?: readonly string[],
): Facts => {
  const rows = taskRows(db)
  const live = rows.filter((r) =>
    running === undefined ? r.status === "running" : running.includes(r.thread),
  )
  const watched = live.flatMap((r) => watchedOf(db, r, upto, now) ?? [])
  const settled = db.query("SELECT 1 FROM surprises WHERE id = ? AND status != 'open'")
  const pairs: (readonly [ThreadId, ThreadId])[] = []
  for (const [i, a] of watched.entries()) {
    const above = lineageOf(rows, a.thread)
    for (const b of watched.slice(i + 1)) {
      // Only two tasks that both act on one thing (an item, a file) can be the same work: a shared
      // topic isn't, nor an item both only heard of.
      if (
        !above.has(b.thread) &&
        !lineageOf(rows, b.thread).has(a.thread) &&
        anchored(anchorsOf(a, b)) &&
        // One raised and closed since was seen and answered (Dec 21: a pair with its split agreed was
        // raised again each time one of the two resumed).
        settled.get(`${PREFIX}overlap:${pairKey(a.thread, b.thread)}`) === null
      ) {
        pairs.push([a.thread, b.thread])
      }
    }
  }
  const going = new Set<string>(
    running ??
      rows.filter((r) => r.status === "running" || r.status === "limited").map((r) => r.thread),
  )
  const open = openSurprises(db)
    .filter((s) => s.id.startsWith(PREFIX))
    .map((s) => ({ id: s.id, thread: s.thread, raisedAt: s.raisedAt }))
  return {
    running: watched,
    queued: queuedOf(db, rows),
    polls: pollsOf(db, rows, now, upto),
    pairs,
    open: open.map((s) => s.id),
    // A finding about a task that's over, or (its pace) one that has shown a result or fanned out
    // since: resolved. A poll stays its while the loop may still run past the task's end.
    over: open
      .filter(
        (s) =>
          s.thread !== null &&
          !s.id.startsWith(`${PREFIX}poll:`) &&
          !RESTING.some((p) => s.id.startsWith(p)) &&
          (!going.has(s.thread) ||
            (s.id.startsWith(OVERLAP) &&
              s.id
                .slice(OVERLAP.length)
                .split("|")
                .some((t) => !going.has(t))) ||
            (isPace(s.id) && movedSince(db, s.thread, s.raisedAt, upto))),
      )
      .map((s) => s.id),
    gone: goneOf(db, open, now, upto),
  }
}

const factsRead = defineRead("core/supervise/facts", (db, now: number) => ({
  ...factsOf(db, now),
  held: heldOf(db, now),
  cut: cutsOf(db, now),
}))

export interface Finding {
  /** Who can act on it. The surprise itself tracks the task, not the thread woken. */
  readonly wake: ThreadId
  readonly id: string
  readonly task: ThreadId
  readonly space: SpaceId
  readonly text: string
}

const link = (t: { readonly thread: string; readonly title: string }) =>
  `[${t.title}](switchboard://thread/${t.thread})`
const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
const mins = (ms: number) => `${Math.round(ms / MIN)} min`
const ACT =
  "Read it (task_status), then steer it (task_steer), merge it into the other, or cancel it (task_cancel). Nothing here is the user's."

const finding = (
  t: { readonly thread: ThreadId; readonly space: SpaceId },
  id: string,
  text: string,
  wake = threadOf(t.space),
): Finding => ({
  wake,
  id: `${PREFIX}${id}`,
  task: t.thread,
  space: t.space,
  text,
})

const taskParent = (t: Pick<Watched, "parent">) =>
  t.parent !== null && t.parent.startsWith("task-") ? t.parent : undefined

/** The task integrating this part can get it moving again, not the space. */
const progress = (t: Pick<Watched, "thread" | "parent" | "space">, id: string, text: string) =>
  finding(t, id, text, taskParent(t))

/** Of the time from `from` to `now`, what a task spent working: not waiting on a watch of its own. */
export const working = (from: number, now: number, waits: Watched["waits"]) => {
  let waited = 0
  let at = from
  for (const [a, b] of [...waits].toSorted((x, y) => x[0] - y[0])) {
    const start = Math.max(a, at)
    const end = Math.min(b, now)
    if (end > start) {
      waited += end - start
      at = end
    }
  }
  return now - from - waited
}

/** One running task's findings: never begun, stalled, walking its list alone, holding results. */
const ofTask = (t: Watched, now: number, shows: number): Finding[] => {
  if (t.unbegun) {
    return now - t.turnAt >= QUEUED_MS
      ? [
          progress(
            t,
            `unclaimed:${t.thread}:${t.turnAt}`,
            `${link(t)} was placed on ${t.host ?? "no host"} ${mins(now - t.turnAt)} ago and that host never began it. ${ACT}`,
          ),
        ]
      : []
  }
  const out: Finding[] = []
  const stillSince = t.movedAt ?? t.lastAt
  const idle = now - stillSince
  if (idle >= IDLE_MS + (t.pending?.allow ?? 0)) {
    const inside =
      t.pending === null
        ? `its last step was ${t.lastWhat}`
        : `it's been inside ${t.pending.name} since ${clock(t.pending.at)}, past what that call takes`
    out.push(
      progress(
        t,
        `stalled:${t.thread}:${stillSince}`,
        `${link(t)} has done nothing for ${mins(idle)} on ${t.host ?? "no host"}: ${inside}. ${ACT}`,
      ),
    )
  }
  return shows < SHOWS_AT ? out : [...out, ...ofPace(t, now)]
}

/** Its pace was raised lately: its space steered it, and the steer takes time (Dec 8: a task raised as
 * batching at 14:31 was raised as serial at 14:33). */
const cooling = (t: Watched, now: number) =>
  t.pacedAt !== null && now - t.pacedAt < PACE_COOLDOWN_MS

/**
 * How long a task has shown results one after another alone, or null when it isn't walking.
 */
const walking = (t: Watched, now: number) => {
  if (cooling(t, now) || t.serialSeen || now - t.lastAt >= 2 * MIN) {
    return null
  }
  // Waiting on a watch of its own (a deploy landing) or in a long call is no walking (Dec 8: a task
  // that had fanned out ten subagents, then waited on its deploy, was raised as serial).
  if (t.waits.some(([, until]) => until >= now)) {
    return null
  }
  const alone = Math.max(t.fannedAt ?? 0, t.runAt)
  const solo = working(alone, now, [...t.waits, ...t.busy])
  // Walking a list shows as results one after another; a chain of dependent steps (a change, its
  // deploy, its check) shows none until its end, and isn't serial (Dec 8: it fired on a code task
  // waiting on its deploy). Only results that stand on their own count: commits, merges and pushes
  // are one change's steps (Dec 21: builds that merged main three times in 5 min were raised).
  // Each subagent still at work lands as about one result of its own (its branch merged, its item
  // closed): those are its, not the task's walking. A background one's end the log never sees.
  const theirs = t.subagents.filter((at) => now - at < SUBAGENT_MS).length
  const walked = t.outcomeTimes.filter((at) => at >= alone).length - theirs
  return solo >= SERIAL_MS && walked >= WALKED ? solo : null
}

/** A task's pace: a list walked alone, or results held for a batch. */
const ofPace = (t: Watched, now: number): Finding[] => {
  const out: Finding[] = []
  const solo = walking(t, now)
  if (solo !== null) {
    out.push(
      finding(
        t,
        `serial:${t.thread}`,
        `${link(t)} has walked its list of independent items one at a time for ${mins(solo)}, with no subagent. Steer it (task_steer) to fan what's left out to parallel subagents in one message, one item or a small batch each, each with its own browser session if it browses, keeping the committal and item calls itself, made as each report lands.`,
      ),
    )
  }
  if (cooling(t, now)) {
    return out
  }
  // Time in a long call, waiting on a watch of its own, or with subagents at work is no holding of
  // results; and before its first change it has none to hold (Dec 21: tasks still reading their
  // code, in an 8 min suite on a box, or with eight subagents out were raised).
  const off = [...t.waits, ...t.busy, ...t.fanned]
  const since = t.outcomeAt ?? t.runAt
  const again = 2 ** t.batchings
  const quiet = working(since, now, off)
  const held = t.changedAt === null ? 0 : working(t.changedAt, now, off)
  // A part reports to the task integrating it. Even a positive model judgment about separate
  // results doesn't mean anyone waits on each edit (Dec 24: five parts of one build in 15 min).
  const parent = taskParent(t)
  const limit = parent || t.changedAt === null ? LONG_QUIET_MS : QUIET_MS
  if ((t.changedAt === null ? quiet : held) >= limit * again) {
    const evidence = `${link(t)} has worked ${mins(quiet)} since it last showed anything (no item closed or put up, no message, no commit)${held > 0 ? `, ${mins(held)} of it on changes not committed` : ""}`
    out.push(
      finding(
        t,
        `batching:${t.thread}:${since}`,
        parent
          ? `${evidence}. Check its progress (task_status) and steer it (task_steer) if it needs help finishing its part.`
          : `${evidence}, though its goal shows one result at a time: it's holding results for a batch. Steer it to finish and show each as it's done (task_steer); the user waits on each.`,
        parent,
      ),
    )
  }
  return out
}

/**
 * Pairs the model judged the same work: the newer is the duplicate. Two parts of one task are that
 * task's to settle, as it split the work; any others, the newer's space's.
 */
const overlaps = (f: Facts, same: ReadonlyMap<string, number>): Finding[] => {
  const byId = new Map(f.running.map((t) => [t.thread, t]))
  return f.pairs.flatMap(([a, b]) => {
    const ta = byId.get(a)
    const tb = byId.get(b)
    if ((same.get(pairKey(a, b)) ?? 0) < SAME_AT || !ta || !tb) {
      return []
    }
    const [old, dup] = ta.startedAt <= tb.startedAt ? [ta, tb] : [tb, ta]
    const touch = `; both work on ${anchorText(anchorsOf(dup, old))}`
    const parent = dup.parent === old.parent ? taskParent(dup) : undefined
    return [
      finding(
        dup,
        `overlap:${pairKey(a, b)}`,
        `${link(dup)} (space ${dup.space}) is making the same thing as ${link(old)} (space ${old.space}), started ${mins(dup.startedAt - old.startedAt)} earlier${touch}. One goes on: steer the other's findings into it (task_steer reaches a task in any space) and cancel the other, or tell each its part.`,
        parent,
      ),
    ]
  })
}

/** Each task's loops, as one finding named by its latest: a new loop is news again. */
const pollings = (polls: readonly Poll[]): Finding[] =>
  [...Map.groupBy(polls, (p) => p.thread).values()].flatMap((ps) => {
    const last = ps.at(-1)
    if (!last) {
      return []
    }
    const loops = ps
      .slice(-3)
      .map(
        (p) =>
          `on ${p.machine || "its machine"} at ${clock(p.at)}${p.background ? ", in the background" : ""}: \`${p.command}\``,
      )
      .join("; ")
    const count = ps.length === 1 ? "a loop" : `${ps.length} loops`
    return [
      finding(
        last,
        `poll:${last.thread}:${last.tool}`,
        `${link(last)} left ${count} that sleep and poll, which Switch doesn't allow (a background one outlives its turn): ${loops}. Kill any still running by its exact pid on its machine (ps there, by its command line; never by a pattern), then steer the task to wait on an event instead: expect with when on the record it waits for (a deploy's \`deploy.landed\`, an item, a script's event), or a script that fires one.`,
      ),
    ]
  })

/** What the facts show, with the decision model's judgments: `same` per pair, `shows` per task. */
export const findingsOf = (
  f: Facts,
  now: number,
  same: ReadonlyMap<string, number>,
  shows: ReadonlyMap<string, number>,
): Finding[] => [
  ...f.running.flatMap((t) => ofTask(t, now, shows.get(t.thread) ?? 0)),
  ...overlaps(f, same),
  ...f.queued
    .filter((q) => now - q.since >= QUEUED_MS)
    .map((q) =>
      progress(
        q,
        `queued:${q.thread}:${q.since}`,
        `${link(q)} has waited ${mins(now - q.since)} for a host to take its work (it reads ${q.status}); none has. See why (machines, accounts' limits) and get it a host, or cancel it.`,
      ),
    ),
  ...pollings(f.polls),
  ...(f.held ?? []).map((h) => progress(h, `held:${h.thread}:${h.since}`, heldText(h, now))),
  ...(f.cut ?? []).map((c) => progress(c, `cut:${c.thread}:${c.since}`, cutText(c, now))),
]

/** Open ones whose finding is gone: a held wait that fires, a stalled task that moved, one begun. */
export const liftedOf = (f: Facts, found: readonly Finding[]) => {
  const still = new Set(found.map((x) => x.id))
  return f.open.filter((id) => WHILE.some((p) => id.startsWith(p)) && !still.has(id))
}

export const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`)

const GUIDE =
  "You read the tasks an AI assistant has running for one person, each with its brief and what it last said. Answer each question about them."

const card = (t: Watched, n: number) =>
  `Task ${n} (${t.thread}, space ${t.space}): "${t.title}"\nBrief: ${t.brief}\nLast said: ${t.said || "nothing yet"}${t.items.length > 0 ? `\nItems it touched: ${t.items.join(", ")}` : ""}`

const SAME =
  "Do tasks 1 and 2 work the same problem themselves: both fixing the same fault, resolving the same item, changing the same files for the same end, so finishing one would do or undo part of the other? A task that only mentions the other's item, or needs what the other makes (signs in an account the other's code uses), doesn't. Sharing a topic, a machine, an extension, a repository or an area of work (an audit beside a fix) doesn't."
const SHOWS =
  "Is this task's goal made of separate pieces whose results each show outside the task as it finishes them (items in the user's queue closed or put up, messages sent, several fixes each committed), so they should appear one at a time rather than together at the end? A single build, fix, investigation or report is not."

const yesNo = (instructions: string): Question => ({
  instructions,
  choices: [{ value: "yes" }, { value: "no" }],
  predicate: true,
})

/** The decision model's judgments for what it hasn't judged: pairs' sameness, tasks' showing. */
export const judge = (f: Facts, same: Map<string, number>, shows: Map<string, number>) =>
  Effect.gen(function* judging() {
    const models = yield* Models
    const byId = new Map(f.running.map((t) => [t.thread, t]))
    // Each pair on its own, with only its two tasks before the model: read among all the running
    // ones, every pair blurred into the rest.
    for (const [a, b] of f.pairs) {
      const ta = byId.get(a)
      const tb = byId.get(b)
      if (!ta || !tb || same.has(pairKey(a, b))) {
        continue
      }
      const item = `${card(ta, 1)}\n\n${card(tb, 2)}\n\nBoth work on ${anchorText(anchorsOf(ta, tb))}.`
      const d = yield* models.decide({ stable: GUIDE, item }, { same: yesNo(SAME) })
      same.set(pairKey(a, b), d.answers.same?.probabilities.yes ?? 0)
    }
    const index = new Map(f.running.map((t, i) => [t.thread, i + 1]))
    const tasks = f.running.filter((t) => !shows.has(t.thread))
    if (tasks.length === 0) {
      return
    }
    const questions: Record<string, Question> = {}
    for (const [i, t] of tasks.entries()) {
      questions[`t${i}`] = yesNo(`Task ${index.get(t.thread)}: ${SHOWS}`)
    }
    const item = f.running.map((t, i) => card(t, i + 1)).join("\n\n")
    const d = yield* models.decide({ stable: GUIDE, item }, questions)
    for (const [i, t] of tasks.entries()) {
      shows.set(t.thread, d.answers[`t${i}`]?.probabilities.yes ?? 0)
    }
  })

export const superviseWorker = Layer.effectDiscard(
  Effect.gen(function* supervising() {
    const brain = yield* Brain
    const sessions = yield* Sessions
    const models = yield* Models
    // Judged once each while the core runs; a restart judges again, and a raised one stays raised.
    const same = new Map<string, number>()
    const shows = new Map<string, number>()
    const waker = { threadOf, kick: sessions.kick }
    const look = Effect.gen(function* looking() {
      const now = Date.now()
      const f = yield* brain.read(factsRead, now)
      yield* Effect.ignore(Effect.provideService(judge(f, same, shows), Models, models), {
        log: "Warn",
        message: "The supervisor couldn't judge tasks",
      })
      for (const id of [...f.over, ...f.gone]) {
        yield* resolveSurprise(id)
      }
      const open = new Set(f.open)
      const found = findingsOf(f, now, same, shows)
      for (const id of liftedOf(f, found)) {
        yield* resolveSurprise(id)
      }
      for (const x of found) {
        if (open.has(x.id)) {
          continue
        }
        yield* troubledWith(
          { id: x.id, space: x.space, thread: x.task, kind: "other", text: x.text },
          waker,
          x.wake,
        )
      }
    })
    yield* Effect.forkScoped(
      look.pipe(
        Effect.ignore({ log: "Warn", message: "The supervisor's look failed" }),
        // periodic: most of what it flags is time passing with nothing done (a task stalled,
        // queued or unclaimed too long), which no event says.
        Effect.repeat(Schedule.spaced("1 minute")),
      ),
    )
  }),
)
