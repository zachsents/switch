// A turn's start waits on the gateway's models no longer than it's given. Dec 16 a turn started
// 33.6 s late, all of it in its delta (recall's embedding and judging, triage's compression), each
// brain read through in under 0.1 s.
import { expect, test } from "bun:test"
import { Effect } from "effect"

import { SpaceId, ThreadId } from "@switch/brain"

import { earlyRecall, soon } from "./context.ts"

test("a model that doesn't answer in time gives the fallback", async () => {
  const started = performance.now()
  expect(await Effect.runPromise(soon(Effect.never, "50 millis", "none"))).toBe("none")
  expect(performance.now() - started).toBeLessThan(2000)
})

test("one that answers in time is heard", async () => {
  expect(await Effect.runPromise(soon(Effect.succeed("memory"), "50 millis", ""))).toBe("memory")
})

const SHOP = SpaceId.make("shop")
const THREAD = ThreadId.make("space:shop")

/** Recall that takes 100 ms, and what it was asked. */
const slowly = () => {
  const asked: string[] = []
  const early = earlyRecall((_, text, step) => {
    asked.push(text)
    return Effect.sleep("100 millis").pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          step?.("judge", 100)
        }),
      ),
      Effect.as(`recalled: ${text}`),
    )
  })
  return { asked, early }
}

test("a turn takes up the recall its message started as it arrived", async () => {
  const { asked, early } = slowly()
  const steps: string[] = []
  await Effect.runPromise(early.start(THREAD, SHOP, "when does the rod ship?"))
  await Bun.sleep(150)
  const from = performance.now()
  const got = await Effect.runPromise(
    early.take(THREAD, SHOP, "when does the rod ship?\n", (name) => {
      steps.push(name)
    }),
  )
  expect(performance.now() - from).toBeLessThan(60)
  expect(got).toBe("recalled: when does the rod ship?")
  expect(asked).toEqual(["when does the rod ship?"])
  // Its model calls are still in the start's line.
  expect(steps).toEqual(["judge"])
})

test("other words than those that arrived are recalled themselves", async () => {
  const { asked, early } = slowly()
  await Effect.runPromise(early.start(THREAD, SHOP, "when does the rod ship?"))
  const both = "and the winder?\n\nwhen does the rod ship?"
  const take = early.take(THREAD, SHOP, both)
  expect(await Effect.runPromise(take)).toBe(`recalled: ${both}`)
  // Taken once: the same words again are a message of their own.
  await Effect.runPromise(early.take(THREAD, SHOP, "when does the rod ship?"))
  expect(asked).toHaveLength(3)
})
