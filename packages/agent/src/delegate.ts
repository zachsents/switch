// Orchestrator delegation as an MCP route (T3 Code's delegate_task shape), over Streamable
// HTTP with plain JSON replies, for the core's server to mount. Each session gets a token that
// says which thread is calling.
import { BYPASS, emDashRefusal, ThreadId } from "@switch/brain"
import { Effect, FiberSet } from "effect"

import { MODES, TASK_EFFORTS } from "./events.ts"
import type { Mode, TaskEffort } from "./events.ts"

/** A task's effort when its delegator names none: a chat turn's, never more. */
export const TASK_EFFORT_DEFAULT: TaskEffort = "high"

export interface DelegateArgs {
  readonly task: string
  readonly title: string | null
  readonly clientRequestId: string | null
  readonly tools: readonly string[] | null
  readonly mode: Mode | null
  readonly delegate: boolean | null
  readonly cwd: string | null
  /** How it differs from a running task that looks the same: starts it anyway. */
  readonly separate: string | null
  /** The space it's filed in, by name or id: the one its work is about. */
  readonly space: string | null
  /** Why the em dash check on its title is wrong this time, when it was bypassed (brain's bypass.ts). */
  readonly bypassed: string | null
  /** Whether it keeps a feed of updates on its page (`thread.updates`). */
  readonly updates: boolean
  /** What it runs on (route.ts): a tier, a short name like `astra`, or a model id; null: heavy. */
  readonly model: string | null
  /** How hard its sessions think; `high` when its delegator named none. */
  readonly effort: TaskEffort
}

export type TaskStatus =
  | "blocked"
  | "queued"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"

export interface TaskInfo {
  readonly taskId: string
  readonly title: string
  readonly blocked?: string
  readonly status: TaskStatus
  /** The child's last reply, or what went wrong. */
  readonly summary: string
  readonly costUsd: number
  /** The effort its sessions run at, when it was delegated with one. */
  readonly effort?: string
  /** Its page in the apps. */
  readonly link: string
}

export interface DelegationHandlers {
  readonly delegate: (parent: ThreadId, args: DelegateArgs) => Effect.Effect<TaskInfo, string>
  readonly status: (parent: ThreadId, task: ThreadId) => Effect.Effect<TaskInfo, string>
  readonly block: (
    actor: ThreadId,
    task: ThreadId,
    reason: string,
  ) => Effect.Effect<TaskInfo, string>
  readonly cancel: (
    parent: ThreadId,
    task: ThreadId,
    why: string,
  ) => Effect.Effect<TaskInfo, string>
  readonly steer: (
    parent: ThreadId,
    task: ThreadId,
    text: string,
    /** Why the check that refused it is wrong this time (brain's bypass.ts). */
    bypass: string | null,
  ) => Effect.Effect<TaskInfo, string>
  /** The calling task's stage, on its row. */
  readonly stage: (thread: ThreadId, stage: string) => Effect.Effect<{ stage: string }, string>
}

const str = { type: "string" } as const
const taskRef = { ...str, description: "Its id (task-…) or its link." }

