// What a client asks of the core for a widget drawn from Jot, beside its extension's own tools
// (`POST /widgets/brain/widget_…`): an `!action` in a view the agent made wakes its space's agent, a
// `?action` waits for the agent's yes or no, #ids are kept and told to every other client, a chart
// its parts can't draw is drawn, and a block that failed goes back to the agent that wrote it. Each
// carries its call's id (`?id=`), so one sent twice is taken once.
import type { Database } from "bun:sqlite"
import {
  defineRead,
  EventId,
  HOME,
  placedInput,
  reportError,
  spaceFor,
  WidgetInput,
} from "@switch/brain"
import type { BrainShape, Incoming } from "@switch/brain"
import { Effect, Option, Schema } from "effect"

import type { Held } from "./compile.ts"
import { compileJot } from "./compile.ts"
import { fenceAt, numbered } from "./fences.ts"
import type { Plot, Plotted } from "./plot.ts"
import {
  asksIn,
  JotActed,
  JotAsked,
  JotFaulted,
  madeOf,
  stateOf,
  widgetKey,
  WidgetRef,
  WidgetState,
} from "./records.ts"

/** The app a view the agent made is a widget of (views.ts). */
const BRAIN = "brain"

type Values = Readonly<Record<string, unknown>>

/** A view's faults given to its agent, at most, as Jot's live mode mends a widget. */
export const FAULTS_MAX = 3
/** How long a block given to its agent counts as being fixed. */
const FIXING_MS = 10 * 60 * 1000
/** #ids at rest are written once nothing changed them for this long, or this long after the first. */
const REST_MS = 400
const HELD_MS = 5000
/** What a widget's #ids may hold in one write. */
const STATE_MAX = 64 * 1024
/** Calls remembered by id, the latest. */
const CALLS_KEPT = 1000

const Pressed = Schema.Struct({
  widget: WidgetRef,
  call: Schema.String,
  view: Schema.String,
  action: Schema.String,
  args: Schema.optionalKey(Schema.Unknown),
  value: Schema.optionalKey(Schema.Unknown),
  item: Schema.optionalKey(Schema.Unknown),
  state: Schema.optionalKey(Schema.Unknown),
})
type Pressed = typeof Pressed.Type
const Setting = Schema.Struct({ widget: WidgetRef, values: WidgetInput, by: Schema.String })
const Faulted = Schema.Struct({
  widget: WidgetRef,
  block: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  node: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  nodeLine: Schema.Finite,
  message: Schema.String,
})
const Plotting = Schema.Struct({
  spec: Schema.Unknown,
  dark: Schema.Boolean,
  w: Schema.Finite,
  h: Schema.Finite,
})
const decode = {
  widget_act: Schema.decodeUnknownOption(Schema.fromJsonString(Pressed)),
  widget_ask: Schema.decodeUnknownOption(Schema.fromJsonString(Pressed)),
  widget_state: Schema.decodeUnknownOption(Schema.fromJsonString(Setting)),
  widget_plot: Schema.decodeUnknownOption(Schema.fromJsonString(Plotting)),
  widget_fault: Schema.decodeUnknownOption(Schema.fromJsonString(Faulted)),
}

/** The input a widget is drawn with: its own as given, else its placement's (its first one's when none is named). */
const inputOf = (db: Database, w: WidgetRef): Values =>
  w.input ?? placedInput(db, w.app, w.name, w.placement) ?? {}

const first = (db: Database, sql: string, arg: string) =>
  db.query<{ space: string | null }, [string]>(sql).get(arg)?.space ?? null

/** Where a widget is: the space it's said to be in, its message's, item's or placement's, or where it was made. */
const spaceOf = (db: Database, w: WidgetRef) =>
  spaceFor(
    db,
    w.space ??
      (w.message === undefined
        ? null
        : first(db, "SELECT space FROM messages WHERE seq = ?", String(w.message))) ??
      (w.item === undefined
        ? null
        : first(db, "SELECT space FROM action_items WHERE id = ?", w.item)) ??
      (w.placement === undefined
        ? null
        : first(db, "SELECT space FROM widgets WHERE id = ?", w.placement)) ??
      (w.app === BRAIN ? madeOf(db, w.name).space : null) ??
      HOME,
    null,
  )

