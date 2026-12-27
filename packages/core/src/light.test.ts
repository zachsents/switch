// What the phone is sent (light.ts), over a real socket: on one bar of LTE (some 50 KB a second) a
// whole snapshot was 53 s and ten minutes of the log 60 (Dec 26), so what it weighs is a promise here.
import { Database } from "bun:sqlite"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { BunHttpServer } from "@effect/platform-bun"
import { Brain, decodeSyncMessage, EventId, syncLayer } from "@switch/brain"
import type { SyncMessage } from "@switch/brain"
import { Effect, Layer, ManagedRuntime, Schema } from "effect"
import { HttpRouter } from "effect/http"

import { FOLDED, syncView } from "./light.ts"
import { brainParts } from "./server.ts"
import { live } from "./view.ts"

const dir = mkdtempSync(path.join(tmpdir(), "light-"))
const file = path.join(dir, "brain.db")

const freePort = async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
  const { port } = server
  await server.stop(true)
  return port ?? 0
}

/** A brain behind the sync socket on a port of its own, as the core serves it. */
const start = async () => {
  const port = await freePort()
  const runtime = ManagedRuntime.make(
    HttpRouter.serve(syncLayer(syncView), { disableLogger: true }).pipe(
      Layer.provide(
        BunHttpServer.layer({ hostname: "127.0.0.1", port, gracefulShutdownTimeout: 0 }),
      ),
      Layer.provideMerge(
        Brain.layer({
          path: file,
          events: brainParts.flatMap((p) => p.events),
          projections: brainParts.flatMap((p) => p.projections),
          commands: brainParts.flatMap((p) => p.commands),
          upcasts: brainParts.flatMap((p) => p.upcasts ?? []),
        }),
      ),
    ),
  )
  await runtime.runPromise(Effect.void)
  return { port, runtime }
}

let core: Awaited<ReturnType<typeof start>>
beforeAll(async () => {
  core = await start()
})
afterAll(async () => {
  await core.runtime.dispose()
  rmSync(dir, { recursive: true, force: true })
})

type Logged = readonly [type: string, payload: unknown]

let made = 0
/** Events into the log, in order. */
const log = async (...events: readonly Logged[]) => {
  await core.runtime.runPromise(
    Effect.gen(function* logging() {
      const brain = yield* Brain
      yield* brain.ingest(
        events.map(([type, payload]) => {
          made += 1
          return { id: EventId.make(`light-${made}`), type, source: "agent", payload }
        }),
      )
    }),
  )
}

const opened = (thread: string, parent: string | null): Logged => [
  "thread.opened",
  {
    thread,
    parent,
    title: `The work of ${thread}`,
    cwd: "/",
    model: "",
    permissions: { tools: [], mode: "plan", delegate: false },
  },
]
const began = (thread: string, turn: string): Logged => [
  "turn.started",
  {
    thread,
    turn,
    host: "h",
    session: "s",
    text: "Do it",
    delta: "News from elsewhere. ".repeat(400),
  },
]
const used = (thread: string, turn: string, id: string): Logged => [
  "turn.tool",
  { thread, turn, id, name: "Bash", input: { command: "x".repeat(4000), description: "Look" } },
]
const gave = (thread: string, turn: string, id: string): Logged => [
  "turn.result",
  { thread, turn, id, output: "y".repeat(20_000), error: false },
]
const ended = (thread: string, turn: string): Logged => [
  "turn.ended",
  {
    thread,
    turn,
    status: "done",
    result: "It's done. ".repeat(300),
    resetAt: null,
    costUsd: 0,
    context: 0,
    ms: 1,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  },
]
const said = (text: string): Logged => ["message.posted", { space: "home", text }]

