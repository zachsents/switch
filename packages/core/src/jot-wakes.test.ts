// What's pressed in a widget drawn from Jot reaches its space's agent as the user's words do, once, and
// a block that failed goes back to the thread that wrote it.
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Sessions } from "@switch/agent"
import { Blobs, Brain, EventId, TurnId } from "@switch/brain"
import { JotActed, JotAsked, JotFaulted } from "@switch/gateway"
import { Models } from "@switch/models"
import { Effect, Layer } from "effect"

import { chatLayer } from "./chat.ts"
import { CoreConfig } from "./config.ts"
import type { CoreConfigShape } from "./config.ts"
import { line } from "./context.ts"
import { brainParts } from "./server.ts"

const configIn = (dir: string): CoreConfigShape => ({
  host: "127.0.0.1",
  port: 0,
  dir,
  brain: path.join(dir, "brain.db"),
  blobs: { dir: path.join(dir, "blobs") },
  cwd: dir,
  profile: "test",
  apps: [],
  extensionOptions: {},
  logins: [],
  readOnly: false,
  canary: false,
  machine: "core-box",
  provides: [],
  core: null,
  local: "",
  pagesUrl: "",
  pagesPort: null,
  hooksUrl: "",
})

const widget = { app: "brain", name: "abc" }
const pressed = (call: string) => ({
  call,
  widget,
  key: "brain/abc",
  space: "home",
  view: "n2",
  action: "go",
  text: `pressed ${call}`,
})

const event = (type: string, call: string, payload: unknown) => ({
  id: EventId.make(`${type}:${call}`),
  type,
  source: "user",
  payload,
})

test("a press and an ask start the space's turn once each, a fault its maker's", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "jot-wakes-"))
  const heard: string[] = []
  const { promise, resolve } = Promise.withResolvers<undefined>()
  const hear = (what: string) =>
    Effect.sync(() => {
      heard.push(what)
      if (heard.length === 3) {
        resolve(undefined)
      }
    })
  const sessions = Layer.mock(Sessions, {
    woken: () => false,
    answering: () => false,
    delegation: async () => await Promise.resolve(new Response()),
    send: (thread, text) => Effect.as(hear(`send ${thread}: ${text}`), TurnId.make("t1")),
    wake: (thread, text, from) => hear(`wake ${thread} ${from ?? ""}: ${text}`),
  })
  const events = brainParts.flatMap((p) => p.events)
  const layers = chatLayer.pipe(
    Layer.provide([sessions, Layer.mock(Models, {})]),
    Layer.provideMerge(
      Layer.mergeAll(
        Brain.layer({
          path: configIn(dir).brain,
          events,
          projections: brainParts.flatMap((p) => p.projections),
          commands: brainParts.flatMap((p) => p.commands),
        }),
        Blobs.layer(configIn(dir).blobs),
        Layer.succeed(CoreConfig, configIn(dir)),
      ),
    ),
  )
  try {
    await Effect.runPromise(
      Effect.gen(function* pressing() {
        const brain = yield* Brain
        const all = [
          event(JotActed.type, "a", pressed("a")),
          event(JotAsked.type, "b", pressed("b")),
          event(JotFaulted.type, "c", {
            name: "abc",
            block: 0,
            code: "x",
            thread: "task-7",
            space: "home",
            text: "failed",
          }),
        ]
        // It reads on from where the log stands as it starts.
        yield* Effect.sleep(300)
        yield* brain.ingest(all)
        yield* brain.ingest(all)
        yield* Effect.promise(async () => {
          await promise
        })
        yield* Effect.sleep(50)
      }).pipe(Effect.provide(layers), Effect.scoped),
    )
    expect(heard).toEqual([
      "send space:home: pressed a",
      "send space:home: pressed b",
      "wake task-7 sensed: failed",
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("none of it is news of its own", () => {
  const e = { seq: 1, id: EventId.make("jot.acted:a"), time: 0, v: 1, source: "user" }
  expect(line({ ...e, type: JotActed.type, payload: pressed("a") })).toBeNull()
  expect(line({ ...e, type: "widget.state", payload: {} })).toBeNull()
})
