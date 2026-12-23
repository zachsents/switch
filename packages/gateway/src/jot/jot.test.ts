// A widget answers every client from its Jot, and what's done in it reaches the brain once: state,
// presses, asks, faults, charts.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  Blobs,
  Brain,
  defineRead,
  messagesConfig,
  spacesConfig,
  widgetsConfig,
} from "@switch/brain"
import { Models } from "@switch/models"
import { Effect, Layer, ManagedRuntime, Schema } from "effect"
import { defineApp, tool } from "switch-ext-kit"

import { Gateway, inProcess, widgetRoute } from "../gateway.ts"
import { keepView } from "../views.ts"
import { compileJot, jotMessages } from "./compile.ts"
import { mended } from "./fences.ts"
import { drawPlot } from "./plot-draw.ts"
import { asksIn, jotConfig, madeOf } from "./records.ts"
import { answerWidget, fixWidget, readWidget } from "./tools.ts"

const RIGHT = `meta title:"Jobs now" size:4x2 refresh:jobs.ran
  select #every "Refresh" 5m | 30m =30m
col
  slider #level 0..10 =3 "Level"
  list @jobs
    text "{^name}"
  button "Run" !run
`
const jobs = { surfaces: ["space"], tool: "jobs" } as const
/** What happens while the widget's tool runs. */
let meanwhile: (() => Promise<void>) | null = null
const app = defineApp({
  name: "shop",
  version: "1",
  events: [],
  tools: [
    tool(
      "jobs",
      {
        description: "Jobs",
        readOnly: true,
        input: Schema.Struct({ every: Schema.optionalKey(Schema.String) }),
      },
      () =>
        Effect.promise(async () => {
          await meanwhile?.()
          return { jobs: [{ name: "Nightly" }] }
        }),
    ),
  ],
  widgets: [
    { ...jobs, name: "jobs", title: "Jobs", resource: "ui://shop/jobs", jot: RIGHT },
    {
      ...jobs,
      name: "wrong",
      title: "Wrong",
      resource: "ui://shop/wrong",
      jot: 'col\n  zzgrommet foo:bar\n  text "Still here"\n',
    },
    {
      name: "only",
      surfaces: ["space"],
      tool: "jobs",
      resource: "ui://shop/only",
      jot: 'meta title:"Alone"\ntext "Hi"\n',
    },
  ],
})

const JOT_CATALOG = compileJot("").catalogId

const dir = mkdtempSync(path.join(tmpdir(), "jot-"))
const plugged = Layer.unwrap(Effect.map(inProcess(app), (plug) => Gateway.layer({ plugs: [plug] })))
const runtime = ManagedRuntime.make(
  plugged.pipe(
    Layer.provide(Layer.mock(Models, {})),
    Layer.provideMerge(
      Brain.layer({
        path: ":memory:",
        events: [
          ...spacesConfig.events,
          ...widgetsConfig.events,
          ...messagesConfig.events,
          ...jotConfig.events,
        ],
        projections: [
          ...spacesConfig.projections,
          ...widgetsConfig.projections,
          ...messagesConfig.projections,
          ...jotConfig.projections,
        ],
        commands: [
          ...spacesConfig.commands,
          ...widgetsConfig.commands,
          ...messagesConfig.commands,
          ...jotConfig.commands,
        ],
      }),
    ),
    Layer.provideMerge(Blobs.layer({ dir })),
  ),
)
afterAll(async () => {
  await runtime.dispose()
  rmSync(dir, { recursive: true, force: true })
})

let route: (request: Request) => Promise<Response>
beforeAll(async () => {
  route = await runtime.runPromise(widgetRoute(drawPlot))
  await runtime.runPromise(
    Effect.gen(function* up() {
      const gateway = yield* Gateway
      yield* Effect.promise(async () => {
        await gateway.reach("shop")
      })
    }),
  )
})

