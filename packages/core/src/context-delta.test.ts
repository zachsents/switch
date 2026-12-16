// A turn's start waits on the gateway's models no longer than it's given. Dec 16 a turn started
// 33.6 s late, all of it in its delta (recall's embedding and judging, triage's compression), each
// brain read through in under 0.1 s.
import { expect, test } from "bun:test"
import { Effect } from "effect"

import { soon } from "./context.ts"

test("a model that doesn't answer in time gives the fallback", async () => {
  const started = performance.now()
  expect(await Effect.runPromise(soon(Effect.never, "50 millis", "none"))).toBe("none")
  expect(performance.now() - started).toBeLessThan(2000)
})

test("one that answers in time is heard", async () => {
  expect(await Effect.runPromise(soon(Effect.succeed("memory"), "50 millis", ""))).toBe("memory")
})
