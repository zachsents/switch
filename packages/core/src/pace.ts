// A space's conversation never runs anything long: the user, Dec 10, after a conversation turn's
// print starts each hung ~2.5 min while his messages waited 7: "a thread that im chatting with
// should literally never be able to run anything long-running like that. thats what tasks are for".
// So in a conversation (a `space:` thread), an extension's call:
// - that runs long by its record (`tool_times`: a quarter or more of its last 30 days' calls, at
//   least 5, took past the budget) is refused up front, pointing at delegate_task;
// - else runs for at most the budget. Still going then, it's moved to a task: the turn gets its
//   answer at once and is free for the user, and the task, filed in the space, waits for the call
//   (`system_carried`, which never runs it again) and reports back there.
// Switch's own tools (the conversation's own acts: say, remember, react) run as ever, and `wait`
// gives way when the user speaks; image making is work, held as an extension's. Tasks run anything.
// A shell command in a conversation is held to the same budget by the guard hook (guard.ts): past
// it, Claude Code moves it to the background.
import type { Database } from "bun:sqlite"
import { Sessions, TurnResult, TurnTool } from "@switch/agent"
import type { DelegateArgs, TaskInfo } from "@switch/agent"
import { Brain, defineRead, on, ThreadId } from "@switch/brain"
import type { Projection } from "@switch/brain"
import type { Pace, Paced } from "@switch/gateway"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { answer, tool } from "switch-ext-kit"
import { Effect, Schema } from "effect"

import { BUDGET_MS } from "./budget.ts"
import { spaceOf } from "./context.ts"

/** A tool runs long when this share of its calls took past the budget... */
const LONG_SHARE = 0.25
/** ...out of at least this many, */
const LONG_MIN = 5
/** ...over this span. */
const SPAN_MS = 30 * 24 * 60 * 60_000
/** How long what a tool's record says holds before it's read again. */
const KNOWN_MS = 5 * 60_000
/** How long a task's wait for a carried call holds before it answers that it's still going. */
const HOLD_MS = 4 * 60_000
/** How long a carried call's result waits for its task once it's done. */
const KEPT_MS = 60 * 60_000

/** Switch's own tool that gives way when the user speaks. */
const GIVES_WAY = new Set(["autonomy_wait"])
/** Switch's own tools that are work, not the conversation's own acts. */
const OWN_WORK = new Set(["autonomy_image"])
/** The tool a task waits for a carried call with. */
export const CARRIED = "system_carried"

const seconds = (ms: number) => Math.round(ms / 1000)

/** Answers that never reached the tool's end: left out of its record. */
const REFUSED_LEAD = "runs long: a conversation doesn't start it."
const MOVED_LEAD = "was still running after"
const paced = (output: string) => output.includes(REFUSED_LEAD) || output.includes(MOVED_LEAD)

/** A call's tool by its own name: an app's, through call_tool or by its listed name; else Claude Code's. */
export const toolOf = (name: string, input: unknown) => {
  if (name.endsWith("call_tool")) {
    return typeof input === "object" &&
      input !== null &&
      "name" in input &&
      typeof input.name === "string"
      ? input.name
      : name
  }
  return name.startsWith("mcp__apps__") ? name.slice("mcp__apps__".length) : name
}

/** How long each tool's calls took, the last 30 days of them, for what runs long. */
export const toolTimes: Projection = {
  name: "tool_times",
  version: 1,
  tables: ["tool_times"],
  create: `
    CREATE TABLE tool_times (id TEXT PRIMARY KEY, tool TEXT NOT NULL, at INTEGER NOT NULL, ms INTEGER);
    CREATE INDEX tool_times_tool ON tool_times (tool, at);
    CREATE INDEX tool_times_at ON tool_times (at);`,
  on: [
    on(TurnTool, (db, p, e) => {
      db.query("INSERT OR IGNORE INTO tool_times (id, tool, at) VALUES (?, ?, ?)").run(
        p.id,
        toolOf(p.name, p.input),
        e.time,
      )
      if (e.seq % 1000 === 0) {
        db.query("DELETE FROM tool_times WHERE at < ?").run(e.time - SPAN_MS)
      }
    }),
    on(TurnResult, (db, p, e) => {
      if (paced(p.output)) {
        db.query("DELETE FROM tool_times WHERE id = ?").run(p.id)
        return
      }
      db.query("UPDATE tool_times SET ms = ? - at WHERE id = ? AND ms IS NULL").run(e.time, p.id)
    }),
  ],
  snapshot: () => null,
}

