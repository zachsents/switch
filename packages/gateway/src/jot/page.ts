// A widget in Jot on a published page: drawn by Jot's own web renderer from the compiled widget the page
// holds, so its tabs, sliders, sorting and scripts work there. A page is public and reaches nothing of
// Switch's, so what it holds is cut to that first: no action, nor what one is called with; no control that
// only asks something of Switch; no field of the data that nothing on the page reads. What only the app
// shows (a camera, a model, another widget) is said in its place.
import { readFileSync } from "node:fs"

import look from "./page.css" with { type: "text" }
import charts from "./built/chart.txt" with { type: "file" }
import built from "./built/page.txt" with { type: "file" }
import styles from "./built/style.txt" with { type: "file" }
import sandbox from "./built/sandbox.txt" with { type: "file" }
import { compileJot } from "./compile.ts"

type Fields = Readonly<Record<string, unknown>>

/** An element of the compiled widget, in the shape Jot's renderer reads (its `IRNode`). */
interface Node extends Fields {
  readonly key: string
  readonly type: string
  readonly props: Fields
  readonly events: readonly { readonly kind: string; readonly action: string }[]
  readonly children: readonly Node[]
}

const isFields = (v: unknown): v is Fields =>
  typeof v === "object" && v !== null && !Array.isArray(v)
const record = (v: unknown): Fields => (isFields(v) ? v : {})
const listOf = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : [])
const wordOf = (v: unknown) => (typeof v === "string" ? v : "")

const nodeOf = (v: unknown): Node => {
  const n = record(v)
  return {
    ...n,
    key: wordOf(n.key),
    type: wordOf(n.type),
    props: record(n.props),
    events: listOf(n.events).map((e) => ({
      kind: wordOf(record(e).kind),
      action: wordOf(record(e).action),
    })),
    children: listOf(n.children).map(nodeOf),
  }
}

const everyNode = (nodes: readonly Node[]): readonly Node[] =>
  nodes.flatMap((n) => [n, ...everyNode(n.children)])

const escapeOf = (n: Node) => {
  const e = record(n.escape)
  return { lang: wordOf(e.lang), source: wordOf(e.source) }
}

// ---- What a page can do of a widget

/** What a press asks of Switch: never on a page. */
const ASKS = ["args", "action", "open", "tool", "field", "live"]
/** What a press does by itself, in the browser. */
const DOES = ["toggles", "opens", "inc", "copy", "href", "url", "close"]
const MENUS = new Set(["menu", "menubar", "command"])
/** What only the app shows, as the page says it. */
const ONLY_IN_APP: Readonly<Record<string, string>> = {
  model: "A 3D model, in the Switch app",
  feed: "A live picture, in the Switch app",
  widget: "Another widget, in the Switch app",
}

const without = (props: Fields, names: readonly string[]): Fields =>
  Object.fromEntries(Object.entries(props).filter(([k]) => !names.includes(k)))

/** Whether it shows, as it did: the same conditions, on what stands in for it. */
const shownWhen = (props: Fields): Fields =>
  Object.fromEntries(Object.entries(props).filter(([k]) => k === "when" || k === "unless"))

const has = (props: Fields, names: readonly string[]) => names.some((k) => props[k] !== undefined)

/** A key cell as what it holds: no choices, and not there where its data makes it one to press. */
const cellOf = (props: Fields): Fields => ({
  ...(isFields(props.press) && { unless: props.press }),
  ...without(props, [...ASKS, "groups", "press"]),
})

const note = (n: Node, said: string): Node => ({
  ...n,
  type: "pagenote",
  props: { ...shownWhen(n.props), said },
  events: [],
  children: [],
})

type Heard = (action: string) => boolean

/** Whether a page has nothing of it: what the core reads, not shown. */
const unseen = (n: Node) => n.type === "meta" || (n.type === "data" && escapeOf(n).source !== "")

/** What only the app shows: what's written over it, without it, or what it is. */
const standIn = (n: Node, said: string, over: readonly Node[]): Node =>
  over.length === 0
    ? note(n, said)
    : { ...n, type: "col", props: shownWhen(n.props), events: [], children: over }

/** What an element asks of Switch, and what it does by itself. */
const doingOf = (n: Node, heard: Heard) => {
  // One with a body for a tool calls it, whatever a script makes of the answer.
  const calls = has(n.props, ["args", "action"])
  const events = n.events.filter((e) => e.kind === "after" && !calls && heard(e.action))
  return {
    events,
    asked: events.length < n.events.length || has(n.props, ASKS),
    own: events.length > 0 || has(n.props, DOES),
  }
}

/** Whether all it's for is asking: a control in a menu or a key, or a field whose words go to a tool. */
const onlyAsks = (n: Node, under: string) => {
  if (n.type === "input" || n.type === "textarea") {
    return n.id === undefined
  }
  // A key that also holds a value says it.
  return n.type === "pick"
    ? n.props.press === true
    : n.type === "button" || (n.type === "item" && MENUS.has(under))
}

