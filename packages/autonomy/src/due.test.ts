// Each form `by` takes on autonomy_expect (due.ts), and the epoch-ms one that was read as minutes.
import { expect, test } from "bun:test"

import { dueOf } from "./due.ts"

const NOW = Date.parse("2026-12-10T18:00:00Z")
const inRange = (ms: number | Error) =>
  typeof ms === "number" && Temporal.Instant.fromEpochMilliseconds(ms) !== undefined

test("epoch milliseconds are kept as they are, as a number or its text", () => {
  const at = NOW + 3 * 3_600_000
  expect(dueOf(at, NOW)).toBe(at)
  expect(dueOf(String(at), NOW)).toBe(at)
  // The failing call: an epoch-ms `by` scaled by 60 000 as minutes left Temporal's range.
  expect(inRange(dueOf(1_796_936_450_847, NOW))).toBe(true)
})