const whereRead = defineRead("gateway/jot/where", (db, w: WidgetRef) => ({
  space: spaceOf(db, w),
  // A view the agent made takes no input: it's the same one wherever it's shown.
  key: widgetKey(w.app, w.name, w.app === BRAIN ? {} : inputOf(db, w)),
}))
const heldRead = defineRead("gateway/jot/held", (db, key: string, now: number) => ({
  values: stateOf(db, key),
  asks: asksIn(db, key, now),
}))
const madeRead = defineRead("gateway/jot/made", (db, name: string) => madeOf(db, name))

const clipped = (v: unknown, most: number) => {
  const words = JSON.stringify(v) ?? ""
  return words.length > most ? `${words.slice(0, most)}…` : words
}

const given = (v: unknown) =>
  v !== undefined &&
  v !== null &&
  !(typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0)

/** A view's element: its id is its component's, and which row's when a list repeats it. */
const lineOf = (source: string | null, view: string) => {
  const id = /^(?:root|n\d+)/u.exec(view)?.[0]
  const line = source === null || id === undefined ? undefined : compileJot(source).lines.get(id)
  return line === undefined ? null : { line, code: (source?.split("\n")[line - 1] ?? "").trim() }
}

/** What was pressed and what it carried, as the agent reads it. */
const pressedLines = (p: Pressed, source: string | null) => {
  const at = lineOf(source, p.view)
  return [
    at === null ? "" : `Line ${String(at.line)} of it: \`${at.code}\``,
    given(p.args) ? `With: ${clipped(p.args, 4000)}` : "",
    given(p.value) ? `Its value: ${clipped(p.value, 2000)}` : "",
    given(p.item) ? `On the row: ${clipped(p.item, 4000)}` : "",
    given(p.state) ? `The widget's state: ${clipped(p.state, 4000)}` : "",
  ].filter((l) => l !== "")
}

const actLines = (p: Pressed, title: string, source: string | null) =>
  [
    `The user pressed !${p.action} in "${title}", a widget you made (${p.widget.app}/${p.widget.name}).`,
    ...pressedLines(p, source),
    "Do what it asks, as if they had said it here.",
  ].join("\n")

const askLines = (p: Pressed, title: string, source: string | null) =>
  [
    `The user pressed ?${p.action} in "${title}" (widget ${p.widget.app}/${p.widget.name}), which runs only if you approve it.`,
    ...pressedLines(p, source),
    `Decide it yourself and answer now with the brain's answer_widget: {"call": "${p.call}", "yes": true or false, "why": a few words}. It waits on the widget, and never goes in the user's queue. Yes runs it: do nothing of it yourself on that alone.`,
  ].join("\n")

/** What a failing block's agent reads: Jot's own words for a repair (its server/repair.ts), with the tool that does it. */
const faultLines = (
  name: string,
  title: string,
  f: typeof Faulted.Type,
  code: string,
  left: number,
) =>
  `"${title}", a widget you made (${BRAIN}/${name}), is drawn, but a block in it failed as it ran:

${JSON.stringify({ block: f.block, node: f.node, line: f.line ?? undefined, nodeLine: f.nodeLine, message: f.message.slice(0, 600) })}
${numbered(code.slice(0, 6000))}

Fix only that block: call the brain's fix_widget with {"name": "${name}", "fixes": [{"line": ${String(f.nodeLine)}, "code": the whole corrected block}]}. It changes wherever the widget is shown. Check the block's contract: WGSL types and reserved names, the canvas API's real functions, strict JSON for Vega-Lite. Say nothing to the user about it.${left === 0 ? " It's the last try." : ""}`

interface Answer {
  readonly status: number
  readonly body: Readonly<Record<string, unknown>>
}
/** The wire's fields as they are, and as a tool's result has them, so a client reads either. */
const answer = (fields: Record<string, unknown>): Answer => ({
  status: 200,
  body: { ...fields, content: [], structuredContent: fields },
})
const refused = (why: string, status = 400): Answer => ({
  status,
  body: { isError: true, content: [{ type: "text", text: why }] },
})
const responded = ({ status, body }: Answer) =>
  Response.json(body, { status, headers: { "Access-Control-Allow-Origin": "*" } })