export const paceConfig = { events: [], projections: [toolTimes], commands: [] }

export interface Tally {
  readonly n: number
  readonly past: number
}

const tallyOf = (db: Database, name: string, since: number, budget: number): Tally =>
  db
    .query<Tally, [string, number, number]>(
      `SELECT count(*) AS n, coalesce(sum(ms >= ?3), 0) AS past FROM tool_times
         WHERE tool = ?1 AND at > ?2 AND ms IS NOT NULL`,
    )
    .get(name, since, budget) ?? { n: 0, past: 0 }

const tallyRead = defineRead("core/pace/tally", (db, name: string, since: number, budget: number) =>
  tallyOf(db, name, since, budget),
)

/** Whether a tool's record says it runs long. */
export const runsLong = (r: Tally) => r.n >= LONG_MIN && r.past / r.n >= LONG_SHARE

interface Carried {
  readonly thread: string
  readonly name: string
  readonly key: string
  readonly running: Promise<CallToolResult>
  done: boolean
}

/** Calls moved off a conversation, by id, until their task takes the result. */
const carried = new Map<string, Carried>()

const keyOf = (c: Paced) => `${c.thread}\n${c.name}\n${JSON.stringify(c.args)}`

const wordsOf = (r: CallToolResult) =>
  r.content.map((b) => (b.type === "text" ? b.text : "")).join("\n")

const text = (t: string, isError = false): CallToolResult => ({
  content: [{ type: "text", text: t }],
  ...(isError && { isError: true }),
})

/** A carried call's result, for the task it was handed to: waits for its end. */
export const carriedTool = tool(
  "carried",
  {
    description:
      "A call moved off a conversation to this task, by its id: waits for it to end and gives its result. The call isn't run again.",
    readOnly: true,
    input: Schema.Struct({ id: Schema.String }),
  },
  ({ id }) =>
    Effect.gen(function* waiting() {
      const c = carried.get(id)
      if (c === undefined) {
        return yield* Effect.fail(
          new Error(
            `No call ${id} is carried here: the core restarted since it moved, so whether it finished is unknown. Check what it did before running it again.`,
          ),
        )
      }
      // Claude Code ends a call silent for 5 min: one still going by then says so, to be asked again.
      const result = yield* Effect.tryPromise({
        try: async () => await Promise.race([c.running, Bun.sleep(HOLD_MS).then(() => null)]),
        catch: (error) => new Error(`${c.name} failed: ${String(error)}`),
      })
      if (result === null) {
        return `${c.name} is still running. Call ${CARRIED} with id "${id}" again to wait on.`
      }
      carried.delete(id)
      if (result.isError === true) {
        return yield* Effect.fail(new Error(`${c.name} failed: ${wordsOf(result)}`))
      }
      return handedOver(result)
    }),
)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * A carried call's result as the task reads it, whole: its data and words as they came; words alone
 * as words. Never an empty `{}` beside its words, which is all a task was shown of a carried exec's
 * output (Dec 10).
 */
export const handedOver = (result: CallToolResult) => {
  const data: unknown = result.structuredContent
  if (isRecord(data) && Object.keys(data).length > 0) {
    return answer(data, result.content)
  }
  return result.content.every((b) => b.type === "text")
    ? wordsOf(result)
    : answer({ output: wordsOf(result) }, result.content)
}

export interface PaceDeps {
  readonly tally: (name: string) => Promise<Tally>
  readonly delegate: (parent: ThreadId, args: DelegateArgs) => Promise<TaskInfo>
  /** Tells the conversation a carried call's end, when no task could take it. */
  readonly tell: (thread: ThreadId, text: string) => Promise<void>
  readonly budgetMs?: number
}

const taskOf = (c: Paced, id: string, budgetMs: number) =>
  `The space's conversation (${c.thread}) called ${c.name} with ${JSON.stringify(c.args)}. It ran past the conversation's ${String(seconds(budgetMs))} s budget, so it goes on in the core, and you carry it: call ${CARRIED} with id "${id}". It waits for that call to end and gives its result; the call isn't run again. Then end with its outcome in a sentence or two, for the conversation. If it failed or its result is unclear, check what actually happened (a status tool) before you say so, and never start it again unless that shows it never ran.`