const Surface = Schema.Struct({
  createSurface: Schema.Struct({
    catalogId: Schema.String,
    dataModel: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    asks: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  }),
})
const get = async (at: string) => {
  const res = await route(new Request(`http://core/widgets/${at}`))
  const messages: unknown = await res.json()
  return {
    messages,
    first: Schema.decodeUnknownSync(Schema.NonEmptyArray(Schema.Unknown))(messages)[0],
  }
}
/** What it answers, as text. */
const wordsOf = async (at: string) => {
  const { messages } = await get(at)
  return JSON.stringify(messages)
}
const drawn = async (at: string) => {
  const { first } = await get(at)
  return Schema.decodeUnknownSync(Surface)(first).createSurface
}
const post = async (name: string, call: string, body: unknown) => {
  const res = await route(
    new Request(`http://core/widgets/brain/${name}?id=${call}`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  )
  const said: unknown = await res.json()
  return { status: res.status, said }
}

const Logged = Schema.Array(Schema.Struct({ type: Schema.String, payload: Schema.String }))
const logRead = defineRead("test/jot/log", (db, type: string) =>
  db.query("SELECT type, payload FROM events WHERE type = ?").all(type),
)
const logged = async (type: string) =>
  await runtime.runPromise(
    Effect.gen(function* reading() {
      const brain = yield* Brain
      const rows = Schema.decodeUnknownSync(Logged)(yield* brain.read(logRead, type))
      return rows.map((r) => {
        const payload: unknown = JSON.parse(r.payload)
        return payload
      })
    }),
  )
const waitingRead = defineRead("test/jot/asks", (db, key: string) =>
  asksIn(db, key, Date.now()).map((a) => a.call),
)
const madeRead = defineRead("test/jot/made", (db, name: string) => madeOf(db, name))

test("a widget is its Jot over its tool's data, whatever its address says of jot", async () => {
  const asked = await drawn("shop/jobs")
  expect(asked.catalogId).toBe(JOT_CATALOG)
  expect(asked.dataModel).toMatchObject({ jobs: [{ name: "Nightly" }], level: 3, every: "30m" })
  const [plain, one, none] = await Promise.all(
    ["shop/jobs", "shop/jobs?jot=1", "shop/jobs?jot=0"].map(async (at) => await get(at)),
  )
  expect(one).toEqual(plain)
  expect(none).toEqual(plain)
})

test("a setting is what its placement's input says", async () => {
  const at = `shop/jobs?input=${encodeURIComponent('{"every":"5m"}')}`
  const { dataModel } = await drawn(at)
  expect(dataModel?.every).toBe("5m")
})

test("Jot that isn't right is drawn as far as it goes, and the log says what's wrong", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {
    /* read below */
  })
  const { catalogId } = await drawn("shop/wrong")
  await drawn("shop/wrong")
  const said = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("shop/wrong"))
  warn.mockRestore()
  expect(catalogId).toBe(JOT_CATALOG)
  expect(await wordsOf("shop/wrong")).toContain("Still here")
  expect(said).toHaveLength(1)
  expect(said[0]).toContain("unknown component")
})

test("the list says what a widget's meta says, before its descriptor", async () => {
  const res = await route(new Request("http://core/widgets"))
  const list: unknown = await res.json()
  expect(list).toContainEqual({
    app: "shop",
    name: "jobs",
    title: "Jobs now",
    refresh: ["jobs.ran"],
    size: { aspect: "auto", preferred: { cols: 4, rows: 2 } },
    settings: [
      {
        key: "every",
        label: "Refresh",
        initial: "30m",
        options: [
          { value: "5m", label: "5m" },
          { value: "30m", label: "30m" },
        ],
      },
    ],
  })
  expect(list).toContainEqual({ app: "shop", name: "only", title: "Alone", refresh: [] })
})

const shop = { app: "shop", name: "jobs" }

