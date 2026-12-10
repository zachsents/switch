// Dec 10: a conversation turn's print starts each hung ~2.5 min while the user's messages waited 7.
// In a space's conversation a call that runs past the budget moves to a task, and the turn takes the
// user's message; one that runs long by its record never starts there; a task runs anything.
import { expect, test } from "bun:test"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { absorb, newTurn, steerPriority } from "@switch/agent"
import type { DelegateArgs, Thread } from "@switch/agent"
import { ThreadId } from "@switch/brain"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import { AppEvents, defineApp, serve } from "switch-ext-kit"
import { Effect } from "effect"

import { shellPaced } from "./guard.ts"
import { carriedTool, makePace } from "./pace.ts"
import type { Tally } from "./pace.ts"

const BUDGET = 50
const SPACE = ThreadId.make("space:shop")
const TASK = "task-0123456789ab"

const conversation: Thread = {
  thread: SPACE,
  parent: null,
  title: "shop",
  cwd: "/",
  model: "m",
  permissions: { tools: [], mode: "dontAsk", delegate: false },
  host: null,
  session: null,
  status: "idle",
  turn: null,
  result: "",
  resetAt: null,
  context: 0,
  costUsd: 0,
  seen: 0,
  endedAt: 0,
}

const started: CallToolResult = { content: [{ type: "text", text: "started" }] }

const NONE: Tally = { n: 0, past: 0 }

const setup = (tally = NONE) => {
  const delegated: { parent: string; args: DelegateArgs }[] = []
  const pace = makePace({
    budgetMs: BUDGET,
    tally: async () => await Promise.resolve(tally),
    delegate: async (parent, args) => {
      delegated.push({ parent, args })
      return await Promise.resolve({
        taskId: TASK,
        title: args.title ?? "",
        status: "running" as const,
        summary: "",
        costUsd: 0,
        link: `switchboard://thread/${TASK}`,
      })
    },
    tell: async () => {
      await Promise.resolve()
    },
  })
  return { pace, delegated }
}

const words = (r: CallToolResult) =>
  r.content.map((b) => (b.type === "text" ? b.text : "")).join("")

const tool = (id: string, name: string) => ({
  type: "assistant" as const,
  message: {
    content: [
      { type: "tool_use", id, name: "mcp__apps__call_tool", input: { name, arguments: {} } },
    ],
  },
})
const result = (id: string) => ({
  type: "user" as const,
  message: { content: [{ type: "tool_result", tool_use_id: id, content: "x", is_error: false }] },
})

test("a conversation's call that hangs moves to a task within the budget, and the user's message gets in", async () => {
  const { pace, delegated } = setup()
  const turn = newTurn(conversation)
  absorb(turn, [tool("p", "printers_print")])
  // The user's message, sent in while the call runs, waits for it to return.
  expect(steerPriority(turn)).toBe("next")

  const ends = Promise.withResolvers<CallToolResult>()
  const call = { thread: SPACE, name: "printers_print", args: { printer: "c" }, local: false }
  const at = Date.now()
  const answered = await pace(call, async () => await ends.promise)
  expect(Date.now() - at).toBeLessThan(BUDGET + 200)
  expect(words(answered)).toContain(`moved to task`)
  expect(answered.isError).not.toBe(true)
  // It returned, so the message gets in now.
  absorb(turn, [result("p")])
  expect(steerPriority(turn)).toBe("now")

  // The task, filed under the conversation, carries the call; it isn't started again.
  const [handed] = delegated
  expect(handed?.parent).toBe(SPACE)
  const id = (handed?.args.clientRequestId ?? "").replace("carry:", "")
  expect(handed?.args.task).toContain(id)
  const again = await pace(call, async () => await Promise.resolve(started))
  expect(again.isError).toBe(true)
  expect(words(again)).toContain("already running")

  ends.resolve(started)
  const carried = await Effect.runPromise(carriedTool.run({ id }))
  expect(JSON.stringify(carried)).toContain("started")
})

test("a call that runs long by its record is refused up front in a conversation", async () => {
  const { pace, delegated } = setup({ n: 12, past: 6 })
  let ran = false
  const answered = await pace(
    { thread: SPACE, name: "printers_slice", args: {}, local: false },
    async () => {
      ran = true
      return await Promise.resolve(started)
    },
  )
  expect(ran).toBe(false)
  expect(answered.isError).toBe(true)
  expect(words(answered)).toContain("delegate_task")
  expect(delegated).toHaveLength(0)
})

test("a task runs anything, however long", async () => {
  const { pace, delegated } = setup({ n: 12, past: 12 })
  const answered = await pace(
    { thread: TASK, name: "printers_print", args: {}, local: false },
    async () => {
      await Bun.sleep(BUDGET * 3)
      return started
    },
  )
  expect(words(answered)).toBe("started")
  expect(delegated).toHaveLength(0)
})

test("Switch's own acts run as ever in a conversation", async () => {
  const { pace, delegated } = setup({ n: 12, past: 12 })
  const answered = await pace(
    { thread: SPACE, name: "autonomy_remember", args: {}, local: true },
    async () => {
      await Bun.sleep(BUDGET * 3)
      return started
    },
  )
  expect(words(answered)).toBe("started")
  expect(delegated).toHaveLength(0)
})

test("a conversation's shell command is held to the budget; a task's isn't", () => {
  expect(shellPaced({ command: "make" }, "space:shop")?.timeout).toBe(10_000)
  expect(shellPaced({ command: "ls", timeout: 2000 }, "space:shop")).toBeNull()
  expect(shellPaced({ command: "make", run_in_background: true }, "space:shop")).toBeNull()
  expect(shellPaced({ command: "make" }, TASK)).toBeNull()
})

// Dec 10, live: a carried exec's task was shown `{}` for its output. What the task reads is the
// call's whole result, served as an app answers it.
const carrying = defineApp({ name: "system", version: "1", tools: [carriedTool] })

const viaMcp = async (id: string) =>
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* calling() {
        const [near, far] = InMemoryTransport.createLinkedPair()
        yield* serve(carrying, far)
        const client = new Client({ name: "switch", version: "1" })
        yield* Effect.promise(async () => {
          await client.connect(near)
        })
        return yield* Effect.promise(
          async () => await client.callTool({ name: "carried", arguments: { id } }),
        )
      }),
    ).pipe(Effect.provide(AppEvents.layer(carrying))),
  )

const carriedFor = async (output: CallToolResult) => {
  const { pace, delegated } = setup()
  const ends = Promise.withResolvers<CallToolResult>()
  await pace(
    { thread: SPACE, name: "macos-x_exec", args: { n: Math.random() }, local: false },
    async () => await ends.promise,
  )
  const id = (delegated[0]?.args.clientRequestId ?? "").replace("carry:", "")
  ends.resolve(output)
  return await viaMcp(id)
}

test("a carried call's task gets its whole output: words as words", async () => {
  const got = await carriedFor({ content: [{ type: "text", text: "convguard-replay-done\n" }] })
  expect(got.content).toEqual([{ type: "text", text: "convguard-replay-done\n" }])
  expect(got.structuredContent).toBeUndefined()
})

test("a carried call's task gets its whole output: its data and words", async () => {
  const data = { stdout: "done\n", code: 0 }
  const got = await carriedFor({
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
  })
  expect(got.structuredContent).toEqual(data)
  expect(got.content).toEqual([{ type: "text", text: JSON.stringify(data) }])
})
