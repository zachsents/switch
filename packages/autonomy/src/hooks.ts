// Claude Code hooks, over HTTP: before a tool call, the memories tied to it (triggered recall). A
// call that changes something and goes against a memory as it's written (or speaks for the user, with
// any memory tied to it) is held once: denied, the memories its reason, so they're read before it runs
// rather than beside it; the next call of its kind goes through. A memory holds only by what the call
// does, never by the text it carries (acts.ts), and once a conversation, until that's compacted; for
// what can't be taken back (a delete, a forced push, a send, a payment), once a turn. Every other call has
// its memories beside it. Each memory is shown once a turn to each agent in it (a subagent reads apart
// from the turn it works in), and again once its conversation is compacted: said before every call it
// fits, it filled a long turn's context with copies. The first call after a compaction is told the
// apps' tools the thread has used too, a line each (`usedAgain`). What changes something is the tools' to say: an
// extension's tool unless it only looks (readOnlyHint) or what it changes stays in Switch
// (openWorldHint false: the brain, the user's own chat), and Claude Code's own that write. A turn's
// own words reach no one now, so its stop has nothing to check: the reply check reads what's said
// (autonomy app.ts `say`).
import { ChildStep } from "@switch/agent"
import { Brain, defineRead, EventId } from "@switch/brain"
import { Gateway, toolLines } from "@switch/gateway"
import { Models } from "@switch/models"
import type { SpaceId, ThreadId, TurnId } from "@switch/brain"
import { Effect, FiberSet, Option } from "effect"

import { acts, lasting } from "./acts.ts"
import { field, text } from "./json.ts"
import { renderMemories, triggered } from "./recall.ts"

/**
 * The `--settings` value that points a Claude Code session's hooks at `url` (served by `hooks`),
 * with any other PreToolUse hooks first, and those that answer what it asks approval for (`asked`).
 * `query` (`?token=…`) goes on each hook's address.
 */
export const hookSettings = (
  url: string,
  before: readonly object[] = [],
  query = "",
  asked: readonly object[] = [],
) =>
  JSON.stringify({
    hooks: {
      PreToolUse: [
        ...before,
        { matcher: "*", hooks: [{ type: "http", url: `${url}/pre-tool${query}`, timeout: 5 }] },
      ],
      ...(asked.length > 0 && { PermissionRequest: asked }),
      SubagentStart: [{ hooks: [{ type: "http", url: `${url}/stop${query}`, timeout: 5 }] }],
      SubagentStop: [{ hooks: [{ type: "http", url: `${url}/stop${query}`, timeout: 5 }] }],
      PreCompact: [{ hooks: [{ type: "http", url: `${url}/stop${query}`, timeout: 5 }] }],
      Stop: [{ hooks: [{ type: "http", url: `${url}/stop${query}`, timeout: 5 }] }],
    },
  })

interface ThreadRow {
  readonly thread: ThreadId
  readonly parent: ThreadId | null
  readonly turn: TurnId | null
}

interface Found {
  readonly thread: ThreadId
  readonly turn: TurnId | null
  readonly task: boolean
  /** It and the threads it works under, each with the space it's filed in (delegate_task). */
  readonly chain: readonly { readonly thread: ThreadId; readonly home: SpaceId | null }[]
}

/** The thread a Claude Code session is, and the threads it works under: `whereIs` reads its space. */
const sessionRead = defineRead("autonomy/hooks/session", (db, session: string): Found | null => {
  const row = db
    .query<ThreadRow, [string]>(
      "SELECT thread, parent, turn FROM threads WHERE session = ? AND status = 'running'",
    )
    .get(session)
  if (!row) {
    return null
  }
  const parent = db.query<ThreadRow, [string]>(
    "SELECT thread, parent, turn FROM threads WHERE thread = ?",
  )
  const filed = db.query<{ home: SpaceId | null }, [string]>(
    "SELECT home FROM thread_spaces WHERE thread = ?",
  )
  const chain: { thread: ThreadId; home: SpaceId | null }[] = []
  const seen = new Set<string>()
  for (
    let t: ThreadRow | null = row;
    t !== null && !seen.has(t.thread);
    t = t.parent === null ? null : parent.get(t.parent)
  ) {
    seen.add(t.thread)
    chain.push({ thread: t.thread, home: filed.get(t.thread)?.home ?? null })
  }
  return { thread: row.thread, turn: row.turn, task: row.parent !== null, chain }
})