interface Resting {
  widget: WidgetRef
  by: string
  values: Values
  readonly since: number
  timer: ReturnType<typeof setTimeout>
  readonly written: Promise<void>
  readonly write: () => void
}

export interface JotLive {
  /** A client's `POST /widgets/brain/<name>`, or null when `name` is none of these. */
  readonly post: (request: Request, name: string) => Promise<Response | null>
  /** What a widget holds: its #ids as last set, and what waits for the agent in it. */
  readonly held: (app: string, name: string, input: Values) => Promise<Held>
}

/** The live side of widgets in Jot, given the brain, their sources, and what draws a chart. */
export const jotLive = ({
  brain,
  source,
  plot,
  rest = REST_MS,
}: {
  readonly brain: Pick<BrainShape, "read" | "ingest">
  /** A widget's title and its Jot (null when it has none). */
  readonly source: (
    app: string,
    name: string,
  ) => Promise<{ readonly title: string; readonly jot: string | null } | null>
  readonly plot: Plot
  readonly rest?: number
}): JotLive => {
  const resting = new Map<string, Resting>()
  const taken = new Map<string, Promise<Answer>>()

  const ingest = async (event: Omit<Incoming, "id"> & { readonly id: string }) => {
    await Effect.runPromise(brain.ingest([{ ...event, id: EventId.make(event.id) }]))
  }

  const write = async (key: string, r: Resting) => {
    if (resting.get(key) === r) {
      resting.delete(key)
    }
    const now = await Effect.runPromise(brain.read(heldRead, key, Date.now()))
    const values = Object.fromEntries(
      Object.entries(r.values).filter(([id, v]) => !Bun.deepEquals(now.values[id], v)),
    )
    if (Object.keys(values).length > 0) {
      await ingest({
        id: `widget.state:${crypto.randomUUID()}`,
        type: WidgetState.type,
        source: "user",
        payload: { widget: r.widget, key, values, by: r.by },
      })
    }
  }

  /** #ids set in a widget, written once they rest: what another copy set is written before it. */
  const set = async (key: string, s: typeof Setting.Type) => {
    const had = resting.get(key)
    if (had !== undefined && had.by !== s.by) {
      clearTimeout(had.timer)
      had.write()
      await had.written
    }
    const now = resting.get(key)
    if (now !== undefined) {
      now.values = { ...now.values, ...s.values }
      now.widget = s.widget
      clearTimeout(now.timer)
      now.timer = setTimeout(
        now.write,
        Math.max(0, Math.min(rest, now.since + HELD_MS - Date.now())),
      )
      await now.written
      return
    }
    const { promise, resolve, reject } = Promise.withResolvers<undefined>()
    let begun = false
    const written = async () => {
      try {
        await write(key, r)
        resolve(undefined)
      } catch (error) {
        reject(error)
      }
    }
    const r: Resting = {
      widget: s.widget,
      by: s.by,
      values: s.values,
      since: Date.now(),
      written: promise,
      write: () => {
        if (!begun) {
          begun = true
          void written()
        }
      },
      timer: setTimeout(() => {
        r.write()
      }, rest),
    }
    resting.set(key, r)
    await promise
  }

  const pressed = async (kind: "act" | "ask", p: Pressed) => {
    if (kind === "act" && p.widget.app !== BRAIN) {
      return refused(`${p.widget.app}'s actions are its own tools`)
    }
    const its = await source(p.widget.app, p.widget.name)
    if (its === null) {
      return refused("No such widget", 404)
    }
    const { space, key } = await Effect.runPromise(brain.read(whereRead, p.widget))
    const event = kind === "act" ? JotActed : JotAsked
    await ingest({
      id: `${event.type}:${p.call}`,
      type: event.type,
      source: "user",
      payload: {
        call: p.call,
        widget: p.widget,
        key,
        space,
        view: p.view,
        action: p.action,
        text: (kind === "act" ? actLines : askLines)(p, its.title, its.jot),
      },
    })
    return answer({})
  }

  const faulted = async (f: typeof Faulted.Type) => {
    const { app, name } = f.widget
    const its = await source(app, name)
    if (its === null || its.jot === null) {
      return answer({ fixing: false })
    }
    if (app !== BRAIN) {
      reportError({
        surface: `extension:${app}`,
        message: `Widget ${name}, line ${String(f.nodeLine)}: ${f.message}`,
      })
      return answer({ fixing: false })
    }
    const fence = fenceAt(its.jot, f.nodeLine)
    if (fence === null) {
      return answer({ fixing: false })
    }
    const code = Bun.hash(fence.code).toString(36)
    const made = await Effect.runPromise(brain.read(madeRead, name))
    const had = made.faults.find((x) => x.block === fence.nth && x.code === code)
    if (had !== undefined) {
      return answer({ fixing: Date.now() - had.time < FIXING_MS })
    }
    if (made.faults.length >= FAULTS_MAX) {
      return answer({ fixing: false })
    }
    const { space } = await Effect.runPromise(brain.read(whereRead, f.widget))
    await ingest({
      // Two clients showing it say the same at once: one turn.
      id: `jot.faulted:${name}:${String(fence.nth)}:${code}`,
      type: JotFaulted.type,
      source: "core",
      payload: {
        name,
        block: fence.nth,
        code,
        thread: made.thread,
        space,
        text: faultLines(name, its.title, f, fence.code, FAULTS_MAX - made.faults.length - 1),
      },
    })
    return answer({ fixing: true })
  }

  const plotted = async (p: typeof Plotting.Type) => {
    const drawn: Plotted = await plot(p)
    return "wrong" in drawn ? refused(drawn.wrong) : answer({ ...drawn })
  }

  const take = async (name: string, body: string) => {
    if (name === "widget_act" || name === "widget_ask") {
      const p = Option.getOrNull(decode[name](body))
      return p === null
        ? refused("Give widget, call, view and action")
        : await pressed(name === "widget_act" ? "act" : "ask", p)
    }
    if (name === "widget_state") {
      const s = Option.getOrNull(decode.widget_state(body))
      if (s === null) {
        return refused("Give widget, values and by")
      }
      if (JSON.stringify(s.values).length > STATE_MAX) {
        return refused("Too much to keep: a widget's state is its #ids, not its data", 413)
      }
      const { key } = await Effect.runPromise(brain.read(whereRead, s.widget))
      await set(key, s)
      return answer({})
    }
    if (name === "widget_plot") {
      const p = Option.getOrNull(decode.widget_plot(body))
      return p === null ? refused("Give spec, dark, w and h") : await plotted(p)
    }
    const f = Option.getOrNull(decode.widget_fault(body))
    return f === null ? refused("Give widget, nodeLine and message") : await faulted(f)
  }

  const once = async (id: string | null, run: () => Promise<Answer>) => {
    const running = (id === null ? undefined : taken.get(id)) ?? run()
    if (id !== null && !taken.has(id)) {
      taken.set(id, running)
      const oldest = taken.keys().next()
      if (taken.size > CALLS_KEPT && oldest.done !== true) {
        taken.delete(oldest.value)
      }
    }
    try {
      return responded(await running)
    } catch (error) {
      // Not taken: sent again, it's tried again.
      if (id !== null) {
        taken.delete(id)
      }
      return responded(refused(String(error), 500))
    }
  }

  return {
    post: async (request, name) =>
      Object.hasOwn(decode, name)
        ? await once(
            // A chart asked again is drawn again: it's nothing to remember.
            name === "widget_plot" ? null : new URL(request.url).searchParams.get("id"),
            async () => await take(name, await request.text()),
          )
        : null,
    held: async (app, name, input) => {
      const key = widgetKey(app, name, input)
      const kept = await Effect.runPromise(brain.read(heldRead, key, Date.now()))
      return {
        input,
        values: { ...kept.values, ...resting.get(key)?.values },
        asks: kept.asks.map(({ call, view }) => ({ call, view })),
      }
    },
  }
}
