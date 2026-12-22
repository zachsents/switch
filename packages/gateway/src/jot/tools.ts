// The agent's side of a widget in Jot: its answer to a `?action`, a look at what a widget holds now, and
// one it made changed wherever it's shown: a block that failed replaced in place (`fix <line>`, as Jot's
// live mode does), or all of it.
import { Brain, defineRead, EventId } from "@switch/brain"
import { Effect, Option, Schema } from "effect"
import { Rejected, tool } from "switch-ext-kit"

import { Gateway } from "../gateway.ts"
import { brainName, jotViewOf, keepView, readView } from "../views.ts"
import type { View } from "../views.ts"
import { compileJot } from "./compile.ts"
import type { Held } from "./compile.ts"
import { fenceAt, mended } from "./fences.ts"
import {
  AnswerWidget,
  asksIn,
  stateOf,
  WidgetAnswered,
  WidgetChanged,
  widgetKey,
  WidgetState,
} from "./records.ts"
import { JotGiven, jotView } from "./write.ts"

const heldRead = defineRead("gateway/jot/tools/held", (db, key: string, now: number) => ({
  values: stateOf(db, key),
  asks: asksIn(db, key, now),
}))

export const answerWidget = tool(
  "answer_widget",
  {
    closed: true,
    description:
      "Answer a widget's ?action the user pressed: `yes` lets it run, no doesn't, `why` in a few words. `call` is as the message about it gave it. It's yours to decide, never the user's queue's.",
    input: WidgetAnswered.payload,
  },
  (input) =>
    Effect.gen(function* answering() {
      const brain = yield* Brain
      yield* brain.dispatch({
        id: crypto.randomUUID(),
        type: AnswerWidget.type,
        source: "agent",
        payload: input,
      })
      return { answered: input.yes }
    }),
)

const Surface = Schema.Struct({
  createSurface: Schema.Struct({ dataModel: Schema.Record(Schema.String, Schema.Unknown) }),
})
const decodeSurface = Schema.decodeUnknownOption(Schema.NonEmptyArray(Surface))

/** A widget's messages with what it holds: from its extension, or the view the agent made. */
const drawnIn = (app: string, name: string, input: Record<string, unknown>, held: Held) =>
  Effect.gen(function* drawing() {
    if (app === brainName) {
      const view = Option.getOrNull(yield* readView(name))
      return view === null || !("jot" in view)
        ? null
        : { title: view.title, jot: view.jot, messages: jotViewOf(view, held) }
    }
    const gateway = yield* Gateway
    const its = yield* Effect.promise(async () => await gateway.jot(app, name))
    if (its === null || its.jot === null) {
      return null
    }
    const messages = yield* Effect.promise(async () => await gateway.view(app, name, input, held))
    return { title: its.title, jot: its.jot, messages }
  })