/** The thread a Claude Code session is, and the space whose master thread it is or works under. */
const whereIs = (found: Found | null, spaceOf: (thread: ThreadId) => SpaceId | null) => {
  if (found === null) {
    return null
  }
  // A task filed in a space (delegate_task) is that space's, as placeOf reads it.
  let space: SpaceId | null = null
  for (const t of found.chain) {
    space = spaceOf(t.thread) ?? t.home
    if (space !== null) {
      break
    }
  }
  return { thread: found.thread, turn: found.turn, task: found.task, space }
}

/** How a held call's reason ends: what reflection reads a hold by. */
export const HELD = "Follow these, then call again."

/** Claude Code's own tools that change something; the rest (Read, Grep, Glob, …) only look. */
const WRITES = new Set(["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit"])
/** The gateway's tools, as an agent session names them. */
const APPS = "mcp__apps__"

/** The kind of call: the tool, and for the gateway's `call_tool` the extension's tool it calls. */
const kindOf = (tool: string, input: unknown) =>
  tool === `${APPS}call_tool` ? `${APPS}${text(field(input, "name"))}` : tool

/**
 * How long a call waits on its memories (over 280 calls: 0.21 s at the mean, 0.46 s at the 99th
 * percentile): past it, it goes without them, and they're still unseen.
 */
const LOOK = "1500 millis" as const

/** What an agent has been shown before its calls, and the kinds held for it to call again. */
interface Shown {
  /** This turn, for what a call did. */
  readonly seen: Set<string>
  /** Those that held a call this turn. */
  readonly stopped: Set<string>
  /** This turn, only for the text a call carried: one that does it can still be held. */
  readonly glimpsed: Set<string>
  /** Those that held one in this conversation, this turn or before. */
  readonly read: Set<string>
  readonly held: Set<string>
}

const unshown = (): Shown => ({
  seen: new Set(),
  glimpsed: new Set(),
  stopped: new Set(),
  read: new Set(),
  held: new Set(),
})

/**
 * What each agent of a thread's turn has been shown: the turn's own (`""`) and each subagent's, by
 * its id. A new turn is shown its memories again; what held a call stays read while the session's
 * conversation goes on.
 */
const shownByAgent = () => {
  const threads = new Map<
    string,
    { readonly session: string; turn: string; readonly agents: Map<string, Shown> }
  >()
  return {
    of: (thread: string, session: string, turn: string, agent: string): Shown => {
      let had = threads.get(thread)
      if (had?.session !== session) {
        had = { session, turn, agents: new Map() }
        threads.set(thread, had)
      }
      if (had.turn !== turn) {
        had.turn = turn
        // A subagent ends with its turn.
        const own = had.agents.get("")
        had.agents.clear()
        if (own !== undefined) {
          had.agents.set("", { ...unshown(), read: own.read })
        }
      }
      const shown = had.agents.get(agent) ?? unshown()
      had.agents.set(agent, shown)
      return shown
    },
    /** It ended, or its conversation was compacted, what it was shown with it. */
    forget: (thread: string, agent: string) => {
      threads.get(thread)?.agents.delete(agent)
    },
  }
}

const toolsSoFarRead = defineRead("autonomy/hooks/tools-so-far", (db, thread: ThreadId) =>
  db
    .query<{ body: string }, [string]>(
      "SELECT body FROM thread_items WHERE thread = ? AND json_extract(body, '$.kind') = 'tool' ORDER BY seq DESC LIMIT 6",
    )
    .all(thread)
    .toReversed()
    .map((r) => {
      const b: unknown = JSON.parse(r.body)
      return `${text(field(b, "name"))}: ${JSON.stringify(field(b, "input")).slice(0, 150)}`
    })
    .join(" | "),
)

/** How far back a thread's calls are read for the tools it used, and how many tools are said again. */
const CALLS_BACK = 2000
const USED_MAX = 20

