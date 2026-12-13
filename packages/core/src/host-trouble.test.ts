// What a host reports as trouble: a core down for a deploy's swap is retried quietly, and an
// extension the host's own stop signals isn't a crash; a core away past a restart is, and so is an
// exit nothing asked for.
import { expect, test } from "bun:test"
import { Effect, Fiber } from "effect"

import { DOWN_REPORTED_MS, downTooLong, pinging, signalled } from "./host.ts"

test("a core down for a restart isn't reported; one away past it is", () => {
  const reached = 1_000_000
  // The swap of 14:02: twelve failed opens in the 40 s before the new core served.
  for (let s = 0; s <= 40; s += 3) {
    expect(downTooLong(reached, reached + s * 1000)).toBe(false)
  }
  expect(downTooLong(reached, reached + 119_000)).toBe(false)
  expect(downTooLong(reached, reached + DOWN_REPORTED_MS)).toBe(true)
  expect(downTooLong(reached, reached + 10 * 60_000)).toBe(true)
})

test("signal exits wait for the host's own stop; other exits are crashes at once", () => {
  for (const code of [143, 137, 130, 129]) {
    expect(signalled(`Exited ${String(code)}`)).toBe(true)
  }
  for (const reason of ["Exited 1", "Exited 3", "Exited 0", "Stopped answering", "No command"]) {
    expect(signalled(reason)).toBe(false)
  }
})

// Dec 12: printers was restarted as its third ping went out, two pings after its last answer.
test("a run is given up only once three pings have each gone a whole interval unanswered", async () => {
  const every = 40
  const r = { missed: 0 }
  const sent: number[] = []
  const fiber = Effect.runFork(
    pinging(
      r,
      (n) => {
        sent.push(n)
      },
      every,
    ),
  )
  // The third ping out, and a moment past it: it still has its interval to answer in.
  await Bun.sleep(every * 3 + every / 2)
  expect(sent).toEqual([1, 2, 3])
  expect(fiber.pollUnsafe()).toBeUndefined()
  // Unanswered a whole interval more: given up, no fourth ping.
  const why = await Effect.runPromise(Fiber.join(fiber))
  expect(why).toBe("Stopped answering")
  expect(sent).toEqual([1, 2, 3])
})

test("an answer keeps a run going however many pings came before", async () => {
  const every = 20
  const r = { missed: 0 }
  const fiber = Effect.runFork(
    pinging(
      r,
      () => {
        // Each ping answered at once.
        r.missed = 0
      },
      every,
    ),
  )
  await Bun.sleep(every * 8)
  expect(fiber.pollUnsafe()).toBeUndefined()
  await Effect.runPromise(Fiber.interrupt(fiber))
})