const TOOLS = [
  {
    name: "delegate_task",
    description:
      "Hand a task to a child session that works on it in the background. Its result comes back as a <task> message when it ends.",
    inputSchema: {
      type: "object",
      properties: {
        task: { ...str, description: "Everything the child needs to know; it sees nothing else." },
        title: { ...str, description: "A few words." },
        clientRequestId: {
          ...str,
          description: "Retrying with the same id returns the same task instead of a new one.",
        },
        tools: {
          type: "array",
          items: str,
          description:
            "Built-in tools it may use, out of yours. Default: yours. Agent (subagents) comes with any tools.",
        },
        mode: {
          type: "string",
          enum: MODES,
          description: "Permission mode, no broader than yours.",
        },
        delegate: {
          type: "boolean",
          description: "Whether it may delegate tasks in turn (subagents come either way).",
        },
        cwd: { ...str, description: "Its folder, inside yours." },
        separate: {
          ...str,
          description:
            "When a running task looks like the same work, how this one differs; it starts anyway.",
        },
        space: {
          ...str,
          description:
            "The space it's filed in: the one its work is about, by the spaces' names and abouts, even when you're talking in another. Home only when nothing narrower fits. Your reply stays where you were asked, with the task's link.",
        },
        updates: {
          type: "boolean",
          description:
            "Whether it keeps a feed of updates on its page, a line and a picture at each milestone: on for visual or long work (3D models, renders, UI, prints, long builds), off (the default) for quick fixes and lookups.",
        },
        model: {
          ...str,
          description:
            "What it runs on: heavy (the default), mid or light on the current profile; astra (GPT-6.3 Astra on the Codex subscription); or a model id, which picks its own subscription (gpt-6.3-astra, codex:gpt-6.2-sol, opus).",
        },
        effort: {
          type: "string",
          enum: TASK_EFFORTS,
          description:
            "How hard it thinks, chosen for this task by how hard its work is; high when omitted. max for engineering and design (CAD, mechanisms, FEA, parts that must fit or bear load, hard debugging, architecture); high for ordinary builds and fixes; medium or low for lookups, relays and simple sends. Its steers and restarts keep it.",
        },
        bypass: str,
      },
      required: ["task"],
    },
  },
  {
    name: "task_status",
    description:
      "How a task stands, any task, with its result once it's done: blocked on an explicit dependency, completed when nothing of it goes on; waiting when its turn ended while its work goes on (a watch of its own open, a script it set running) or a usage limit holds it.",
    inputSchema: { type: "object", properties: { taskId: taskRef }, required: ["taskId"] },
  },
  {
    name: "task_steer",
    description:
      "Tell a task something, any task: it hears it between tool calls while running, or as a follow-up once done.",
    inputSchema: {
      type: "object",
      properties: { taskId: taskRef, text: str, bypass: str },
      required: ["taskId", "text"],
    },
  },
  {
    name: "task_block",
    description:
      "Mark your own task or a direct child explicitly blocked on unfinished work. Give a short reason, or an empty string to clear after resolution. This only records visibility: no wake, stop, permission or release. Keep the real trigger with expect.",
    inputSchema: {
      type: "object",
      properties: { taskId: taskRef, reason: str },
      required: ["taskId", "reason"],
    },
  },
  {
    name: "task_stage",
    description:
      "As a task, show where your work stands on your row in Running, in a word or two (building, in checks, shipping, live); it updates in place. Progress goes here, never in chat. Empty clears it.",
    inputSchema: {
      type: "object",
      properties: { stage: { ...str, description: "A word or two." } },
      required: ["stage"],
    },
  },
  {
    name: "task_cancel",
    description:
      "Stop a task (one you started, one under your work, or one in your space) and everything it delegated. What it set up waiting (expectations) is retired with it.",
    inputSchema: {
      type: "object",
      properties: { taskId: taskRef, why: str },
      required: ["taskId"],
    },
  },
]

/**
 * What a task that may not delegate still has: where it stands, for itself to say. Without them a
 * task told to keep its stage had no tool for it, and looked for one among the apps' (Dec 24: 21
 * calls in four days, all from tasks opened with `delegate: false`).
 */
const OWN_STATE: ReadonlySet<string> = new Set(["task_status", "task_block", "task_stage"])

interface Caller {
  readonly thread: ThreadId
  /** Whether it may delegate: every tool here, else only OWN_STATE's. */
  readonly delegates: boolean
}

const allowed = (caller: Caller, name: string) => caller.delegates || OWN_STATE.has(name)

interface Rpc {
  readonly id?: string | number
  readonly method: string
  readonly params?: {
    readonly protocolVersion?: string
    readonly name?: string
    readonly arguments?: Readonly<Record<string, unknown>>
  }
}

const parseRpc: (json: string) => Rpc = JSON.parse

const text = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v : null)

/**
 * A task's id as the brain keeps it (`task-` and 12 hex digits), from any form an agent has seen:
 * bare, prefixed, or its page's link (`switchboard://thread/task-…`, `switch://task/…`).
 */
