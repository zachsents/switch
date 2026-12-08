// What a host reports as trouble: a core down for a deploy's swap is retried quietly, and an
// extension the host's own stop signals isn't a crash; a core away past a restart is, and so is an
// exit nothing asked for.
import { expect, test } from "bun:test"

import { DOWN_REPORTED_MS, downTooLong, signalled } from "./host.ts"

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