/** The apps' tools a thread called through call_tool, the latest first. */
const toolsUsedRead = defineRead("autonomy/hooks/tools-used", (db, thread: ThreadId) =>
  db
    .query<{ name: string }, [string, number, number]>(
      `SELECT json_extract(body, '$.input.name') AS name
       FROM (SELECT seq, body FROM thread_items WHERE thread = ? ORDER BY seq DESC LIMIT ?)
       WHERE json_extract(body, '$.kind') = 'tool'
         AND json_extract(body, '$.name') = 'mcp__apps__call_tool' AND name IS NOT NULL
       GROUP BY name ORDER BY max(seq) DESC LIMIT ?`,
    )
    .all(thread, CALLS_BACK, USED_MAX)
    .map((r) => r.name),
)

// The reply check reads what's said (autonomy app.ts `say`): a turn's own words reach no one, so
// there's nothing to check as it stops; ending on a choice is the session's (agent turn.ts).
const stop = () => Effect.succeed({})

/**
 * `/pre-tool` and `/stop`. `spaceOf` maps a thread to its space, null for one that isn't a space's;
 * `answering` says whether a thread's step under way answers the user's words.
 */
export const hooks = Effect.fnUntraced(function* serving(
  spaceOf: (thread: ThreadId) => SpaceId | null,
) {
  const brain = yield* Brain
  const models = yield* Models
  const gateway = yield* Gateway
  const run = yield* FiberSet.makeRuntimePromise()
  const provide = <A, E>(e: Effect.Effect<A, E, Brain | Models>) =>
    e.pipe(Effect.provideService(Brain, brain), Effect.provideService(Models, models))

  // Whether a kind of call changes something. An extension's tool does unless it says it only
  // looks (readOnlyHint) or keeps to Switch (openWorldHint false): a send isn't destructive, but it
  // still changes the world.
  const marksOf = (kind: string) => {
    if (!kind.startsWith(APPS)) {
      return { changes: WRITES.has(kind), speaks: false }
    }
    const name = kind.slice(APPS.length)
    const listed = gateway.tools().find((l) => `${l.app}_${l.tool.name}` === name)
    const marks = listed?.tool.annotations
    return {
      changes:
        listed !== undefined && marks?.readOnlyHint !== true && marks?.openWorldHint !== false,
      speaks: listed?.speaks === true,
    }
  }
  const shown = shownByAgent()
  /** Sessions compacted since their last call: what they read of the tools they use went with it. */
  const compacted = new Set<string>()

  /**
   * The tools a session just compacted has used, said with its next call: each was searched for
   * again otherwise (Dec 30: 44 of 466 searches, all but one of the repeats).
   */
  const usedAgain = (body: unknown) =>
    Effect.gen(function* reminding() {
      const session = text(field(body, "session_id"))
      if (text(field(body, "agent_id")) !== "" || !compacted.delete(session)) {
        return ""
      }
      const found = yield* brain.read(sessionRead, session)
      const names = found === null ? [] : yield* brain.read(toolsUsedRead, found.thread)
      const lines = toolLines(gateway.tools(), names)
      return lines.length === 0
        ? ""
        : `<tools>\nTools you've used here, to call through call_tool with no search:\n${lines.join("\n")}\n</tools>`
    }).pipe(Effect.timeoutOption(LOOK), Effect.map(Option.getOrElse(() => "")))

  const childStep = (body: unknown, thread: ThreadId, turn: TurnId | null) =>
    Effect.gen(function* recording() {
      const child = text(field(body, "agent_id"))
      const kind = text(field(body, "hook_event_name"))
      if (!child || !turn || !["SubagentStart", "SubagentStop", "PreToolUse"].includes(kind)) {
        return
      }
      const done = kind === "SubagentStop"
      yield* brain.ingest([
        {
          id: EventId.make(crypto.randomUUID()),
          type: ChildStep.type,
          source: "agent",
          payload: {
            thread,
            turn,
            child,
            title: text(field(body, "agent_type")) || "Agent",
            action: text(field(body, "tool_name")) || kind,
            status: done ? "done" : "running",
            result: done ? text(field(body, "last_assistant_message")).slice(-16_000) : "",
          },
        },
      ])
    })

  /** Whose call it is, its subagent's step recorded, and the memories it hasn't been shown. */
  const look = (body: unknown, tool: string) =>
    Effect.gen(function* looking() {
      const session = text(field(body, "session_id"))
      const where = whereIs(yield* brain.read(sessionRead, session), spaceOf)
      if (where === null || where.space === null) {
        return null
      }
      yield* Effect.ignore(childStep(body, where.thread, where.turn))
      const input = field(body, "tool_input") ?? {}
      const { changes, speaks } = marksOf(kindOf(tool, input))
      const before = yield* brain.read(toolsSoFarRead, where.thread)
      const agent = text(field(body, "agent_id"))
      const to = shown.of(where.thread, session, where.turn ?? "", agent)
      const last = speaks || lasting(tool, acts(tool, input, speaks))
      const found = yield* triggered(where.space, tool, input, before, {
        // One only seen beside a call can still hold what can't be taken back.
        skip: last ? to.stopped : to.seen,
        glimpsed: to.glimpsed,
        lasting: last,
        weigh: changes,
        speaks,
      })
      const stops = found.kept
        .filter((m) =>
          speaks ? found.acting.has(m.id) : found.against.has(m.id) && (last || !to.read.has(m.id)),
        )
        .map((m) => m.id)
      return { to, kept: found.kept, acting: found.acting, stops }
    })

  /** What a call is told by the memories tied to it, and whether it's held for them. */
  const remembered = (body: unknown) =>
    Effect.gen(function* pre() {
      const tool = text(field(body, "tool_name"))
      const looked = Option.getOrNull(yield* Effect.timeoutOption(look(body, tool), LOOK))
      if (looked === null) {
        return null
      }
      const { to } = looked
      const kind = kindOf(tool, field(body, "tool_input"))
      const again = to.held.delete(kind)
      // Not one a call beside it was shown meanwhile.
      const fresh = looked.kept.filter((m) => !to.seen.has(m.id))
      const stops = again ? [] : looked.stops.filter((id) => !to.stopped.has(id))
      const kept = looked.kept.filter(
        (m) => stops.includes(m.id) || !(to.seen.has(m.id) || to.glimpsed.has(m.id)),
      )
      for (const m of fresh) {
        ;(looked.acting.has(m.id) ? to.seen : to.glimpsed).add(m.id)
      }
      if (kept.length === 0) {
        return null
      }
      const memories = `Before this call:\n${renderMemories(kept)}`
      if (stops.length > 0) {
        to.held.add(kind)
        for (const id of stops) {
          to.stopped.add(id)
          to.read.add(id)
        }
        return { said: `<memory>\n${memories}\n${HELD}\n</memory>`, held: true }
      }
      return { said: `<memory>\n${memories}\n</memory>`, held: false }
    })

  const preTool = (body: unknown) =>
    Effect.gen(function* pre() {
      const [memory, tools] = yield* Effect.all([remembered(body), usedAgain(body)], {
        concurrency: "unbounded",
      })
      const said = [memory?.said ?? "", tools].filter((part) => part !== "").join("\n")
      if (said === "") {
        return {}
      }
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          ...(memory?.held === true
            ? { permissionDecision: "deny", permissionDecisionReason: said }
            : { additionalContext: said }),
        },
      }
    })

  /** A subagent starting or ending, or a conversation about to be compacted. */
  const told = (body: unknown) =>
    Effect.gen(function* telling() {
      const found = yield* brain.read(sessionRead, text(field(body, "session_id")))
      if (found) {
        if (field(body, "hook_event_name") === "PreCompact") {
          compacted.add(text(field(body, "session_id")))
        }
        if (field(body, "hook_event_name") !== "SubagentStart") {
          shown.forget(found.thread, text(field(body, "agent_id")))
        }
        yield* childStep(body, found.thread, found.turn)
      }
      return {}
    })

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return new Response(null, { status: 405 })
    }
    const path = new URL(request.url).pathname
    const body: unknown = await request.json().catch(() => ({}))
    let handled: Effect.Effect<object, unknown, Brain | Models> | null = null
    if (path.endsWith("/pre-tool")) {
      handled = preTool(body)
    } else if (path.endsWith("/stop")) {
      handled =
        text(field(body, "agent_id")) || field(body, "hook_event_name") === "PreCompact"
          ? told(body)
          : stop()
    }
    if (handled === null) {
      return new Response("Not found", { status: 404 })
    }
    // A hook that fails lets the call or the reply through.
    const out = await run(provide(handled).pipe(Effect.orElseSucceed(() => ({}))))
    return Response.json(out)
  }
})