export const readWidget = tool(
  "read_widget",
  {
    description:
      "Look at a widget written in Jot, as it is now: its Jot, `data` (its tool's data and every #id's value, as last set by the user), and `asks`, the ?actions waiting for your answer. An app's (`app`, `name`, the `input` it's placed with) or one you made (`app` brain).",
    readOnly: true,
    input: Schema.Struct({
      app: Schema.String,
      name: Schema.String,
      input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  },
  ({ app, name, input = {} }) =>
    Effect.gen(function* looking() {
      const brain = yield* Brain
      const held = yield* brain.read(
        heldRead,
        widgetKey(app, name, app === brainName ? {} : input),
        Date.now(),
      )
      const drawn = yield* drawnIn(app, name, input, { input, values: held.values })
      if (drawn === null) {
        return yield* new Rejected({ reason: `No widget ${app}/${name} in Jot` })
      }
      const [surface] = Option.getOrElse(decodeSurface(drawn.messages), () => [])
      return {
        title: drawn.title,
        jot: drawn.jot,
        data: surface?.createSurface.dataModel ?? {},
        asks: held.asks.map(({ call, view, action }) => ({ call, view, action })),
      }
    }),
)

type Kept = Extract<View, { readonly jot: string }>

/** A widget of the agent's reads as `view` from now on, wherever it's shown; `anew`: data that goes over what the user did to it. */
const change = (name: string, view: Kept, anew: Readonly<Record<string, unknown>> = {}) =>
  Effect.gen(function* changing() {
    const version = yield* keepView(view)
    const brain = yield* Brain
    const widget = { app: brainName, name }
    const key = widgetKey(brainName, name, {})
    const held = yield* brain.read(heldRead, key, Date.now())
    const values = Object.fromEntries(Object.entries(anew).filter(([id]) => id in held.values))
    yield* brain.ingest([
      ...(Object.keys(values).length === 0
        ? []
        : [
            {
              id: EventId.make(`widget.state:${crypto.randomUUID()}`),
              type: WidgetState.type,
              source: "agent" as const,
              payload: { widget, key, values, by: "agent" },
            },
          ]),
      {
        id: EventId.make(`widget.changed:${crypto.randomUUID()}`),
        type: WidgetChanged.type,
        source: "agent",
        payload: { widget, version },
      },
    ])
  })

const Fix = Schema.Struct({ line: Schema.Int, code: Schema.String })

/** A widget with some of its blocks replaced. */
const fixedIn = (view: View | null, name: string, fixes: readonly (typeof Fix.Type)[]) =>
  Effect.gen(function* fixing() {
    if (view === null || !("jot" in view)) {
      return yield* new Rejected({ reason: `No widget ${name} in Jot of yours` })
    }
    const at = fixes.map((f) => ({ ...f, nth: fenceAt(view.jot, f.line)?.nth ?? null }))
    const none = at.filter((f) => f.nth === null)
    if (none.length > 0) {
      return yield* new Rejected({
        reason: `No block at line ${none.map((f) => String(f.line)).join(", ")}: give the line of the element that owns it`,
      })
    }
    let { jot } = view
    for (const f of at) {
      jot = mended(jot, f.nth ?? 0, f.code) ?? jot
    }
    return jot === view.jot
      ? yield* new Rejected({ reason: "That's the block as it was" })
      : { ...view, jot }
  })

export const fixWidget = tool(
  "fix_widget",
  {
    closed: true,
    description:
      "Change a widget you made, wherever it's shown: `name` its name. `fixes` replaces a block (a ```js, wgsl, vega-lite, css or html fence): `line` the line of the element that owns it, `code` the whole new block. `jot` replaces all of it, with the `data` it reads (as it was, left out) and a new `title` if it needs one: what the user set in it stays set, but for what `data` gives anew.",
    input: Schema.Struct({
      name: Schema.String,
      fixes: Schema.optionalKey(Schema.NonEmptyArray(Fix)),
      title: Schema.optionalKey(Schema.String),
      jot: Schema.optionalKey(JotGiven.jot),
      data: JotGiven.data,
    }),
  },
  ({ name, fixes, title, jot, data }) =>
    Effect.gen(function* fixing() {
      if ((fixes === undefined) === (jot === undefined)) {
        return yield* new Rejected({ reason: "Give one: fixes, or the whole jot" })
      }
      const was = Option.getOrNull(yield* readView(name))
      if (was === null) {
        return yield* new Rejected({ reason: `No widget ${name} of yours` })
      }
      if (jot !== undefined) {
        const rows = data ?? ("data" in was ? was.data : undefined)
        yield* change(name, yield* jotView(title ?? was.title, jot, rows), data)
        return { changed: name }
      }
      const view = yield* fixedIn(was, name, fixes ?? [])
      yield* change(name, view)
      const { wrong } = compileJot(view.jot, Object.keys(view.data ?? {}))
      return { fixed: (fixes ?? []).map((f) => f.line), ...(wrong.length > 0 && { wrong }) }
    }),
)
