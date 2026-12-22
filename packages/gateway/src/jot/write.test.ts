// What an agent writes in Jot: refused with the compiler's words and lines when it's wrong, kept when it's
// right, and looked at as a picture page that shows all of it, its controls too.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Blobs, Brain, spacesConfig } from "@switch/brain"
import { Models } from "@switch/models"
import { Effect, Layer, ManagedRuntime, Option } from "effect"
import { Caller } from "switch-ext-kit"

import { widgetOf } from "../brain.ts"
import { Gateway } from "../gateway.ts"
import { widgetPage } from "../pages/render.ts"
import { Preview } from "../preview.ts"
import { readView } from "../views.ts"
import { compileJot } from "./compile.ts"
import guide from "./guide.md" with { type: "text" }
import { jotHtml } from "./page.ts"
import { jotConfig } from "./records.ts"
import { previewWidget } from "./write.ts"

const dir = mkdtempSync(path.join(tmpdir(), "jot-write-"))
let looked = ""
const eyes = Layer.succeed(Preview, {
  capture: ({ page }) => {
    looked = page
    return Effect.succeed({ png: "AA==", contentHeight: 90, capturedHeight: 90, console: [] })
  },
  print: () => Effect.fail("no"),
  rasterize: () => Effect.fail("no"),
})
const runtime = ManagedRuntime.make(
  Gateway.layer({ plugs: [] }).pipe(
    Layer.provide(Layer.mock(Models, {})),
    Layer.provideMerge(
      Brain.layer({
        path: ":memory:",
        events: [...spacesConfig.events, ...jotConfig.events],
        projections: [...spacesConfig.projections, ...jotConfig.projections],
        commands: [...spacesConfig.commands, ...jotConfig.commands],
      }),
    ),
    Layer.provideMerge(Blobs.layer({ dir })),
    Layer.provideMerge(eyes),
  ),
)
afterAll(async () => {
  await runtime.dispose()
  rmSync(dir, { recursive: true, force: true })
})

const none = () => null
const nobody = { thread: null, space: null }
const given = async (jot: string, data?: Record<string, unknown>) =>
  await runtime.runPromise(
    widgetOf({ title: "Spools", jot, ...(data && { data }) }).pipe(
      Effect.provideService(Caller, nobody),
      Effect.result,
    ),
  )

test("the guide's own example is right", () => {
  const example = /```\n(?<jot>[\s\S]*?)\n```/u.exec(guide)?.groups?.jot ?? ""
  expect(example).toContain("table @rows")
  expect(compileJot(example, ["rows"]).wrong).toEqual([])
})

test("one that's right is kept with its data, under its hash", async () => {
  const made = await given('list @rows\n  text "{^name}"\n', { rows: [{ name: "PLA" }] })
  expect(made).toMatchObject({ _tag: "Success", success: { widget: { app: "brain" } } })
  const name = made._tag === "Success" ? made.success.widget.name : ""
  const view = await runtime.runPromise(readView(name))
  expect(Option.getOrNull(view)).toMatchObject({
    title: "Spools",
    data: { rows: [{ name: "PLA" }] },
  })
})

test("one that's wrong isn't, and every line that is comes back at once", async () => {
  const made = await given(
    'col\n  zzgrommet "a"\n  text "b"\n  wobble "c"\n  widget src:shop/none\n',
  )
  const why = made._tag === "Failure" ? made.failure.reason : ""
  expect(why).toContain("line 2: unknown component 'zzgrommet'")
  expect(why).toContain("line 4")
  expect(why).toContain("no widget shop/none")
})

test("the agent looks at all of it, and hears what's wrong beside the picture", async () => {
  const jot = 'col\n  zzgrommet "a"\n  button "Order" !order args:{id:@id}\n  feed tool:camera\n'
  const seen = await runtime.runPromise(previewWidget.run({ jot, data: { id: 7 } }))
  expect(JSON.stringify(seen)).toContain("unknown component 'zzgrommet'")
  expect(looked).toContain("Order")
  expect(looked).toContain("A live picture, in the Switch app")
  const drawn = jotHtml({ jot, data: { id: 7 } }, { image: none, paper: false, whole: true })
  expect(looked).toBe(widgetPage(drawn))
})