export const taskIdOf = (raw: string) => {
  const id = raw
    .trim()
    .replace(/^switch(?:board)?:\/\/(?:thread|task)\//u, "")
    .replace(/[?#].*$/u, "")
  return /^[0-9a-f]{12}$/u.test(id) ? `task-${id}` : id
}

export const toArgs = (a: Readonly<Record<string, unknown>>): DelegateArgs | string => {
  const task = text(a.task)
  if (task === null) {
    return "task is required"
  }
  const { tools, mode, delegate, effort } = a
  if (tools !== undefined && !(Array.isArray(tools) && tools.every((t) => typeof t === "string"))) {
    return "tools must be a list of names"
  }
  if (mode !== undefined && !MODES.some((m) => m === mode)) {
    return `mode must be one of ${MODES.join(", ")}`
  }
  if (effort !== undefined && effort !== null && !TASK_EFFORTS.some((e) => e === effort)) {
    return `effort must be one of ${TASK_EFFORTS.join(", ")}`
  }
  // Its title is on its row: no em dash in it (brain's dashes.ts).
  const title = text(a.title)
  const dashed = emDashRefusal([title ?? task.slice(0, 60)])
  const bypass = text(a.bypass)
  if (dashed !== null && bypass === null) {
    return `Its title: ${dashed} ${BYPASS}`
  }
  return {
    task,
    title,
    clientRequestId: text(a.clientRequestId),
    tools: Array.isArray(tools) ? tools.filter((t) => typeof t === "string") : null,
    mode: MODES.find((m) => m === mode) ?? null,
    delegate: typeof delegate === "boolean" ? delegate : null,
    cwd: text(a.cwd),
    separate: text(a.separate),
    space: text(a.space),
    bypassed: dashed === null ? null : bypass,
    updates: a.updates === true,
    model: text(a.model),
    effort: TASK_EFFORTS.find((e) => e === effort) ?? TASK_EFFORT_DEFAULT,
  }
}

export interface Delegation {
  readonly fetch: (request: Request) => Promise<Response>
  /**
   * A token for `thread`'s sessions; calls with it act as that thread, and one that doesn't
   * delegate has only the tools on its own state.
   */
  readonly token: (thread: ThreadId, delegates: boolean) => string
}

export const delegation = Effect.fnUntraced(function* serving(handlers: DelegationHandlers) {
  const run = yield* FiberSet.makeRuntimePromise()
  const callers = new Map<string, Caller>()

  const call = (
    caller: Caller,
    name: string,
    a: Readonly<Record<string, unknown>>,
  ): Effect.Effect<TaskInfo | { stage: string }, string> => {
    if (!allowed(caller, name)) {
      return Effect.fail(`No tool ${name}: this task may not delegate`)
    }
    const { thread } = caller
    if (name === "delegate_task") {
      const args = toArgs(a)
      return typeof args === "string" ? Effect.fail(args) : handlers.delegate(thread, args)
    }
    if (name === "task_stage") {
      return typeof a.stage === "string"
        ? handlers.stage(thread, a.stage)
        : Effect.fail("stage is required")
    }
    const taskId = text(a.taskId)
    if (taskId === null) {
      return Effect.fail("taskId is required")
    }
    const task = ThreadId.make(taskIdOf(taskId))
    if (name === "task_block") {
      return typeof a.reason === "string"
        ? handlers.block(thread, task, a.reason)
        : Effect.fail("reason is required")
    }
    if (name === "task_status") {
      return handlers.status(thread, task)
    }
    if (name === "task_cancel") {
      return handlers.cancel(thread, task, text(a.why) ?? "")
    }
    if (name === "task_steer") {
      const said = text(a.text)
      return said === null
        ? Effect.fail("text is required")
        : handlers.steer(thread, task, said, text(a.bypass))
    }
    return Effect.fail(`No tool ${name}`)
  }

  const answer = async (caller: Caller, rpc: Rpc): Promise<unknown> => {
    switch (rpc.method) {
      case "initialize": {
        return {
          protocolVersion: rpc.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "switch", version: "1" },
        }
      }
      case "tools/list": {
        return { tools: TOOLS.filter((t) => allowed(caller, t.name)) }
      }
      case "tools/call": {
        const out = await run(
          Effect.match(call(caller, rpc.params?.name ?? "", rpc.params?.arguments ?? {}), {
            onFailure: (e) => ({ content: [{ type: "text", text: e }], isError: true }),
            onSuccess: (info) => ({ content: [{ type: "text", text: JSON.stringify(info) }] }),
          }),
        )
        return out
      }
      default: {
        return {}
      }
    }
  }

  const fetch = async (request: Request) => {
    const token = request.headers.get("authorization")?.replace(/^Bearer /u, "") ?? ""
    const caller = callers.get(token)
    if (caller === undefined) {
      return new Response("Unknown token", { status: 401 })
    }
    if (request.method !== "POST") {
      return new Response(null, { status: 405 })
    }
    const rpc = parseRpc(await request.text())
    if (rpc.id === undefined) {
      return new Response(null, { status: 202 })
    }
    const result = await answer(caller, rpc)
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result })
  }

  return {
    fetch,
    token: (thread, delegates) => {
      const token = crypto.randomUUID()
      callers.set(token, { thread, delegates })
      return token
    },
  } satisfies Delegation
})
