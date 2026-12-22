// Dec 22: three queries in a row were told of a column their source lacks, and were filed as the
// brain failing: an agent's guess (`item`), then two that gave `space`, which the tool itself read as
// the log's `payload.space` on sources with a `space` of their own. A no to what the caller sent is a refusal through the gateway's real dispatch: its words
// come back and nothing is filed. The database failing, or a command nothing here knows, still is.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  Blobs,
  Brain,
  flushErrors,
  messagesConfig,
  PostMessage,
  sendErrorsTo,
  spacesConfig,
  userConfig,
} from "@switch/brain"
import type { ErrorReport, EventDef } from "@switch/brain"
import { Models } from "@switch/models"
import { Effect, Layer, ManagedRuntime, Option, Stream } from "effect"

import { brainApp } from "./brain.ts"
import { CALLS_FAILING, ExtensionFailing, extensionFailingConfig, fails } from "./failing.ts"
import { Gateway, inProcess } from "./gateway.ts"
import { Pages } from "./pages/pages.ts"
import { pagesConfig } from "./pages/records.ts"
import { Preview } from "./preview.ts"

const dir = mkdtempSync(path.join(tmpdir(), "refused-"))
const parts = [spacesConfig, messagesConfig, userConfig, pagesConfig, extensionFailingConfig]
const events: readonly EventDef[] = parts.flatMap((p): readonly EventDef[] => p.events)
const runtime = ManagedRuntime.make(
  Gateway.layer({ plugs: [] }).pipe(
    Layer.provide(Layer.mock(Models, {})),
    Layer.provideMerge(
      Brain.layer({
        path: path.join(dir, "brain.db"),
        events,
        projections: parts.flatMap((p) => p.projections),
        // The user's command is left out: what a command nothing knows comes to.
        commands: [...spacesConfig.commands, ...messagesConfig.commands],
      }),
    ),
    Layer.provideMerge(Blobs.layer({ dir: path.join(dir, "blobs") })),
    Layer.provideMerge(Pages.layer({ dir, base: "http://pages" })),
    Layer.provideMerge(
      Layer.succeed(Preview, {
        capture: () => Effect.fail("The preview browser quit (1)"),
        print: () => Effect.fail("no"),
        rasterize: () => Effect.fail("no"),
      }),
    ),
  ),
)

let filed: ErrorReport[] = []
const app = Effect.gen(function* plugging() {
  const gateway = yield* Gateway
  const brain = yield* Brain
  yield* Effect.forkScoped(gateway.keep(yield* inProcess(brainApp(brain.sources))))
  yield* Effect.promise(async () => {
    await gateway.reach("brain")
  })
  return yield* Effect.never
})

beforeAll(async () => {
  sendErrorsTo(
    (reports) => {
      filed.push(...reports)
      return true
    },
    { machine: "here", version: "test" },
  )
  runtime.runFork(Effect.scoped(app))
  await runtime.runPromise(
    Effect.gen(function* reaching() {
      const gateway = yield* Gateway
      yield* Effect.promise(async () => {
        await gateway.reach("brain")
      })
    }),
  )
})
afterAll(async () => {
  await runtime.dispose()
  rmSync(dir, { recursive: true, force: true })
})

/** A tool of the brain's called as an agent's turn calls it, as many times as makes it failing. */
const again = async (name: string, args: Record<string, unknown>) => {
  filed = []
  const said = await runtime.runPromise(
    Effect.gen(function* calling() {
      const gateway = yield* Gateway
      const results = []
      for (let n = 0; n < CALLS_FAILING; n += 1) {
        results.push(
          yield* Effect.promise(async () => await gateway.callAs(`brain_${name}`, args, null)),
        )
      }
      return results
    }),
  )
  await flushErrors()
  const [last] = said.slice(-1)
  if (last === undefined) {
    throw new Error("Nothing was called")
  }
  return {
    last,
    words: last.content.map((c) => (c.type === "text" ? c.text : "")).join(""),
    filed: filed.map((f) => `${f.surface}: ${f.message}`),
  }
}

