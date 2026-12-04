// Dec 3: tasks woken by their own watches sent their news with say, and each refusal counted toward
// autonomy's tools failing: three in a row raised a surprise that woke Home for nothing. A check's
// refusal is the caller's to fix; a tool that throws still counts.
import { expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import { fails } from "@switch/gateway"
import { AppEvents, defineApp, serve, tool } from "switch-ext-kit"
import { Effect, Schema } from "effect"

import { unheard } from "./app.ts"

const app = defineApp({
  name: "refusing",
  version: "1",
  tools: [
    tool("say", { description: "say", input: Schema.Struct({}) }, () => unheard()),
    tool("broken", { description: "broken", input: Schema.Struct({}) }, () =>
      Effect.fail(new Error("disk full")),
    ),
  ],
})

const answers = async (name: string) =>
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* calling() {
        const [near, far] = InMemoryTransport.createLinkedPair()
        yield* serve(app, far)
        const client = new Client({ name: "switch", version: "1" })
        yield* Effect.promise(async () => {
          await client.connect(near)
        })
        const result = yield* Effect.promise(
          async () => await client.callTool({ name, arguments: {} }),
        )
        yield* Effect.promise(async () => {
          await client.close()
        })
        return result
      }),
    ).pipe(Effect.provide(AppEvents.layer(app))),
  )

test("a task's unheard say is refused, never counted as autonomy failing", async () => {
  const result = await answers("say")
  expect(result.isError).toBe(true)
  expect(fails(result)).toBe(false)
})

test("a tool that breaks still counts as failing", async () => {
  expect(fails(await answers("broken"))).toBe(true)
})
