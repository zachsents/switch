// What a stall waited on in the kernel is read from the core's thread's own /proc entries, kept
// to kernel function names, and summed over the stall's span alone.
import { expect, test } from "bun:test"

import { look, stateOf, summary } from "./kernel-waits.ts"

test("a thread's state is read after its name, whatever the name holds", () => {
  expect(stateOf("1234 (switch) S 1 1234 1234 0 -1")).toBe("S")
  expect(stateOf("1234 (bun (worker) x) D 1 1234")).toBe("D")
})

test("a stall's span alone is summed, the most seen first, names only", () => {
  const samples = [
    { at: 900, state: "S", wchan: "ep_poll" },
    { at: 1000, state: "D", wchan: "do_get_write_access" },
    { at: 1020, state: "D", wchan: "do_get_write_access" },
    { at: 1040, state: "R", wchan: "0" },
    { at: 1060, state: "S", wchan: "/some/path" },
    { at: 2000, state: "S", wchan: "ep_poll" },
  ]
  expect(summary(samples, 1000, 1060)).toEqual({
    samples: 4,
    top: [
      ["D do_get_write_access", 2],
      ["R 0", 1],
      ["S ?", 1],
    ],
  })
})

test.skipIf(process.platform !== "linux")("this thread can be looked at", () => {
  const s = look(process.pid, process.pid, 1)
  expect(s?.state).toMatch(/^[RSD]$/u)
})

test.skipIf(process.platform === "linux")("off Linux there's nothing to look at", () => {
  expect(look(process.pid, process.pid, 1)).toBeNull()
})
