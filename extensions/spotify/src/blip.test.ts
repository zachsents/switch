// A single failed read from Spotify is a blip, not a failing beat; one that keeps failing, or that
// isn't a blip at all, still is.
import { describe, expect, test } from "bun:test"

import { afterFailure, BLIPS_TO_FAIL } from "./blip.ts"
import { SpotifyError } from "./error.ts"

const said503 = new SpotifyError({ status: 503, message: "Spotify said 503" })
const timedOut = new SpotifyError({ status: 0, message: "Request timed out" })
const problem = "Can't read the player: Spotify said 503 (503)"

describe("afterFailure", () => {
  // 19 December 2026: one 503, the next read a minute later fine, and a surprise raised.
  test("a single 503 is missed, not failing", () => {
    expect(afterFailure(said503, problem, 0)).toEqual({ failing: null, missed: problem, blips: 1 })
  })
  test("a single read that never reached Spotify is missed, not failing", () => {
    expect(afterFailure(timedOut, "x", 0).failing).toBeNull()
  })
  test("blips that keep coming are failing", () => {
    expect(afterFailure(said503, problem, BLIPS_TO_FAIL - 1)).toEqual({
      failing: problem,
      missed: null,
      blips: BLIPS_TO_FAIL,
    })
  })
  test("not connected is failing at once", () => {
    const e = new SpotifyError({ status: 401, message: "Spotify isn't connected" })
    expect(afterFailure(e, "y", 0)).toEqual({ failing: "y", missed: null, blips: 0 })
  })
  test("a 4xx is failing at once", () => {
    const e = new SpotifyError({ status: 403, message: "Forbidden" })
    expect(afterFailure(e, "z", 0).failing).toBe("z")
  })
  test("an error that isn't Spotify's is failing at once", () => {
    expect(afterFailure(new Error("bad shape"), "w", 0).failing).toBe("w")
  })
})
