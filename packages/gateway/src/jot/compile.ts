// Jot as the core uses it: a widget's source compiled once and kept, what its `meta` says of it, and
// the message a client that draws Jot gets, `createSurface` with its components and one data model
// (the tool's data and every #id's value).
import { Option, Schema } from "effect"
import type { Size, WidgetSetting } from "switch-ext-kit"

import { callJot } from "./wasm.ts"

const Component = Schema.StructWithRest(
  Schema.Struct({ id: Schema.String, component: Schema.String }),
  [Schema.Record(Schema.String, Schema.Unknown)],
)
type Component = typeof Component.Type

const Record = Schema.Record(Schema.String, Schema.Unknown)
type Record = typeof Record.Type

const State = Schema.Struct({ id: Schema.String, kind: Schema.String, node: Schema.String })

const decodeCompiled = Schema.decodeUnknownSync(
  Schema.Struct({
    ir: Schema.Struct({
      nodes: Schema.Array(Schema.Unknown),
      state: Schema.Record(Schema.String, State),
      data: Record,
    }),
    report: Schema.Struct({
      diagnostics: Schema.Array(
        Schema.Struct({
          line: Schema.Number,
          level: Schema.Literals(["info", "warn"]),
          message: Schema.String,
        }),
      ),
    }),
    host: Schema.Array(Schema.String),
  }),
)
const decodeSurface = Schema.decodeUnknownSync(
  Schema.Struct({
    catalogId: Schema.String,
    dataModel: Record,
    components: Schema.Array(Component),
  }),
)

/** What a widget's `meta` says of it, in the shape its extension's descriptor has. */
export interface JotMeta {
  readonly title?: string
  readonly size?: Size
  readonly refresh?: readonly string[]
  readonly settings?: readonly WidgetSetting[]
}

/** A Jot source compiled for data of some names. */
export interface CompiledJot {
  /** Jot's own catalog: a surface naming it is Jot's, drawn by a client's Jot engine. */
  readonly catalogId: string
  readonly components: readonly Component[]
  /** Every #id's default, and each list its source holds itself (a `data` block). */
  readonly defaults: Record
  /** The #ids, by the kind of value each holds. */
  readonly ids: ReadonlyMap<string, string>
  /** The #ids that are its placement's settings (the controls in its `meta`). */
  readonly settings: ReadonlySet<string>
  readonly meta: JotMeta
  /** Each element's line in the source (from 1), by its component's id. */
  readonly lines: ReadonlyMap<string, number>
  /** What the compiler didn't take, a line each, in its own words; empty when it's right. */
  readonly wrong: readonly string[]
  /** The IR as the compiler gave it, for Jot's own web renderer (page.ts). */
  readonly ir: Record
}

const text = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : "")

const record = (v: unknown): Record =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v))
    : {}

/** `4x3`: columns and rows. */
const unitsOf = (v: unknown) => {
  const m = /^(?<cols>[1-9]\d*)x(?<rows>[1-9]\d*)$/u.exec(text(v))
  return m?.groups ? { cols: Number(m.groups.cols), rows: Number(m.groups.rows) } : undefined
}

const ASPECTS = ["square", "wide", "tall", "auto"] as const

const sizeOf = (c: Component): Size | undefined => {
  const style = record(c.style)
  const said = text(style.aspect ?? c.aspect)
  const min = unitsOf(c.prop_min ?? c.min)
  const max = unitsOf(c.prop_max ?? c.max)
  const preferred = unitsOf(style.size ?? c.size)
  const ratio = Number(c.ratio)
  const aspect = ASPECTS.find((a) => a === said)
  const empty = c.empty === "hide" || c.empty === "line" ? c.empty : undefined
  const size: Size = {
    aspect: aspect ?? "auto",
    ...(ratio > 0 && { ratio }),
    ...(min && { min }),
    ...(preferred && { preferred }),
    ...(max && { max }),
    ...(c.grows === true && { grows: true }),
    ...(empty !== undefined && { empty }),
  }
  return aspect === undefined && Object.keys(size).length === 1 ? undefined : size
}

/** The #id a component's value is. */
const idOf = (c: Component) => {
  const at = text(record(c.value)["@path"])
  return at.startsWith("/") ? at.slice(1) : null
}

const childrenOf = (c: Component, all: ReadonlyMap<string, Component>) =>
  Array.isArray(c.children)
    ? c.children.flatMap((id) => {
        const child = all.get(text(id))
        return child ? [child] : []
      })
    : []

/** A setting's options: its words, or its `item "Label" value:x` children. */
const optionsOf = (c: Component, all: ReadonlyMap<string, Component>) =>
  Array.isArray(c.options)
    ? c.options.map((o) => {
        const given = record(o)
        const value = text(given.value ?? o)
        return { value, label: text(given.label) || value }
      })
    : childrenOf(c, all).map((i) => {
        const label = text(i.text)
        return { value: text(i.prop_value ?? record(i).value) || label, label }
      })