/** Its props with nothing to ask; a tick only its tool can change says what it is, and takes no press. */
const propsOnPage = (n: Node, asked: boolean): Fields => {
  if (n.type === "pick") {
    return cellOf(n.props)
  }
  const fixed = n.type === "checkbox" && asked && n.id === undefined
  return { ...without(n.props, ASKS), ...(fixed && { disabled: true }) }
}

/** Elements side by side as a page has them: a live picture is said in its place only where it's all there is. */
const allOnPage = (all: readonly Node[], under: string, heard: Heard): readonly Node[] => {
  const shown = all.flatMap((n) => onPage(n, under, heard))
  const rest = shown.filter((n) => n.type !== "pagenote" || n.props.said !== ONLY_IN_APP.feed)
  return rest.length > 0 ? rest : shown
}

/** One element as a page has it, or none; `heard` are the actions the widget's own script listens for. */
const onPage = (n: Node, under: string, heard: Heard): readonly Node[] => {
  if (unseen(n)) {
    return []
  }
  const said = ONLY_IN_APP[n.type]
  if (said !== undefined && (n.type !== "feed" || n.props.tool !== undefined)) {
    return [standIn(n, said, allOnPage(n.children, "col", heard))]
  }
  const { events, asked, own } = doingOf(n, heard)
  if (asked && !own && onlyAsks(n, under)) {
    return []
  }
  const children = n.type === "pick" ? [] : allOnPage(n.children, n.type, heard)
  const emptied = n.children.length > 0 && children.length === 0
  if (emptied && n.type !== "pick" && !own) {
    return []
  }
  const opens = n.type === "link" && n.props.open !== undefined && !own
  const type = children.length > 0 ? "row" : "text"
  return [{ ...n, ...(opens && { type }), props: propsOnPage(n, asked), events, children }]
}

// ---- Paper

/** Parts that hide what's in them until pressed: on paper, a heading and what's in them. */
const FOLDED = new Set(["tab", "collapsible", "dialog", "drawer"])

const onPaper = (n: Node): Node => {
  const children = n.children.map(onPaper)
  const folded = FOLDED.has(n.type) || (n.type === "item" && children.length > 0)
  if (n.type === "tabs" || n.type === "accordion") {
    return { ...n, type: "col", id: undefined, children }
  }
  return folded
    ? {
        ...n,
        type: "col",
        id: undefined,
        text: undefined,
        props: shownWhen(n.props),
        children: [
          ...(n.text === undefined
            ? []
            : [
                {
                  ...nodeOf({ key: `${n.key}.head`, type: "heading" }),
                  line: n.line,
                  text: n.text,
                  traits: [],
                  style: { base: {}, states: {} },
                  parts: {},
                },
              ]),
          ...children,
        ],
      }
    : { ...n, children }
}

// ---- The data it reads

/** The names a widget reads: `through` ones only to reach what's in them, `whole` ones all of. */
interface Reads {
  readonly through: Set<string>
  readonly whole: Set<string>
}

const reach = (name: string, reads: Reads, whole: boolean) => {
  const parts = name.split(/[./]/u).filter((x) => x !== "")
  for (const [i, part] of parts.entries()) {
    ;(whole && i === parts.length - 1 ? reads.whole : reads.through).add(part)
  }
}

/** Every `^field`, `@name` and `#id` in a value, each read whole. */
const readsIn = (v: unknown, reads: Reads): void => {
  if (Array.isArray(v)) {
    for (const x of v) {
      readsIn(x, reads)
    }
    return
  }
  if (isFields(v)) {
    if (v.k === "field" || v.k === "state") {
      reach(wordOf(v.name) || wordOf(v.id), reads, true)
    }
    for (const x of Object.values(v)) {
      readsIn(x, reads)
    }
  }
}

/** Words that may name a field: a prop's own (`field:price`), and all a block says. */
const namesIn = (v: unknown, reads: Reads) => {
  for (const word of wordOf(v).match(/[\p{L}\p{N}_$-]+/gu) ?? []) {
    reads.whole.add(word)
  }
}

const readsOf = (nodes: readonly Node[]): Reads => {
  const reads: Reads = { through: new Set(), whole: new Set(["id"]) }
  for (const n of everyNode(nodes)) {
    readsIn([n.text, n.value, n.props, n.parts, n.style], reads)
    for (const said of [...Object.values(n.props), escapeOf(n).source]) {
      namesIn(said, reads)
    }
    // Rows its children draw are read by them, field by field; a part that draws its own reads all.
    reach(wordOf(n.bind), reads, n.children.length === 0)
  }
  return reads
}

const readFrom = (v: unknown, reads: Reads): unknown => {
  if (Array.isArray(v)) {
    return v.map((x) => readFrom(x, reads))
  }
  if (!isFields(v)) {
    return v
  }
  return Object.fromEntries(
    Object.entries(v).flatMap(([k, x]) => {
      if (reads.whole.has(k)) {
        return [[k, x]]
      }
      return reads.through.has(k) ? [[k, readFrom(x, reads)]] : []
    }),
  )
}