const step = Schema.Struct({
  seq: Schema.Number,
  kind: Schema.String,
  id: Schema.optionalKey(Schema.String),
  output: Schema.optionalKey(Schema.String),
  cut: Schema.optionalKey(Schema.Boolean),
})
const row = Schema.Struct({
  id: Schema.String,
  home: Schema.NullOr(Schema.String),
  status: Schema.String,
  items: Schema.Array(step),
})
const rowsOf = Schema.decodeUnknownSync(Schema.Array(row))
const transcriptOf = Schema.decodeUnknownSync(Schema.Struct({ row, items: Schema.Array(step) }))
const entriesOf = Schema.decodeUnknownSync(Schema.Struct({ items: Schema.Array(step) }))
const hasText = Schema.Struct({ text: Schema.optionalKey(Schema.String) })

/** The socket as a client opens it, and what came. */
const dial = (query: string) => {
  const got: SyncMessage[] = []
  let bytes = 0
  let longest = 0
  let pieces = ""
  const socket = new WebSocket(`ws://127.0.0.1:${core.port}/?source=iphone${query}`)
  const waiting = new Set<() => void>()
  socket.addEventListener("message", ({ data }: MessageEvent<string>) => {
    bytes += data.length
    longest = Math.max(longest, data.length)
    if (data.startsWith("+")) {
      pieces += data.slice(1)
      return
    }
    got.push(decodeSyncMessage(data.startsWith("=") ? pieces + data.slice(1) : data))
    pieces = ""
    for (const look of waiting) {
      look()
    }
  })
  /** The first that `is`, once it's here. */
  const until = async <M extends SyncMessage>(is: (m: SyncMessage) => m is M) => {
    const found = Promise.withResolvers<M>()
    const look = () => {
      const m = got.find(is)
      if (m !== undefined) {
        found.resolve(m)
      }
    }
    waiting.add(look)
    look()
    return await found.promise
  }
  const events = () =>
    got.flatMap((m) => (m.type === "events" || m.type === "current" ? m.events : []))
  return {
    got,
    kinds: () => got.map((m) => m.type),
    bytes: () => bytes,
    /** The longest frame's length. */
    longest: () => longest,
    until,
    events,
    /** What came of `type`, once one has. */
    of: async (type: string) => {
      await until(
        (m): m is SyncMessage =>
          (m.type === "events" || m.type === "current") && m.events.some((e) => e.type === type),
      )
      return events().find((e) => e.type === type)?.payload
    },
    /** The snapshot, once it's here. */
    whole: async () => {
      const { seq, state } = await until(
        (m): m is Extract<SyncMessage, { type: "snapshot" }> => m.type === "snapshot",
      )
      return { seq, threads: rowsOf(state.threads), chats: state.chats }
    },
    ask: (message: unknown) => {
      socket.send(JSON.stringify(message))
    },
    page: async (name: string, args: unknown) => {
      const id = crypto.randomUUID()
      socket.send(JSON.stringify({ type: "page", id, name, args }))
      const page = await until(
        (m): m is Extract<SyncMessage, { type: "page" }> => m.type === "page" && m.id === id,
      )
      return page.value
    },
    [Symbol.dispose]: () => {
      socket.close()
    },
  }
}

/** Where a phone that has it all stands. */
const cursor = async () => {
  using phone = dial("&view=light")
  const { seq } = await phone.whole()
  return seq
}

test("the phone is sent every event it folds that a whole client is", async () => {
  const app = path.join(import.meta.dir, "../../../apps/iphone/Switchboard")
  const named = ["Core/Brain.swift", "Widgets/WidgetHost.swift", "Core/LiveActivities.swift"]
    .flatMap((f) => [
      ...readFileSync(path.join(app, f), "utf-8").matchAll(/"(?<type>[a-z]+\.[a-z_]+)"/gu),
    ])
    .flatMap((m) => m.groups?.type ?? [])
  const types = await core.runtime.runPromise(
    Effect.gen(function* asking() {
      const brain = yield* Brain
      return new Set([...(yield* brain.types), "background.changed"])
    }),
  )
  const db = new Database(file, { readonly: true })
  const sent = [...new Set(named)].filter(
    (type) =>
      types.has(type) &&
      live(db, {
        seq: 0,
        id: EventId.make("x"),
        time: 0,
        type,
        v: 1,
        source: "agent",
        payload: {},
      }),
  )
  db.close()
  expect(sent.length).toBeGreaterThan(40)
  expect(sent.filter((t) => !FOLDED.has(t) && !t.startsWith("widget."))).toEqual([])
})

