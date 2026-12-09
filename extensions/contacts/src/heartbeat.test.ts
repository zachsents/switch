import { describe, expect, test } from "bun:test"
import { Effect } from "effect"

import { NO_HOST, throughRestart } from "./heartbeat.ts"

const noHost = Effect.fail(new Error(NO_HOST))

/** An effect that fails with no host `times` times, then works; and how often it was asked. */
const hostAfter = (times: number) => {
  const asked = { n: 0 }
  const effect = Effect.suspend(() => {
    asked.n += 1
    return asked.n <= times ? noHost : Effect.succeed("ok")
  })
  return { asked, effect }
}

describe("throughRestart", () => {
  test("a first ask that works is no trouble, and nothing is asked again", async () => {
    const again = hostAfter(0)
    expect(await Effect.runPromise(throughRestart(Effect.void, again.effect, 200, 5))).toBeNull()
    expect(again.asked.n).toBe(0)
  })

  test("a refusal is trouble at once: only no host is ridden out", async () => {
    const again = hostAfter(0)
    const refused = Effect.fail(new Error("not granted"))
    expect(await Effect.runPromise(throughRestart(refused, again.effect, 200, 5))).toBe(
      "not granted",
    )
    expect(again.asked.n).toBe(0)
  })

  test("no host at first, then one back within the grace: no trouble", async () => {
    const again = hostAfter(2)
    expect(await Effect.runPromise(throughRestart(noHost, again.effect, 2000, 5))).toBeNull()
    expect(again.asked.n).toBe(3)
  })

  test("no host for the whole grace: that's the trouble, reported once it's over", async () => {
    const again = hostAfter(Number.POSITIVE_INFINITY)
    const started = Date.now()
    expect(await Effect.runPromise(throughRestart(noHost, again.effect, 150, 5))).toBe(NO_HOST)
    expect(Date.now() - started).toBeGreaterThanOrEqual(140)
    expect(again.asked.n).toBeGreaterThan(1)
  })

  test("an ask still waiting when the grace ends stops there", async () => {
    const started = Date.now()
    const hangs = Effect.never
    expect(await Effect.runPromise(throughRestart(noHost, hangs, 150, 5))).toBe(NO_HOST)
    expect(Date.now() - started).toBeLessThan(1000)
  })
})
