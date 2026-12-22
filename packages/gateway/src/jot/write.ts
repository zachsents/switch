// What an agent writes in Jot to show, checked before it's kept: the compiler's own words for what's
// wrong, at its line, and a picture of it on demand.
import { Blobs, hashOf } from "@switch/brain"
import { Effect, Option, Schema } from "effect"
import { answer, Rejected, tool } from "switch-ext-kit"

import { Gateway } from "../gateway.ts"
import { widgetPage } from "../pages/render.ts"
import { Preview } from "../preview.ts"
import { brainName, readView } from "../views.ts"
import { compileJot } from "./compile.ts"
import type { CompiledJot } from "./compile.ts"
import { jotHtml } from "./page.ts"

/** Longest a widget's Jot may be. */
export const JOT_MAX = 200_000

const Data = Schema.Record(Schema.String, Schema.Unknown)

/** A widget as an agent writes it. */
export const JotGiven = {
  jot: Schema.String.check(Schema.isMaxLength(JOT_MAX)),
  data: Schema.optionalKey(Data),
}

/** The widgets it draws in it (`widget src:app/name`) that aren't there. */
const missingIn = (made: CompiledJot) =>
  Effect.gen(function* checking() {
    const gateway = yield* Gateway
    const offered = new Set(gateway.widgets().map((w) => `${w.app}/${w.name}`))
    const missing: string[] = []
    for (const { component, src } of made.components) {
      if (component !== "Widget" || typeof src !== "string") {
        continue
      }
      const [app = "", name = ""] = src.split("/")
      const there = app === brainName ? Option.isSome(yield* readView(name)) : offered.has(src)
      if (!there) {
        missing.push(src)
      }
    }
    return missing
  })

/** What's wrong with a widget as written, a line each; none when it's right. */
const wrongIn = (jot: string, data: typeof Data.Type | undefined) =>
  Effect.gen(function* checking() {
    const made = compileJot(jot, Object.keys(data ?? {}))
    const missing = yield* missingIn(made)
    return [...made.wrong, ...missing.map((src) => `no widget ${src}`)]
  })

/** A widget in Jot as it's kept, or everything wrong with it at once. */
export const jotView = (title: string, jot: string, data?: typeof Data.Type) =>
  Effect.gen(function* checking() {
    const wrong = yield* wrongIn(jot, data)
    return wrong.length > 0
      ? yield* new Rejected({ reason: `Not shown, fix these:\n${wrong.join("\n")}` })
      : { title, jot, ...(data !== undefined && { data }) }
  })

/** Where each blob a widget names is on this machine, for a picture of it drawn here. */
const filesIn = (jot: string, data: typeof Data.Type | undefined) =>
  Effect.gen(function* finding() {
    const blobs = yield* Blobs
    const named = `${jot}${JSON.stringify(data ?? {})}`.match(/[0-9a-f]{64}/gu) ?? []
    const files = new Map<string, string>()
    for (const name of new Set(named)) {
      const hash = hashOf(name)
      const at = hash === null ? null : yield* blobs.path(hash)
      if (at !== null) {
        files.set(name, Bun.pathToFileURL(at).href)
      }
    }
    return files
  })

export const previewWidget = tool(
  "preview_widget",
  {
    description:
      "Look at a widget in Jot before you show it: a picture at `width` (240 to 1600; 400 by default, a phone's chat, wider on a desktop) in `appearance` dark (default) or light, `wrong` (what the compiler didn't take, each with its line) and `console` (a block that failed as it ran, with its line). Worth it for a block (canvas, shader, chart spec) or a dense layout; plain parts need none. A shader isn't run in it: what's wrong with one comes back to you once it's shown.",
    readOnly: true,
    input: Schema.Struct({
      ...JotGiven,
      width: Schema.optionalKey(Schema.Finite),
      appearance: Schema.optionalKey(Schema.Literals(["dark", "light"])),
    }),
  },
  (input) =>
    Effect.gen(function* previewing() {
      const { jot, data } = input
      const wrong = yield* wrongIn(jot, data)
      const files = yield* filesIn(jot, data)
      const image = (src: string) =>
        src.startsWith("https://") ? src : (files.get(src.slice(-64)) ?? null)
      const width = Math.round(Math.min(1600, Math.max(240, input.width ?? 400)))
      const preview = yield* Preview
      const shot = yield* preview
        .capture({
          page: widgetPage(jotHtml({ jot, data }, { image, paper: false, whole: true })),
          width,
          appearance: input.appearance ?? "dark",
        })
        .pipe(Effect.mapError((reason) => new Rejected({ reason })))
      const said = { width, contentHeight: shot.contentHeight, wrong, console: shot.console }
      return answer(said, [
        { type: "image", data: shot.png, mimeType: "image/png" },
        { type: "text", text: JSON.stringify(said) },
      ])
    }),
)