test("a snapshot is what's at work and the newest of each chat; the rest is on its pages", async () => {
  await log(
    opened("space:home", null),
    opened("task-old", "space:home"),
    opened("task-now", "task-old"),
    began("task-old", "t1"),
    used("task-old", "t1", "a"),
    gave("task-old", "t1", "a"),
    ended("task-old", "t1"),
    began("task-now", "t2"),
    used("task-now", "t2", "b"),
    gave("task-now", "t2", "b"),
    used("task-now", "t2", "c"),
  )
  using phone = dial("&view=light")
  const { threads, chats } = await phone.whole()
  expect(threads.map((t) => t.id)).toEqual(["space:home", "task-now"])
  // Its space, though the parent it has it from isn't sent; and what its page opens on.
  expect(threads[1]).toMatchObject({ home: "home" })
  expect(threads[1]?.items.map((i) => [i.kind, i.id, i.cut])).toEqual([
    ["user", undefined, undefined],
    ["tool", "b", true],
    ["result", "b", true],
    ["tool", "c", true],
  ])
  expect(chats).toMatchObject([{ space: "home" }])

  const page = transcriptOf(await phone.page("transcript", { thread: "task-old" }))
  expect(page.row).toMatchObject({ id: "task-old", status: "done" })
  expect(page.items.map((i) => [i.kind, i.cut])).toEqual([
    ["user", undefined],
    ["tool", true],
    ["result", true],
  ])
  expect(JSON.stringify(page).length).toBeLessThan(2500)
  const seqs = page.items.slice(2).map((i) => i.seq)
  const entries = entriesOf(await phone.page("entries", { thread: "task-old", seqs }))
  expect(entries.items.map((i) => i.output?.length)).toEqual([20_000])
})

test("a step is cut as it happens; a client that doesn't ask has it all, as ever", async () => {
  using phone = dial("&view=light")
  using mac = dial("")
  const [, whole] = await Promise.all([phone.whole(), mac.whole()])
  expect(mac.kinds()).toEqual(["snapshot"])
  expect(whole.threads).toHaveLength(3)

  await log(gave("task-now", "t2", "c"), began("task-old", "t3"), ended("task-old", "t3"))
  const y = "y".repeat(200)
  expect(await phone.of("turn.result")).toMatchObject({ id: "c", output: y, cut: true })
  expect(await mac.of("turn.result")).toMatchObject({ id: "c", output: "y".repeat(20_000) })
  // One that had ended isn't held, so its row comes with its turn.
  const turn = await phone.of("turn.started")
  expect(turn).toMatchObject({ text: "Do it", row: { id: "task-old", home: "home" } })
  expect(turn).not.toHaveProperty("delta")
})

test("after a gap it has what changed, and how each thread stands in place of its steps", async () => {
  const seq = await cursor()
  // An hour's worth of steps: 8 MB.
  await log(
    ...Array.from({ length: 400 }, (_, i) => [
      used("task-now", "t2", `step-${i}`),
      gave("task-now", "t2", `step-${i}`),
    ]).flat(),
  )
  await log(said("Here it is"), used("task-now", "t2", "last"))

  using phone = dial(`&view=light&since=${seq}`)
  const current = await phone.until(
    (m): m is Extract<SyncMessage, { type: "current" }> => m.type === "current",
  )
  // Whole or not at all: a link that drops part way leaves nothing that says it's caught up.
  expect(phone.kinds()).toEqual(["current"])
  expect(current).not.toHaveProperty("stale")
  expect(current.events.map((e) => e.type)).toEqual(["message.posted"])
  const [now, ...others] = rowsOf(current.state.threads)
  expect(others).toEqual([])
  expect(now).toMatchObject({ id: "task-now", status: "running" })
  expect(now?.items.slice(-3).map((i) => i.id)).toEqual(["step-399", "step-399", "last"])
  expect(current.types).toEqual(["message.posted", "turn.result", "turn.tool"])
  expect(phone.bytes()).toBeLessThan(8000)

  // Not asking for less, a client has it all.
  using mac = dial(`&since=${seq}`)
  await mac.of("message.posted")
  expect(mac.bytes()).toBeGreaterThan(8_000_000)
})

