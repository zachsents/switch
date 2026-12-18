import { describe, expect, test } from "bun:test"
import { failingOf, OUTAGE_MS } from "./outage.ts"

const NOW = 1_800_000_000_000
const up = { workspace: "a", live: true, error: null, downSince: null }
const closed = (ago: number) => ({
  workspace: "b",
  live: false,
  error: "The connection closed",
  downSince: NOW - ago,
})

describe("failingOf", () => {
  test("all live is not failing", () => {
    expect(failingOf([up], null, NOW)).toBeNull()
  })
  // 18 December 2026: eleven closes in a day, each redialed in about 2 s, each raised a surprise.
  test("a close that has redialed only for seconds is not failing", () => {
    expect(failingOf([up, closed(1_700)], null, NOW)).toBeNull()
  })
  test("a workspace still down past the window is failing", () => {
    expect(failingOf([up, closed(OUTAGE_MS)], null, NOW)).toBe("b: The connection closed")
  })
  test("a failed catch-up is failing at once", () => {
    expect(failingOf([up], "a: catch-up failed: x", NOW)).toBe("a: catch-up failed: x")
  })
  test("no workspace connected is failing", () => {
    expect(failingOf([], null, NOW)).toBe("No Slack workspace connected")
  })
})