test("a dragged slider is one write, seen by the next client", async () => {
  await Promise.all(
    [4, 5, 6, 7].map(
      async (level, i) =>
        await post("widget_state", `s${String(i)}`, { widget: shop, values: { level }, by: "mac" }),
    ),
  )
  expect(await logged("widget.state")).toEqual([
    { widget: shop, key: "shop/jobs", values: { level: 7 }, by: "mac" },
  ])
  expect(await drawn("shop/jobs")).toMatchObject({ dataModel: { level: 7 } })
  // The same again writes nothing; another input is another widget.
  await post("widget_state", "s9", { widget: shop, values: { level: 7 }, by: "phone" })
  expect(await logged("widget.state")).toHaveLength(1)
  const other = `shop/jobs?input=${encodeURIComponent('{"every":"5m"}')}`
  expect(await drawn(other)).toMatchObject({ dataModel: { level: 3 } })
})

test("what's set while its tool runs is in the answer", async () => {
  meanwhile = async () => {
    await post("widget_state", "s10", { widget: shop, values: { level: 9 }, by: "mac" })
  }
  expect(await drawn("shop/jobs")).toMatchObject({ dataModel: { level: 9 } })
  meanwhile = null
})

test("an ask waits on the widget until the agent answers it, once", async () => {
  const body = { widget: shop, call: "ask-1", view: "n6", action: "run", args: {}, state: {} }
  expect(await post("widget_ask", "ask-1", body)).toMatchObject({ status: 200, said: {} })
  await post("widget_ask", "ask-1", body)
  expect(await logged("jot.asked")).toHaveLength(1)
  expect(await drawn("shop/jobs")).toMatchObject({ asks: [{ call: "ask-1", view: "n6" }] })
  const answered = await runtime.runPromise(
    answerWidget.run({ call: "ask-1", yes: false, why: "It ran already" }),
  )
  expect(answered).toEqual({ answered: false })
  expect(await logged("widget.answered")).toEqual([
    { call: "ask-1", yes: false, why: "It ran already" },
  ])
  const again = await runtime.runPromise(
    Effect.exit(answerWidget.run({ call: "ask-1", yes: true })),
  )
  expect(again._tag).toBe("Failure")
  const waiting = await runtime.runPromise(
    Effect.gen(function* reading() {
      const brain = yield* Brain
      return yield* brain.read(waitingRead, "shop/jobs")
    }),
  )
  expect(waiting).toEqual([])
})

const VIEW = `card title:"Orbit"
  canvas h:80
    \`\`\`js
    ctx.fillRec(0, 0, 1, 1)
    \`\`\`
  button "Again" !again
`
const kept = async (jot: string) => await runtime.runPromise(keepView({ title: "Orbit", jot }))

test("an action in a view the agent made is told to its space, with its line and state", async () => {
  const name = await kept(VIEW)
  const widget = { app: "brain", name }
  const line = VIEW.split("\n").findIndex((l) => l.includes("Again")) + 1
  const press = { widget, call: "a1", view: "n6@0", action: "again", args: {}, state: { n: 2 } }
  expect(await post("widget_act", "a1", press)).toMatchObject({ status: 200 })
  await post("widget_act", "a1", press)
  const acted = await logged("jot.acted")
  expect(acted).toHaveLength(1)
  const text = JSON.stringify(acted[0])
  expect(text).toContain(`Line ${String(line)} of it`)
  expect(text).toContain("!again")
  expect(text).toContain(String.raw`{\"n\":2}`)
  expect(acted[0]).toMatchObject({ space: "home" })
})

