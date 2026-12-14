// A completion with no login linked in at all waits for one (a core restarting), not past its
// limit, and never waits on one at its usage limit.
import { NoHost } from "@switch/agent"
import { expect, test } from "bun:test"
import { Effect, Exit } from "effect"

import { againIfCut, Cut, ridingThrough } from "./claude-code.ts"

const clock = () => {
  let at = 0
  return {
    now: () => at,
    sleep: (ms: number) =>
      Effect.sync(() => {
        at += ms
      }),
  }
}

const none = new NoHost({ resetAt: null, unreachable: [], limited: false })
const limited = new NoHost({ resetAt: 1, unreachable: [], limited: true })

/** An attempt failing with `fails` until the clock reaches `at`, then answering "ok". */
const linksBackAt = (c: ReturnType<typeof clock>, at: number, fails: NoHost) => {
  let tries = 0
  const attempt = Effect.suspend(() => {
    tries += 1
    return c.now() >= at ? Effect.succeed("ok") : Effect.fail(fails)
  })
  return { attempt, tries: () => tries }
}

test("the hosts link back 9 s into a restart: the completion goes through", async () => {
  const c = clock()
  const a = linksBackAt(c, 9000, none)
  const out = await Effect.runPromise(ridingThrough(a.attempt, c))
  expect(out).toBe("ok")
  expect(a.tries()).toBeGreaterThan(2)
})

test("every login at its limit: no waiting", async () => {
  const c = clock()
  const a = linksBackAt(c, 1000, limited)
  const exit = await Effect.runPromiseExit(ridingThrough(a.attempt, c))
  expect(Exit.isFailure(exit)).toBe(true)
  expect(a.tries()).toBe(1)
  expect(c.now()).toBe(0)
})

/** An attempt cut off (its machine gone) its first `cuts` times, then answering "ok". */
const cutFirst = (cuts: number) => {
  let tries = 0
  const attempt = Effect.suspend(() => {
    tries += 1
    return tries <= cuts
      ? Effect.fail(new Cut({ reason: "Subscription interrupted: Cut off by a restart" }))
      : Effect.succeed("ok")
  })
  return { attempt, tries: () => tries }
}

test("its machine goes away mid-completion: it runs again and goes through", async () => {
  const a = cutFirst(1)
  expect(await Effect.runPromise(againIfCut(a.attempt))).toBe("ok")
  expect(a.tries()).toBe(2)
})