test("a running thread comes with its end, and any call out before that", async () => {
  await log(
    ...[1, 2, 3, 4].map((n): Logged => [
      "turn.text",
      { thread: "task-now", turn: "t2", text: `${n} `.repeat(1500) },
    ]),
  )
  using phone = dial("&view=light")
  const { threads } = await phone.whole()
  const { items } = threads.find((t) => t.id === "task-now") ?? { items: [] }
  expect(items.map((i) => i.id ?? i.kind)).toEqual(["last", "text", "text"])
  await log(gave("task-now", "t2", "last"))
})

test("a cursor from a core before this one is brought up to date, its cache replaced when it asks", async () => {
  const seq = await cursor()
  await log(said("While it was swapped"))
  await core.runtime.dispose()
  core = await start()
  using phone = dial(`&view=light&since=${seq}`)
  await phone.of("message.posted")
  // The page on screen, asked for first, is answered first.
  phone.ask({ type: "page", id: "on-screen", name: "transcript", args: { thread: "task-now" } })
  phone.ask({ type: "refresh", front: "home" })
  const { chats } = await phone.whole()
  expect(phone.kinds()).toEqual(["current", "page", "snapshot"])
  expect(phone.got[0]).toMatchObject({ stale: true })
  expect(JSON.stringify(chats)).toContain("While it was swapped")
})

test("an ask open again comes as a snapshot has it, with the user's edits of its drafts", async () => {
  const ask = {
    id: "ask",
    space: "home",
    title: "Send it",
    body: "",
    decision: "d",
    drafts: [{ name: "text", label: "Text", text: "See you at 5." }],
  }
  const edits = { text: "See you at 6." }
  using phone = dial("&view=light")
  await phone.whole()
  await log(
    ["item.opened", ask],
    ["item.edited", { id: "ask", drafts: edits }],
    ["item.closed", { id: "ask", status: "dismissed" }],
    ["item.reopened", ask],
  )
  const open = await phone.of("item.reopened")
  expect(open).toMatchObject({ edits })
  expect(open).toHaveProperty("seq")
})

test("a long message comes in pieces, so a slow link never looks like a dead one", async () => {
  using phone = dial("&view=light")
  using mac = dial("")
  await Promise.all([phone.whole(), mac.whole()])
  // One of these would have a face cut in two.
  const faces = "🙂".repeat(20_000)
  await log(said(faces), said(`x${faces}`), ["space.archived", { id: "none" }])
  await Promise.all([phone.of("space.archived"), mac.of("space.archived")])
  const texts = phone.events().map((e) => Schema.decodeUnknownSync(hasText)(e.payload).text)
  expect(texts).toEqual([faces, `x${faces}`, undefined])
  expect(phone.longest()).toBeLessThanOrEqual(16 * 1024 + 1)
  expect(mac.longest()).toBeGreaterThan(faces.length)
})

test("thousands of threads that ended weigh nothing", async () => {
  using before = dial("&view=light")
  await before.whole()
  const threads = Array.from({ length: 2000 }, (_, i) => `task-${i}`)
  await log(
    ...threads.flatMap((t) => [opened(t, "space:home"), began(t, `t-${t}`), ended(t, `t-${t}`)]),
  )
  using phone = dial("&view=light")
  await phone.whole()
  expect(phone.bytes()).toBeLessThan(before.bytes() + 100)
}, 30_000)
