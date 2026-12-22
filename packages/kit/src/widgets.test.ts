// A widget's resource is its source in Jot, listed with its descriptor.
import { expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import { Effect, Layer } from "effect"

import { AppEvents, defineApp, JOT_MIME_TYPE, serve, WIDGET } from "./app.ts"

const jot = 'text "Hi"\n'
const app = defineApp({
  name: "shop",
  version: "1",
  tools: [],
  widgets: [
    { name: "one", title: "One", surfaces: ["space"], resource: "ui://shop/one", jot },
    { name: "made", surfaces: ["space"], resource: "ui://shop/made", jot: () => jot },
  ],
})

const listed = await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* calling() {
      const [near, far] = InMemoryTransport.createLinkedPair()
      yield* serve(app, far)
      const client = new Client({ name: "switch", version: "1" })
      return yield* Effect.promise(async () => {
        await client.connect(near)
        const { resources } = await client.listResources()
        return await Promise.all(
          resources.map(async (r) => {
            const { contents } = await client.readResource({ uri: r.uri })
            return { ...r, contents }
          }),
        )
      })
    }),
  ).pipe(Effect.provide(Layer.fresh(AppEvents.layer(app)))),
)
const its = (name: string) => listed.find((r) => r.uri === `ui://shop/${name}`)

test("a widget's resource is its Jot, listed as that with its descriptor", () => {
  expect(its("one")).toMatchObject({ name: "One", mimeType: JOT_MIME_TYPE })
  expect(its("one")?.contents).toEqual([
    { uri: "ui://shop/one", mimeType: JOT_MIME_TYPE, text: jot },
  ])
  expect(its("one")?._meta).toEqual({
    [WIDGET]: { name: "one", title: "One", surfaces: ["space"], resource: "ui://shop/one" },
  })
})

test("one made as it's read, titled by its name until its meta says", () => {
  expect(its("made")?.contents).toEqual([
    { uri: "ui://shop/made", mimeType: JOT_MIME_TYPE, text: jot },
  ])
  expect(its("made")?._meta?.[WIDGET]).toMatchObject({ title: "made" })
})
