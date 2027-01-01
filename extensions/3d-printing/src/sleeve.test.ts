import { describe, expect, test } from "bun:test"

import { JobPaused } from "./events.ts"
import { holdSleeve, resumeSleeve, RETRIES } from "./sleeve.ts"
import { viewOf } from "./state.ts"

const p2s = { id: "p2s", name: "Echo", model: "P2S" }
const paused = (print_error: number) =>
  viewOf(p2s, { gcode_state: "PAUSE", print_error, gcode_file: "a.gcode.3mf" }, true, new Map(), 0)
const pause = JobPaused.make({
  printer: "p2s",
  name: "Echo",
  file: "a",
  job: "p2s-1",
  layer: 3,
  layers: 9,
})

const hands = (fails: number) => {
  const log = { resumes: 0, waits: 0 }
  return {
    log,
    hands: {
      resume: async () => {
        await Promise.resolve()
        log.resumes += 1
        if (log.resumes <= fails) {
          throw new Error("ERROR STATE")
        }
      },
      stillPaused: () => true,
      wait: async () => {
        await Promise.resolve()
        log.waits += 1
      },
    },
  }
}

describe("a pause on the sleeve code", () => {
  test("its pause card is held, another code's isn't", () => {
    const sleeve = holdSleeve(paused(0x05_00_80_93), [pause])
    expect(sleeve.pass).toHaveLength(0)
    expect(sleeve.held).toHaveLength(1)
    const other = holdSleeve(paused(0x05_00_80_62), [pause])
    expect(other.pass).toHaveLength(1)
    expect(other.held).toHaveLength(0)
  })

  test("resumes at once", async () => {
    const h = hands(0)
    expect(await resumeSleeve(h.hands)).toBe(true)
    expect(h.log).toEqual({ resumes: 1, waits: 0 })
  })

  test("retries after ERROR STATE", async () => {
    const h = hands(2)
    expect(await resumeSleeve(h.hands)).toBe(true)
    expect(h.log).toEqual({ resumes: 3, waits: 2 })
  })

  test("gives up after the retries, so the card goes out", async () => {
    const h = hands(99)
    expect(await resumeSleeve(h.hands)).toBe(false)
    expect(h.log.resumes).toBe(RETRIES + 1)
  })
})
