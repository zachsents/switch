// A link to the core that held and dropped says why in the host's log: Dec 11 one dropped at 16:41
// and the log said only "not reached yet, retrying", so nothing told a stall from a restart.
import { expect, test } from "bun:test"
import { Cause } from "effect"

import { droppedWhy } from "./host.ts"

test("a dropped link says how long it held and why", () => {
  expect(droppedWhy(3_600_000, Cause.fail("The core went quiet"))).toBe(
    "The link to the core dropped after 3600 s: The core went quiet",
  )
  expect(droppedWhy(90_500, Cause.fail("No tick for 25 s: asleep, or this process stalled"))).toBe(
    "The link to the core dropped after 91 s: No tick for 25 s: asleep, or this process stalled",
  )
})

test("an error's message, without its stack", () => {
  const why = droppedWhy(1000, Cause.fail(new Error("socket closed: 1006")))
  expect(why).toBe("The link to the core dropped after 1 s: socket closed: 1006")
})