/** Pace for agents' calls, from what it reads and starts. */
export const makePace = (deps: PaceDeps): Pace => {
  const budgetMs = deps.budgetMs ?? BUDGET_MS
  const known = new Map<string, { readonly long: Tally | null; readonly at: number }>()
  const longOf = async (name: string) => {
    const had = known.get(name)
    if (had !== undefined && Date.now() - had.at < KNOWN_MS) {
      return had.long
    }
    const r = await deps.tally(name)
    const long = runsLong(r) ? r : null
    known.set(name, { long, at: Date.now() })
    return long
  }

  const detach = async (c: Paced, running: Promise<CallToolResult>) => {
    const id = crypto.randomUUID().slice(0, 8)
    const entry: Carried = { thread: c.thread, name: c.name, key: keyOf(c), running, done: false }
    carried.set(id, entry)
    const forget = () => {
      entry.done = true
      setTimeout(() => {
        carried.delete(id)
      }, KEPT_MS).unref()
    }
    running.finally(forget).catch(() => null)
    const thread = ThreadId.make(c.thread)
    const after = `${c.name} ${MOVED_LEAD} ${String(seconds(budgetMs))} s, so`
    try {
      const task = await deps.delegate(thread, {
        task: taskOf(c, id, budgetMs),
        title: `Carry ${c.name}`,
        clientRequestId: `carry:${id}`,
        tools: null,
        mode: null,
        delegate: false,
        cwd: null,
        separate: `a call of its own, ${id}`,
        space: null,
        bypassed: null,
        updates: false,
        model: null,
        effort: "high",
      })
      return text(
        `${after} it moved to task [${task.title}](${task.link}) (${task.taskId}), which carries it to its end and reports back here. Don't call it again; answer the user meanwhile.`,
      )
    } catch (error) {
      // No task could take it: the conversation hears its end itself.
      const told = async () => {
        const r = await running
        carried.delete(id)
        await deps.tell(thread, `${c.name}, moved off this conversation, ended: ${wordsOf(r)}`)
      }
      told().catch(() => null)
      return text(
        `${after} it goes on in the core (no task could take it: ${String(error)}); its end comes back here. Don't call it again; answer the user meanwhile.`,
      )
    }
  }

  return async (c, run) => {
    if (spaceOf(ThreadId.make(c.thread)) === null || GIVES_WAY.has(c.name)) {
      return await run()
    }
    if (c.name === CARRIED) {
      return text(`Only the task a call moved to waits for it.`, true)
    }
    if (c.local && !OWN_WORK.has(c.name)) {
      return await run()
    }
    const key = keyOf(c)
    for (const [id, had] of carried) {
      if (had.key === key && !had.done) {
        return text(
          `${c.name} is already running with these arguments, moved off this conversation (${id}): its task reports back here. Don't call it again.`,
          true,
        )
      }
    }
    const long = await longOf(c.name)
    if (long !== null) {
      return text(
        `${c.name} ${REFUSED_LEAD} ${String(long.past)} of its last ${String(long.n)} calls took over ${String(seconds(budgetMs))} s. Hand it to a task with delegate_task (with everything it needs), which runs it and reports back here.`,
        true,
      )
    }
    const running = run()
    const timer = Promise.withResolvers<null>()
    const timeout = setTimeout(() => {
      timer.resolve(null)
    }, budgetMs)
    const first = await Promise.race([running, timer.promise])
    clearTimeout(timeout)
    return first ?? (await detach(c, running))
  }
}

/** The core's pace: each tool's record from the brain, and tasks from the sessions. */
export const pacing = Effect.gen(function* making() {
  const brain = yield* Brain
  const sessions = yield* Sessions
  return makePace({
    tally: async (name) =>
      await Effect.runPromise(brain.read(tallyRead, name, Date.now() - SPAN_MS, BUDGET_MS)),
    delegate: async (parent, args) =>
      await Effect.runPromise(
        sessions.delegate(parent, args).pipe(Effect.mapError((e) => new Error(e))),
      ),
    tell: async (thread, said) => {
      await Effect.runPromise(Effect.ignore(sessions.wake(thread, said, "steer")))
    },
  })
})
