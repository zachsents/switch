// Dec 26: 128 of a day's 1,362 calls of autonomy_expect failed. Their shapes, sent to the tool: 74
// were drops, refused for want of a `what`, or for the id given in `drop`; 35 were mostly watches on
// the end of the work's own jobs, sent back as waiting on the user; 3 hung on an open item and were
// told to settle it now.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import { expectTool, getExpectation } from "@switch/autonomy"
import { Brain, defineRead, EventId } from "@switch/brain"
import { fails } from "@switch/gateway"
import { ModelError, Models } from "@switch/models"
import type { Input, Question } from "@switch/models"
import { AppEvents, CALLER, defineApp, serve } from "switch-ext-kit"
import { Effect, Layer, ManagedRuntime } from "effect"

import { brainParts } from "./server.ts"

const app = defineApp<Brain | Models>({ name: "autonomy", version: "1", tools: [expectTool] })
const statusRead = defineRead(
  "test/expect-calls/status",
  (db, id: string) => getExpectation(db, id)?.status ?? null,
)
const none = () => Effect.fail(new ModelError({ reason: "not asked here" }))

/** What the check's model was asked about each call; it objects to whatever it's asked. */
const model: { asked: string[]; objects: boolean } = { asked: [], objects: false }
const models = Layer.succeed(Models, {
  routed: () => Effect.die("not asked here"),
  keyed: Effect.succeed(false),
  complete: none,
  completeOn: none,
  image: none,
  embed: none,
  decide: (_input: Input, questions: Readonly<Record<string, Question>>) => {
    model.asked = Object.keys(questions)
    const yes = model.objects ? 0.99 : 0
    return Effect.succeed({
      answers: Object.fromEntries(
        model.asked.map((n) => [
          n,
          { choice: model.objects ? "yes" : "no", probabilities: { yes, no: 1 - yes } },
        ]),
      ),
      ms: 0,
      cost: 0,
    })
  },
})

const dir = mkdtempSync(path.join(tmpdir(), "expect-calls-"))
const runtime = ManagedRuntime.make(
  Layer.mergeAll(
    AppEvents.layer(app),
    Brain.layer({
      path: path.join(dir, "brain.db"),
      events: brainParts.flatMap((p) => p.events),
      projections: brainParts.flatMap((p) => p.projections),
      commands: brainParts.flatMap((p) => p.commands),
      upcasts: brainParts.flatMap((p) => p.upcasts ?? []),
    }),
    models,
  ),
)

const call = async (args: Record<string, unknown>) =>
  await runtime.runPromise(
    Effect.scoped(
      Effect.gen(function* calling() {
        const [near, far] = InMemoryTransport.createLinkedPair()
        yield* serve(app, far)
        const client = new Client({ name: "switch", version: "1" })
        return yield* Effect.promise(async () => {
          await client.connect(near)
          const result = await client.callTool({
            name: "expect",
            arguments: args,
            _meta: { [CALLER]: { thread: "task-1", space: "home" } },
          })
          await client.close()
          const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("")
          return { refused: result.isError === true, text, fails: fails(result) }
        })
      }),
    ),
  )

const status = async (id: string) =>
  await runtime.runPromise(
    Effect.gen(function* reading() {
      const brain = yield* Brain
      return yield* brain.read(statusRead, id)
    }),
  )

const ends = (...names: string[]) => ({
  from: "events",
  where: [
    { field: "type", op: "==", value: "script.ended" },
    names.length === 1
      ? { field: "payload.script", op: "==", value: names[0] }
      : { field: "payload.script", op: "in", value: names },
  ],
})

const set = async (id: string, more: Record<string, unknown> = {}) =>
  await call({ space: "home", id, what: `Read ${id}.log`, when: ends("tests"), ...more })

const script = (name: string, purpose: string) => ({
  id: EventId.make(`script:${name}`),
  type: "script.set",
  source: "script",
  payload: { id: `s-${name}`, name, space: "home", purpose, machine: "box", run: "true" },
})