const metaOf = (components: readonly Component[], defaults: Record): JotMeta => {
  const meta = components.find((c) => c.component === "Meta")
  if (!meta) {
    return {}
  }
  const all = new Map(components.map((c) => [c.id, c]))
  const title = text(meta.title)
  const size = sizeOf(meta)
  const refresh = text(meta.refresh)
    .split(",")
    .map((r) => r.trim())
    .filter((r) => r !== "")
  const settings = childrenOf(meta, all).flatMap((c): WidgetSetting[] => {
    const key = idOf(c)
    const options = optionsOf(c, all)
    return key === null || options.length === 0
      ? []
      : [
          {
            key,
            label: text(c.text) || key,
            options,
            initial: text(defaults[key]) || (options[0]?.value ?? ""),
          },
        ]
  })
  return {
    ...(title !== "" && { title }),
    ...(size && { size }),
    ...(refresh.length > 0 && { refresh }),
    ...(settings.length > 0 && { settings }),
  }
}

const Node = Schema.Struct({
  key: Schema.String,
  line: Schema.optionalKey(Schema.Number),
  children: Schema.optionalKey(Schema.Array(Schema.Unknown)),
})
const decodeNode = Schema.decodeUnknownOption(Node)

const linesOf = (nodes: readonly unknown[]): readonly (readonly [string, number])[] =>
  nodes.flatMap((n) => {
    const node = Option.getOrNull(decodeNode(n))
    return node === null
      ? []
      : [
          ...(node.line === undefined ? [] : [[node.key, node.line] as const]),
          ...linesOf(node.children ?? []),
        ]
  })

const compileNow = (source: string, names: readonly string[]): CompiledJot => {
  const said = callJot("jot_compile", source, JSON.stringify({ final: true, dataKeys: names }))
  const { ir, report, host } = decodeCompiled(said)
  // The IR goes back whole, as it came: what's decoded of it here is only what's read.
  const whole = record(record(said).ir)
  const surface = decodeSurface(callJot("jot_to_surface", JSON.stringify(whole), "{}"))
  const wrong = report.diagnostics
    .filter((d) => d.level === "warn")
    .map((d) => `line ${String(d.line)}: ${d.message}`)
  const defaults = Object.fromEntries(
    Object.entries(surface.dataModel).filter(([name]) => !host.includes(name)),
  )
  const all = new Map(surface.components.map((c) => [c.id, c]))
  const meta = surface.components.find((c) => c.component === "Meta")
  const lines = linesOf(ir.nodes)
  const [first] = lines
  return {
    catalogId: surface.catalogId,
    components: surface.components,
    // The first element is the surface's root.
    lines: new Map(first === undefined ? lines : [...lines, ["root", first[1]]]),
    defaults,
    ids: new Map(Object.values(ir.state).map((s) => [s.id, s.kind])),
    settings: new Set(meta ? childrenOf(meta, all).flatMap((c) => idOf(c) ?? []) : []),
    meta: metaOf(surface.components, defaults),
    wrong: ir.nodes.length === 0 ? [...wrong, "nothing in it to draw"] : wrong,
    ir: whole,
  }
}

/** Sources kept compiled, the ones used last. */
const KEPT = 256
const compiled = new Map<string, CompiledJot>()

/** A source compiled for data of these names: once, then kept. */
export const compileJot = (source: string, names: readonly string[] = []): CompiledJot => {
  const sorted = names.toSorted()
  const key = Bun.hash(JSON.stringify([source, sorted])).toString(36)
  const had = compiled.get(key)
  const made = had ?? compileNow(source, sorted)
  compiled.delete(key)
  compiled.set(key, made)
  const oldest = compiled.keys().next()
  if (compiled.size > KEPT && oldest.done !== true) {
    compiled.delete(oldest.value)
  }
  return made
}

/** What a widget holds beside its data: its placement's input, its #ids as last set, what it asks. */
export interface Held {
  readonly input?: Record
  readonly values?: Record
  readonly asks?: readonly Asking[]
  /** No tool answers its data (a view the agent made): what's done to it is done, as to an #id. */
  readonly made?: boolean
}

/** An `?action` waiting for the agent. */
export interface Asking {
  readonly call: string
  readonly view: string
}

/**
 * A widget in Jot as a client that draws it gets it: one `createSurface`. A setting's #id is what the
 * placement's input says, any other what it was last set to, else its default. What its script made, and
 * what was done to the data of one with no tool, is as it was left, named in `kept`: what a tool answers is
 * the tool's.
 */
export const jotMessages = (
  name: string,
  source: string,
  data: Record,
  held: Held = {},
): readonly unknown[] => {
  const made = compileJot(source, Object.keys(data))
  const input = held.input ?? {}
  const settings = Object.fromEntries(
    [...made.settings].flatMap((id) => (id in input ? [[id, input[id]]] : [])),
  )
  const values = Object.fromEntries(
    Object.entries(held.values ?? {}).filter(
      ([id]) => (made.ids.has(id) || held.made === true || !(id in data)) && !made.settings.has(id),
    ),
  )
  const kept = Object.keys(values).filter((id) => !made.ids.has(id))
  return [
    {
      version: "1.0",
      createSurface: {
        surfaceId: name,
        catalogId: made.catalogId,
        dataModel: { ...data, ...made.defaults, ...values, ...settings },
        components: made.components,
        ...(kept.length > 0 && { kept }),
        ...(held.asks !== undefined && held.asks.length > 0 && { asks: held.asks }),
      },
    },
  ]
}
