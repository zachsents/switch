// A widget carries its Jot beside its components as one more content of the same resource, with its own
// mime type: a core that reads only A2UI's finds just what it always did.
import { expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import { Effect, Layer } from "effect"

import { A2UI_MIME_TYPE, AppEvents, defineApp, JOT, JOT_MIME_TYPE, serve, WIDGET } from "./app.ts"

const a2ui = () => [{ version: "1.0", createSurface: { surfaceId: "w" } }]
const jot = 'text "Hi"\n'
const about = { title: "One", surfaces: ["space"] } as const
const app = defineApp({
  name: "shop",
  version: "1",
  tools: [],
  widgets: [
    { ...about, name: "both", resource: "ui://shop/both", a2ui, jot },
    { ...about, name: "older", resource: "ui://shop/older", a2ui },
    { name: "only", surfaces: ["space"], resource: "ui://shop/only", jot: () => jot },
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
/** What a core that knows only A2UI reads, as the one before Jot did. */
const older = (name: string) =>
  its(name)?.contents.flatMap((x) => (x.mimeType === A2UI_MIME_TYPE && "text" in x ? [x.text] : []))

test("both: the components as ever, and the Jot beside them", () => {
  expect(older("both")).toEqual([JSON.stringify(a2ui())])
  expect(its("both")?.contents[1]).toEqual({
    uri: "ui://shop/both",
    mimeType: JOT_MIME_TYPE,
    text: jot,
  })
  expect(its("both")?._meta?.[JOT]).toBe(true)
  expect(its("both")?._meta?.[WIDGET]).toEqual({
    ...about,
    name: "both",
    resource: "ui://shop/both",
  })
})

test("components alone answer exactly as before", () => {
  expect(its("older")?.contents).toHaveLength(1)
  expect(its("older")?.mimeType).toBe(A2UI_MIME_TYPE)
  expect(its("older")?._meta).toEqual({
    [WIDGET]: { ...about, name: "older", resource: "ui://shop/older" },
  })
})

test("Jot alone: titled by its name until its meta says", () => {
  expect(older("only")).toEqual([])
  expect(its("only")?.contents).toHaveLength(1)
  expect(its("only")?._meta?.[WIDGET]).toMatchObject({ title: "only" })
})

test("a widget that draws nothing is refused as it's defined", () => {
  expect(() =>
    defineApp({
      name: "shop",
      version: "1",
      tools: [],
      widgets: [{ ...about, name: "none", resource: "ui://shop/none" }],
    }),
  ).toThrow("draws nothing")
})
