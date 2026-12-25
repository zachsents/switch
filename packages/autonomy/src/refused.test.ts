// Dec 3: tasks woken by their own watches sent their news with say, and each refusal counted toward
// autonomy's tools failing: three in a row raised a surprise that woke Home for nothing. A check's
// refusal is the caller's to fix; a tool that throws still counts.
// Dec 5: two says and an update made in turns came back "works from a turn" and raised it again:
// their calls were found only by the agent's record of them, which can land after the call. The
// core's word on the caller comes first; a call from no turn at all is the caller's mistake.
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import { agentConfig, Hosts } from "@switch/agent"
import { Blobs, Brain } from "@switch/brain"
import { fails } from "@switch/gateway"
import { AppEvents, CALLER, defineApp, serve, tool } from "switch-ext-kit"
import type { CallerShape } from "switch-ext-kit"
import { Effect, Layer, Schema } from "effect"

import { unheard, updateTool, waitTool } from "./app.ts"
import { ItemWidgets } from "./item-widgets.ts"

const app = defineApp<Brain | Blobs | Hosts | ItemWidgets>({
  name: "refusing",
  version: "1",
  tools: [
    tool("say", { description: "say", input: Schema.Struct({}) }, () => unheard()),
    tool("broken", { description: "broken", input: Schema.Struct({}) }, () =>
      Effect.fail(new Error("disk full")),
    ),
    updateTool,
    waitTool,
  ],
})

const answers = async (name: string, args: Record<string, unknown> = {}, caller?: CallerShape) => {
  const dir = mkdtempSync(path.join(tmpdir(), "refused-"))
  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* calling() {
          const [near, far] = InMemoryTransport.createLinkedPair()
          yield* serve(app, far)
          const client = new Client({ name: "switch", version: "1" })
          yield* Effect.promise(async () => {
            await client.connect(near)
          })
          const result = yield* Effect.promise(
            async () =>
              await client.callTool({
                name,
                arguments: args,
                ...(caller && { _meta: { [CALLER]: caller } }),
              }),
          )
          yield* Effect.promise(async () => {
            await client.close()
          })
          return result
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            AppEvents.layer(app),
            Brain.layer({ path: path.join(dir, "brain.db"), ...agentConfig }),
            Blobs.layer({ dir: path.join(dir, "blobs") }),
            Hosts.layer([]),
            ItemWidgets.layer,
          ),
        ),
      ),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const textOf = (result: Awaited<ReturnType<typeof answers>>) =>
  result.content.map((c) => (c.type === "text" ? c.text : "")).join("")

test("a task's unheard say is refused, never counted as autonomy failing", async () => {
  const result = await answers("say")
  expect(result.isError).toBe(true)
  expect(fails(result)).toBe(false)
})

test("an update the core says a turn made is that turn's, with no record of it yet", async () => {
  const result = await answers(
    "update",
    { text: "Wrote the merge script" },
    { thread: "task-1", space: null },
  )
  expect(textOf(result)).not.toContain("works from a task's turn")
  expect(fails(result)).toBe(false)
})

// Dec 24: 33 waits in four days gave minutes alone, and a few a name of their own for what to wait
// for; "Give an id or a query" sent them to search for the tool or to give up. These are the calls.
const NOTHING_NAMED: readonly Record<string, unknown>[] = [
  { minutes: 4 },
  { seconds: 120 },
  { for: "the format landing to end", seconds: 90 },
  { for: { record: "script loads-check", field: "ended_at" }, timeout_s: 200 },
  {
    when: { from: "events", where: [{ field: "type", op: "==", value: "deploy.landed" }] },
    minutes: 4,
  },
]

for (const args of NOTHING_NAMED) {
  test(`a wait of ${JSON.stringify(args)} is told what a wait takes, at once`, async () => {
    const result = await answers("wait", args)
    expect(result.isError).toBe(true)
    expect(fails(result)).toBe(false)
    expect(textOf(result)).toContain("Say what to wait for")
    expect(textOf(result)).toContain("Your own background command or agent needs no wait")
  })
}

const decodeCall = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

test("the call a refused wait is shown is one that waits", async () => {
  const shown = /such as (?<call>\{.*?"minutes":\d+\})/u.exec(
    textOf(await answers("wait", { minutes: 4 })),
  )
  const args = decodeCall(shown?.groups?.call)
  const result = await answers(
    "wait",
    { ...args, minutes: 0.01 },
    { thread: "task-1", space: null },
  )
  expect(result.isError).not.toBe(true)
  expect(textOf(result)).toContain('"ended":"timeout"')
}, 20_000)

test("a tool that breaks still counts as failing", async () => {
  expect(fails(await answers("broken"))).toBe(true)
})