test("a failed block goes to its agent once, at most three times, and its fix keeps the name", async () => {
  const name = await kept(VIEW)
  const widget = { app: "brain", name }
  const fault = { widget, block: "canvas", node: "n2", line: 1, nodeLine: 2, message: "no fillRec" }
  const fixing = async (n: number) => {
    const { said } = await post("widget_fault", `f${String(n)}`, fault)
    return Schema.decodeUnknownSync(Schema.Struct({ fixing: Schema.Boolean }))(said).fixing
  }
  expect(await fixing(1)).toBe(true)
  expect(await fixing(2)).toBe(true)
  expect(await logged("jot.faulted")).toHaveLength(1)
  const mend = async (code: string, n: number) => {
    await runtime.runPromise(fixWidget.run({ name, fixes: [{ line: 2, code }] }))
    return await fixing(n)
  }
  expect(await mend("ctx.one()", 3)).toBe(true)
  expect(await mend("ctx.two()", 4)).toBe(true)
  expect(await mend("ctx.three()", 5)).toBe(false)
  expect(await logged("jot.faulted")).toHaveLength(3)
  expect(await logged("widget.changed")).toHaveLength(3)
  expect(await wordsOf(`brain/${name}`)).toContain("ctx.three()")
  const seen = await runtime.runPromise(readWidget.run({ app: "brain", name }))
  expect(seen).toMatchObject({ jot: mended(VIEW, 0, "ctx.three()"), asks: [] })
  const { version } = await runtime.runPromise(
    Effect.gen(function* reading() {
      const brain = yield* Brain
      return yield* brain.read(madeRead, name)
    }),
  )
  expect(version).not.toBe(name)
})

const milk = (done: boolean) => [{ id: "a", name: "Milk", done }]
const checklist = (title: string) =>
  `title "${title}"\nslider #n 0..9 =1 "N"\ncol @todo\n  checkbox ^done "{^name}"\n`

test("a view changed whole keeps its name and what the user set, but for data given anew", async () => {
  const name = await runtime.runPromise(keepView({ title: "Shopping", jot: 'text "Hi"\n' }))
  const change = async (given: Record<string, unknown>) =>
    await runtime.runPromise(fixWidget.run({ name, ...given }))
  expect(await change({ jot: checklist("One"), data: { todo: milk(false) } })).toEqual({
    changed: name,
  })
  const values = { n: 4, todo: milk(true) }
  await post("widget_state", "v1", { widget: { app: "brain", name }, values, by: "phone" })
  await change({ jot: checklist("Two") })
  const now = async () => await drawn(`brain/${name}`)
  expect(await now()).toMatchObject({ dataModel: { n: 4, todo: milk(true) } })
  expect(await wordsOf(`brain/${name}`)).toContain("Two")
  await change({ jot: checklist("Three"), data: { todo: [] } })
  expect(await now()).toMatchObject({ dataModel: { n: 4, todo: [] } })
  const why = async (given: Record<string, unknown>) =>
    await runtime.runPromise(Effect.flip(fixWidget.run({ name, ...given })))
  expect(JSON.stringify(await why({ jot: "zzgrommet\n" }))).toContain("zzgrommet")
  expect(JSON.stringify(await why({}))).toContain("Give one")
})

test("a view from before views were Jot isn't there, anywhere, and takes nothing down", async () => {
  const old = [
    { title: "Old", surface: [{ version: "1.0", createSurface: { surfaceId: "view" } }] },
    { title: "Old", page: "<!doctype html><p>Hi</p>" },
  ]
  const names = await runtime.runPromise(
    Effect.gen(function* keeping() {
      const blobs = yield* Blobs
      const stored = yield* Effect.all(
        old.map((view) => blobs.put(Response.json(view).body ?? new ReadableStream())),
      )
      return stored.map((x) => x.hash)
    }),
  )
  const placed = await kept('text "Hi"\n')
  await runtime.runPromise(
    Effect.gen(function* placing() {
      const brain = yield* Brain
      yield* brain.dispatch({
        id: "old-space",
        type: "space.create",
        source: "user",
        payload: { id: "old", name: "Old", parent: null },
      })
      for (const name of [...names, placed]) {
        yield* brain.dispatch({
          id: `old-${name}`,
          type: "widget.place",
          source: "user",
          payload: { app: "brain", name, space: "old" },
        })
      }
    }),
  )
  const absent = async (name: string) => {
    const { status } = await route(new Request(`http://core/widgets/brain/${name}?jot=1`))
    expect(status).toBe(404)
    const why = await runtime.runPromise(Effect.flip(readWidget.run({ app: "brain", name })))
    expect(JSON.stringify(why)).toContain("No widget")
    const press = { widget: { app: "brain", name }, call: `o${name}`, view: "n1", action: "go" }
    expect(await post("widget_act", `o${name}`, { ...press, args: {}, state: {} })).toMatchObject({
      status: 404,
    })
  }
  await Promise.all(names.map(absent))
  const res = await route(new Request("http://core/widgets"))
  const list = Schema.decodeUnknownSync(
    Schema.Array(Schema.Struct({ app: Schema.String, name: Schema.String })),
  )(await res.json())
  const mine = list.flatMap((w) => (w.app === "brain" ? [w.name] : []))
  expect(mine).toEqual([placed])
})