beforeAll(async () => {
  await runtime.runPromise(
    Effect.gen(function* recording() {
      const brain = yield* Brain
      yield* brain.ingest([
        script("tests", "job"),
        script("types", "job"),
        script("signed-in", "watch"),
        {
          id: EventId.make("item"),
          type: "item.opened",
          source: "autonomy",
          payload: { id: "i-1", space: "home", decision: "", title: "Call them", body: "" },
        },
      ])
    }),
  )
})

afterAll(async () => {
  await runtime.dispose()
  rmSync(dir, { recursive: true, force: true })
})

const DROPS: readonly ((id: string) => Record<string, unknown>)[] = [
  (id) => ({ id, drop: true }),
  (id) => ({ space: "home", id, drop: true }),
  (id) => ({ drop: id }),
  (id) => ({ space: "home", drop: id }),
  (id) => ({ space: "home", drop: id, what: "" }),
  (id) => ({ space: "home", drop: id, what: "dropped: the trace ran" }),
  (id) => ({ space: "home", drop: id, id, what: "The copy is up" }),
  (id) => ({ space: "home", id, drop: "true" }),
]

for (const [n, shape] of DROPS.entries()) {
  test(`a drop as ${JSON.stringify(shape("one"))} drops it`, async () => {
    const id = `one-${n}`
    expect(await set(id)).toMatchObject({ refused: false })
    expect(await status(id)).toBe("open")
    expect(await call(shape(id))).toMatchObject({ refused: false })
    expect(await status(id)).toBe("dropped")
  })
}

test("one set without an id drops by its what", async () => {
  const what = "Read the log. "
  const { text } = await call({ space: "home", what, when: ends("tests") })
  const id = /x-\w+/u.exec(text)?.[0] ?? ""
  expect(await status(id)).toBe("open")
  expect(await call({ space: "home", what, drop: true })).toMatchObject({ refused: false })
  expect(await status(id)).toBe("dropped")
})

const refuses = (args: Record<string, unknown>, says: string) => {
  test(`${JSON.stringify(args)} is told what to send`, async () => {
    await set("still-open")
    const answer = await call(args)
    expect(answer).toMatchObject({ refused: true, fails: false })
    expect(answer.text).toContain(says)
  })
}

refuses({ space: "home", drop: true }, "Say which to drop")
refuses({ id: "gone", drop: true }, "No expectation gone. Open in home:")
refuses({ space: "home", what: "never set", drop: true }, "still-open")
refuses({ id: "a", drop: "b" }, "drop names b and id a")
refuses({ drop: "false" }, "drop is true or the id")
// Setting one still needs its space, its what and what brings it back.
refuses({ space: "home", when: ends("tests") }, "what (what to do")
refuses({ space: "home", what: " ", when: ends("tests") }, "what (what to do")
refuses({ what: "Read it", when: ends("tests") }, "space (where")
refuses({ space: "home", id: "still", drop: false }, "what (what to do")
refuses({ space: "home", what: "Read it" }, "Nothing would bring this back")

test("a new wait that names the old one in drop is refused, and the old one stays", async () => {
  await set("old")
  const answer = await set("old", { drop: "old" })
  expect(answer.refused).toBe(true)
  expect(answer.text).toContain("without drop to replace it")
  expect(await status("old")).toBe("open")
})

for (const names of [["tests"], ["tests", "types"]]) {
  test(`a wait on the work's own jobs (${names.join(", ")}) isn't asked if it waits on the user`, async () => {
    await set("jobs", { when: ends(...names) })
    expect(model.asked).toEqual(["now"])
  })
}

const OTHERS = [
  ends("signed-in"),
  ends("tests", "signed-in"),
  { from: "events", where: [{ field: "type", op: "==", value: "script.ended" }] },
]
for (const when of OTHERS) {
  test(`a wait on ${JSON.stringify(when.where)} is still asked, and refused`, async () => {
    model.objects = true
    const answer = await set("asks", { when })
    model.objects = false
    expect(model.asked).toContain("user")
    expect(answer.text).toContain("It waits on them")
  })
}

test("a wait on an open item isn't told to settle it now", async () => {
  const answer = await call({ space: "home", item: "i-1", what: "They called: go on" })
  expect(answer).toMatchObject({ refused: false })
  expect(model.asked).not.toContain("now")
  expect(model.asked).not.toContain("user")
})
