import { describe, expect, test } from "bun:test"

import { progressOf, within } from "./sending.ts"
import type { Sending } from "./sending.ts"

describe("a start on its way", () => {
  test("says how far its upload got, its rate and what's left", () => {
    const s: Sending = {
      file: "a.gcode.3mf",
      total: 71_300_000,
      since: 0,
      stage: "uploading",
      bytes: 40_000_000,
    }
    expect(progressOf(s, 250_000)).toBe(
      "uploading a.gcode.3mf: 40.0 of 71.3 MB in 4 min, 160 KB/s, about 3 min left",
    )
  })

  test("once uploaded, says it waits for the job to show", () => {
    const s: Sending = { file: "a.gcode.3mf", total: 10, since: 0, stage: "starting", bytes: 10 }
    expect(progressOf(s, 12_000)).toContain("waiting for the printer to show the job (12 s in)")
  })

  test("answers null when the work outlasts the wait, and the work goes on", async () => {
    const { promise, resolve } = Promise.withResolvers<string>()
    expect(await within(promise, 10)).toBeNull()
    resolve("done")
    expect(await promise).toBe("done")
  })

  test("answers the work's result, or its failure, when it settles in time", async () => {
    expect(await within(Promise.resolve(3), 1000)).toBe(3)
    expect(within(Promise.reject(new Error("refused")), 1000)).rejects.toThrow("refused")
  })
})
