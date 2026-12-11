// Dec 11: a turn's arguments an extension couldn't take came back as a plain error, which counts
// toward the extension failing. A call whose arguments its schema refuses is the caller's mistake: a
// refusal (`REFUSED`), as every kit extension answers it; a tool failing at its work stays an error.
import { expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import { Effect, Layer, Schema } from "effect"

import { AppEvents, REFUSED, defineApp, serve, tool } from "./app.ts"

const app = defineApp({
  name: "strict",
  version: "1",
  tools: [
    tool("hide", { description: "", input: Schema.Struct({ body: Schema.String }) }, ({ body }) =>
      body === "broken" ? Effect.fail(new Error("the kernel crashed")) : Effect.succeed(body),
    ),
  ],
})

/** What `ask` gets of the kit's MCP server, as a client. */
const through = async <A>(ask: (client: Client) => Promise<A>) =>
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* calling() {
        const [near, far] = InMemoryTransport.createLinkedPair()
        yield* serve(app, far)
        const client = new Client({ name: "switch", version: "1" })
        yield* Effect.promise(async () => {
          await client.connect(near)
        })
        return yield* Effect.promise(async () => await ask(client))
      }),
    ).pipe(Effect.provide(Layer.fresh(AppEvents.layer(app)))),
  )

const hide = async (args: Record<string, unknown>) =>
  await through(async (client) => await client.callTool({ name: "hide", arguments: args }))

test("its schema is still listed", async () => {
  const { tools } = await through(async (client) => await client.listTools())
  expect(tools[0]?.inputSchema).toMatchObject({ properties: { body: { type: "string" } } })
})

test("arguments its schema refuses are a refusal", async () => {
  const result = await hide({ body: 7 })
  expect(result.isError).toBe(true)
  expect(result._meta?.[REFUSED]).toBe(true)
  expect(JSON.stringify(result.content)).toContain("Invalid arguments for tool hide: body:")
})

test("arguments it takes reach the tool", async () => {
  const result = await hide({ body: "base" })
  expect(result.isError).not.toBe(true)
  expect(JSON.stringify(result.content)).toContain("base")
})

test("a tool failing at its work stays an error", async () => {
  const result = await hide({ body: "broken" })
  expect(result.isError).toBe(true)
  expect(result._meta?.[REFUSED]).toBeUndefined()
})