const REFUSALS: readonly (readonly [string, Record<string, unknown>, string])[] = [
  [
    "query",
    { from: "messages", fields: ["payload"] },
    "messages has no column payload; it has seq",
  ],
  ["query", { from: "messages", where: [{ field: "item", value: "x" }] }, "no column item"],
  ["query", { from: "nowhere" }, "No source nowhere; there are events"],
  ["query", { source: "agent" }, "The log is big: narrow it"],
  ["query", { since: 5, where: [{ field: "seq", op: "in", value: 3 }] }, "seq in: give a list"],
  ["query", { since: 5, where: [{ field: "seq", value: { a: 1 } }] }, "Can't compare with"],
  ["query", { since: 5, where: [{ field: "seq", op: "near", value: 1 }] }, "Invalid arguments"],
  ["query", { since: 5, where: [{ field: "source.a", value: 1 }] }, "source isn't JSON"],
  ["query", { since: 5, having: [{ field: "seq", value: 1 }] }, "having goes with latest"],
  ["query", { from: "spaces", since: 5 }, "spaces has no time"],
  ["rename_space", { space: "nowhere", name: "There" }, "No space nowhere"],
  ["rename_space", { space: "home", name: " " }, "No name"],
  ["archive_space", { space: "home" }, "Home can't be archived"],
  ["react", { space: "home", seq: 999, reaction: "like" }, "No such message"],
  ["publish", { id: "page-none", text: "x" }, "No page page-none"],
  ["publish", { title: "A", text: "![a](/no/100%.png)" }, "/no/100%.png: not there"],
  ["publish", { title: "A", file: dir }, "No file"],
]

for (const [name, args, why] of REFUSALS) {
  test(`${name} ${JSON.stringify(args).replaceAll(dir, "<dir>")} is refused, and nothing is filed`, async () => {
    const got = await again(name, args)
    expect(got.words).toContain(why)
    expect(got.last.isError).toBe(true)
    expect(fails(got.last)).toBe(false)
    expect(got.filed).toEqual([])
  })
}

test("space is the source's own column, and the log's payload.space", async () => {
  await runtime.runPromise(
    Effect.gen(function* saying() {
      const brain = yield* Brain
      yield* brain.dispatch({
        id: "said",
        type: PostMessage.type,
        source: "agent",
        payload: { space: "home", text: "Here" },
      })
    }),
  )
  const messages = await again("query", { from: "messages", space: "home", fields: ["text"] })
  expect(messages.words).toBe('{"rows":[{"text":"Here"}]}')
  const log = await again("query", { type: "message.", space: "home", fields: ["payload.text"] })
  expect(log.words).toBe('{"events":[{"payload.text":"Here"}]}')
  const spaces = await again("query", { from: "spaces", space: "home" })
  expect(spaces.words).toContain("spaces has no column space")
  expect(fails(spaces.last)).toBe(false)
})

test("a field with a quote in it is a path like any other", async () => {
  const got = await again("query", { since: 5, where: [{ field: "payload.it's", value: 1 }] })
  expect(got.last.isError).not.toBe(true)
  expect(got.filed).toEqual([])
})

test("a browser that quits still files", async () => {
  const got = await again("preview_html", { page: "<!doctype html><p>a</p>" })
  expect(got.filed).toHaveLength(1)
  expect(got.filed[0]).toContain("extension:brain: preview_html: The preview browser quit")
})

test("a command nothing knows still files", async () => {
  const got = await again("describe_user", { name: "Someone" })
  expect(got.filed).toHaveLength(1)
  expect(got.filed[0]).toContain("Unknown command user.")
})

/** The gateway's record of the brain failing, once it's in the log. */
const failingRecord = Effect.gen(function* recording() {
  const brain = yield* Brain
  return yield* brain.changes(0).pipe(
    Stream.filter((e) => e.type === ExtensionFailing.type),
    Stream.map((e) => ExtensionFailing.decode(e.payload).failing),
    Stream.filter((failing) => failing !== null),
    Stream.runHead,
    Effect.timeout("2 seconds"),
  )
})

// Last: it takes the table out from under the brain.
test("the database failing still files, and says the brain is failing", async () => {
  await runtime.runPromise(
    Effect.gen(function* breaking() {
      const brain = yield* Brain
      yield* brain.migrate((db) => {
        db.run("DROP TABLE messages")
      })
    }),
  )
  const got = await again("query", { from: "messages" })
  expect(got.words).toContain("no such table")
  expect(fails(got.last)).toBe(true)
  expect(got.filed).toHaveLength(1)
  expect(got.filed[0]).toContain("extension:brain: query: The query failed")
  const record = await runtime.runPromise(failingRecord)
  expect(Option.getOrNull(record)).toContain("3 calls in a row failed")
})