// ---- Pictures

const BLOB = /^(?<src>(?:\/blobs\/(?:sha256:)?|sha256:)[0-9a-f]{64})(?:\?\S*)?$/u

/** Every picture of the brain's, read where the page may read it. */
const pictured = (v: unknown, image: (src: string) => string | null): unknown => {
  if (typeof v === "string") {
    const src = BLOB.exec(v)?.groups?.src
    return src === undefined ? v : (image(src) ?? "")
  }
  if (Array.isArray(v)) {
    return v.map((x) => pictured(x, image))
  }
  return isFields(v)
    ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pictured(x, image)]))
    : v
}

// ---- The page's part

/** A widget's own script, run in the sandbox on the page. */
const SCRIPTS = new Set(["logic", "canvas"])
/** Jot's charts, each a Vega-Lite spec it writes, and a spec as it is. */
const CHARTS = new Set("chart bars lines area scatter donut histogram sparkline heatmap".split(" "))

export interface JotDrawn {
  readonly html: string
  /** Whether it has a script of its own, so its page needs the sandbox. */
  readonly scripted: boolean
  readonly charted: boolean
}

interface How {
  readonly image: (src: string) => string | null
  readonly paper: boolean
  /** All of it, controls that ask of Switch too: the agent's own look at what it wrote, never a page. */
  readonly whole?: boolean
}

/** An element as the agent looks at it: only what the app alone can show is said in its place. */
const looked = (n: Node): Node => {
  const said = ONLY_IN_APP[n.type]
  const children = n.children.map(looked)
  return said === undefined ? { ...n, children } : standIn(n, said, children)
}

/** What a page holds of a widget: its compiled elements and the data they read. */
export const jotForPage = (
  given: { readonly jot: string; readonly data?: Fields | undefined },
  how: How,
) => {
  const data = given.data ?? {}
  const { ir } = compileJot(given.jot, Object.keys(data))
  const nodes = listOf(ir.nodes).map(nodeOf)
  const scripts = everyNode(nodes).filter((n) => n.type === "logic")
  const heard = (action: string) => scripts.some((n) => escapeOf(n).source.includes(action))
  const model = {
    ...data,
    ...Object.fromEntries(Object.entries(record(ir.data)).filter(([, v]) => v !== null)),
  }
  if (how.whole === true) {
    const all = nodes.filter((n) => !unseen(n)).map(looked)
    return {
      version: 1,
      nodes: listOf(pictured(all, how.image)).map(nodeOf),
      state: ir.state,
      data: pictured(model, how.image),
    }
  }
  const drawn = allOnPage(nodes, "", heard)
  const shown = how.paper ? drawn.map(onPaper) : drawn
  return {
    version: 1,
    nodes: listOf(pictured(shown, how.image)).map(nodeOf),
    state: ir.state,
    data: pictured(readFrom(model, readsOf(shown)), how.image),
  }
}

export const jotHtml = (given: Parameters<typeof jotForPage>[0], how: How): JotDrawn => {
  const held = jotForPage(given, how)
  const types = everyNode(held.nodes).map((n) => n.type)
  // Nothing in it reads as markup, whatever its words are.
  const json = JSON.stringify(held).replaceAll("<", String.raw`\u003c`)
  return {
    html: `<div class="jot-host"><script type="application/json">${json}</script></div><noscript><p>This page draws with JavaScript.</p></noscript>`,
    scripted: types.some((t) => SCRIPTS.has(t)),
    charted: types.some((t) => CHARTS.has(t)),
  }
}

/** A built file's text, read once and only by a page that wants it. */
const lazily = (read: () => string) => {
  let had: string | undefined
  return () => (had ??= read())
}

const renderer = lazily(() => readFileSync(built, "utf-8"))
const chart = lazily(() => readFileSync(charts, "utf-8"))
const worker = lazily(() => readFileSync(sandbox, "utf-8"))

/** The page's sheet for a widget: Jot's own, in the page's colors. */
export const jotCss = lazily(() => `${readFileSync(styles, "utf-8")}${look}`)

/** What a page with a widget runs: its charts if it has any, the renderer, and its own scripts' sandbox. */
export const jotScripts = (drawn: JotDrawn) =>
  [
    drawn.scripted ? `<script type="text/plain" id="jot-sandbox">${worker()}</script>` : "",
    drawn.charted ? `<script>${chart()}</script>` : "",
    `<script>${renderer()}</script>`,
  ].join("")

const hashed = (script: string) =>
  `'sha256-${new Bun.CryptoHasher("sha256").update(script).digest("base64")}'`
const rendererHash = lazily(() => hashed(renderer()))
const chartHash = lazily(() => hashed(chart()))

/** The scripts its page's policy runs, by their hashes alone. */
export const jotHashes = (drawn: JotDrawn) =>
  drawn.charted ? `${chartHash()} ${rendererHash()}` : rendererHash()
