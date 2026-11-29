// Ending a Live Activity that's over, or never was, is done already: the printers end a printer's
// slot on each first look, as the core may never have taken the last end, and every one of those
// failed "No running Live Activity print-p1p" once the print had ended (Nov 29).
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterAll, expect, test } from "bun:test"
import { Blobs, Brain, EventId, spacesConfig } from "@switch/brain"
import { Effect, Layer, ManagedRuntime } from "effect"
import { AppEvents } from "switch-ext-kit"

import { Activity, makeIphone } from "./app.ts"

const dir = mkdtempSync(path.join(tmpdir(), "iphone-test-"))
const blobs = Effect.runSync(Effect.provide(Blobs, Blobs.layer({ dir: path.join(dir, "blobs") })))
const { app } = makeIphone({ dir, blobs })

const runtime = ManagedRuntime.make(
  Layer.merge(
    Brain.layer({
      path: ":memory:",
      events: [...spacesConfig.events, Activity],
      projections: spacesConfig.projections,
      commands: spacesConfig.commands,
    }),
    AppEvents.layer(app),
  ),
)
afterAll(async () => {
  await runtime.dispose()
})

const call = async (name: string, input: unknown) => {
  const t = app.tools.find((x) => x.name === name)
  if (t === undefined) {
    throw new Error(`No tool ${name}`)
  }
  return await runtime.runPromise(Effect.result(t.run(input)))
}

let n = 0
const happened = async (phase: "start" | "end") => {
  await runtime.runPromise(
    Effect.gen(function* ingesting() {
      const brain = yield* Brain
      yield* brain.ingest([
        {
          id: EventId.make(`activity-${(n += 1)}`),
          type: Activity.type,
          source: "core",
          payload: {
            id: "print-p1p",
            phase,
            template: "progress",
            space: "home",
            title: "Benchy",
            startedAt: 1,
            state: phase === "end" ? "done" : "running",
          },
        },
      ])
    }),
  )
}

test("ending one that never ran answers it isn't running", async () => {
  const r = await call("live_activity_end", { id: "print-nothing" })
  expect(r._tag).toBe("Success")
  expect(r._tag === "Success" && r.success).toEqual({
    id: "print-nothing",
    ended: false,
    reason: "not running",
  })
})

test("ending a running one ends it, and ending it again leaves it as it is", async () => {
  await happened("start")
  const first = await call("live_activity_end", { id: "print-p1p", state: "failed" })
  expect(first._tag === "Success" && first.success).toMatchObject({
    id: "print-p1p",
    state: "failed",
    ended: true,
  })
  await happened("end")
  const again = await call("live_activity_end", { id: "print-p1p" })
  expect(again._tag === "Success" && again.success).toEqual({
    id: "print-p1p",
    ended: false,
    reason: "not running",
  })
})

test("moving one that isn't running still fails", async () => {
  const r = await call("live_activity_update", { id: "print-nothing", progress: 0.5 })
  expect(r._tag).toBe("Failure")
})