test("a chart comes back drawn in its room, or says why not", async () => {
  const spec = {
    mark: "bar",
    data: { values: [{ a: "A", b: 2 }] },
    encoding: { x: { field: "a", type: "nominal" }, y: { field: "b", type: "quantitative" } },
  }
  const { said } = await post("widget_plot", "p1", { spec, dark: true, w: 300, h: 160 })
  expect(said).toMatchObject({ w: 300, h: 160 })
  expect(JSON.stringify(said)).toContain("<svg")
  const far = { ...spec, data: { url: "file:///etc/hosts" } }
  const refused = await post("widget_plot", "p2", { spec: far, dark: true, w: 300, h: 160 })
  expect(refused).toMatchObject({ status: 400, said: { isError: true } })
})

test("what a script made is as it was left, and what the tool answers is the tool's", () => {
  const values = { level: 5, count: 3, jobs: [] }
  const data = { jobs: [{ name: "Nightly" }] }
  const [shown] = jotMessages("both", RIGHT, data, { values })
  expect(shown).toMatchObject({
    createSurface: { dataModel: { level: 5, count: 3, ...data }, kept: ["count"] },
  })
  // In a view the agent made nothing else keeps its rows.
  const todo = [{ id: "a", name: "Milk", done: true }]
  const view = `col @todo\n  checkbox ^done "{^name}"\ndata @todo\n  \`\`\`json\n  [{"id": "a", "name": "Milk", "done": false}]\n  \`\`\`\n`
  const [made] = jotMessages("view", view, {}, { values: { todo } })
  expect(made).toMatchObject({ createSurface: { dataModel: { todo }, kept: ["todo"] } })
  const given = { todo: [{ id: "a", name: "Milk", done: false }] }
  const list = `col @todo\n  checkbox ^done "{^name}"\n`
  const [ticked] = jotMessages("view", list, given, { values: { todo }, made: true })
  expect(ticked).toMatchObject({ createSurface: { dataModel: { todo }, kept: ["todo"] } })
  expect(JSON.stringify(jotMessages("both", RIGHT, data))).not.toContain("kept")
})

test("what isn't a widget's post is refused", async () => {
  expect(await post("widget_act", "x1", { call: "x1" })).toMatchObject({ status: 400 })
  const act = { widget: shop, call: "x2", view: "n1", action: "run" }
  expect(await post("widget_act", "x2", act)).toMatchObject({ status: 400 })
})

test("a tab keeps its badge, its condition and its style on the wire", () => {
  const { components, wrong } = compileJot(
    'tabs #at\n  tab "One" badge:3 when:@on tone:accent\n    text "a"\n  tab "Two"\n    text "b"\n',
    ["on"],
  )
  expect(wrong).toEqual([])
  const said = JSON.stringify(components)
  expect(said).toContain('"badge":3')
  expect(said).toContain('"when"')
  expect(said).toContain('"tone":"accent"')
})
