// A brain given a writer thread writes there: a write that holds its thread (as one waiting on
// the disk does) never holds the core's event loop, and commands, batches, repeats and refusals
// come out as they do written here.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Exit } from "effect"

import { Brain, EventId } from "@switch/brain"
import type { BrainConfig } from "@switch/brain"

import { Add, Added, AddSlowly, parts } from "./brain-writes.fixture.ts"

const dir = mkdtempSync(path.join(tmpdir(), "writer-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** The writer for this test, from its own entry beside it. */
const startWriter = () => new Worker(new URL("brain-writer.fixture.js", import.meta.url))

let n = 0
const config = (writer: boolean): BrainConfig => {
  n += 1
  return {
    path: path.join(dir, `brain-${n}.db`),
    ...parts,
    ...(writer ? { writer: { start: startWriter } } : {}),
  }
}

/** The longest the event loop went without a 10 ms timer firing while `run` ran. */
const heldWhile = async <A>(run: () => Promise<A>) => {
  let last = performance.now()
  let worst = 0
  const timer = setInterval(() => {
    const now = performance.now()
    worst = Math.max(worst, now - last)
    last = now
  }, 10)
  try {
    // A tick before and after, so a run that never yields is measured too.
    await Bun.sleep(30)
    const value = await run()
    await Bun.sleep(30)
    return { value, held: worst }
  } finally {
    clearInterval(timer)
  }
}

/** `f` with a brain opened from `c`, closed after. */
const withBrain = async <A, E>(c: BrainConfig, f: (b: Brain["Service"]) => Effect.Effect<A, E>) =>
  await Effect.runPromise(
    Effect.scoped(
      Effect.provide(
        Effect.gen(function* opened() {
          return yield* f(yield* Brain)
        }),
        Brain.layer(c),
      ),
    ),
  )

const slowAdd = (brain: Brain["Service"], id: string) =>
  brain.dispatch({ id, type: AddSlowly.type, source: "test", payload: { ms: 600 } })

const total = (brain: Brain["Service"]) =>
  Effect.gen(function* counting() {
    return (yield* brain.snapshot).state.test_counter
  })

test("a slow write on the writer's thread never holds this one", async () => {
  // Here, the 600 ms write holds the event loop all of it: what the test measures is real.
  const here = await heldWhile(async () => await withBrain(config(false), (b) => slowAdd(b, "c1")))
  expect(here.held).toBeGreaterThan(500)
  const there = await heldWhile(async () => await withBrain(config(true), (b) => slowAdd(b, "c1")))
  expect(there.value.duplicate).toBe(false)
  expect(there.held).toBeLessThan(200)
})

test("commands, batches, repeats and refusals come out as they do written here", async () => {
  const outcomes = await Promise.all(
    [false, true].map(
      async (writer) =>
        await withBrain(config(writer), (brain) =>
          Effect.gen(function* checking() {
            const first = yield* brain.dispatch({
              id: "a",
              type: Add.type,
              source: "test",
              payload: { by: 40 },
            })
            const again = yield* brain.dispatch({
              id: "a",
              type: Add.type,
              source: "test",
              payload: { by: 40 },
            })
            const refused = yield* Effect.exit(
              brain.dispatch({ id: "b", type: Add.type, source: "test", payload: { by: 70 } }),
            )
            const unknown = yield* Effect.exit(
              brain.dispatch({ id: "c", type: "test.nothing", source: "test", payload: {} }),
            )
            yield* brain.ingest([
              { id: EventId.make("e1"), type: Added.type, source: "test", payload: { by: 2 } },
              { id: EventId.make("e2"), type: Added.type, source: "test", payload: { by: 3 } },
            ])
            // The same ids again store nothing.
            yield* brain.ingest([
              { id: EventId.make("e1"), type: Added.type, source: "test", payload: { by: 2 } },
            ])
            return {
              first: first.duplicate,
              again: again.duplicate,
              sameSeq: again.seq === first.seq,
              refused: Exit.isFailure(refused),
              unknown: Exit.isFailure(unknown),
              total: yield* total(brain),
            }
          }),
        ),
    ),
  )
  const expected = {
    first: false,
    again: true,
    sameSeq: true,
    refused: true,
    unknown: true,
    total: 45,
  }
  expect(outcomes).toEqual([expected, expected])
})
