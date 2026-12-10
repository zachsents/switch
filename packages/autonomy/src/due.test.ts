// Each form `by` takes on autonomy_expect (due.ts), and the epoch-ms one that was read as minutes.
import { expect, test } from "bun:test"

import { dueOf } from "./due.ts"

const NOW = Date.parse("2026-12-10T18:00:00Z")
const inRange = (ms: number | Error) =>
  typeof ms === "number" && Temporal.Instant.fromEpochMilliseconds(ms) !== undefined

test("an ISO time with its offset is that instant", () => {
  expect(dueOf("2026-12-11T09:30:00-08:00", NOW)).toBe(Date.parse("2026-12-11T17:30:00Z"))
  expect(dueOf("2026-12-11T17:30:00Z", NOW)).toBe(Date.parse("2026-12-11T17:30:00Z"))
})

test("an ISO time with no offset is refused", () => {
  expect(dueOf("2026-12-11T09:30:00", NOW)).toBeInstanceOf(Error)
})

test("epoch milliseconds are kept as they are, as a number or its text", () => {
  const at = NOW + 3 * 3_600_000
  expect(dueOf(at, NOW)).toBe(at)
  expect(dueOf(String(at), NOW)).toBe(at)
  // The failing call: an epoch-ms `by` scaled by 60 000 as minutes left Temporal's range.
  expect(inRange(dueOf(1_796_936_450_847, NOW))).toBe(true)
})

test("epoch seconds are refused, not scaled", () => {
  const r = dueOf(Math.trunc((NOW + 3_600_000) / 1000), NOW)
  expect(r).toBeInstanceOf(Error)
  expect(String(r)).toContain("epoch seconds")
})

test("relative: a duration, or a small number as minutes, from now", () => {
  expect(dueOf("90m", NOW)).toBe(NOW + 90 * 60_000)
  expect(dueOf("2h", NOW)).toBe(NOW + 2 * 3_600_000)
  expect(dueOf("in 3d", NOW)).toBe(NOW + 3 * 86_400_000)
  expect(dueOf("1w", NOW)).toBe(NOW + 604_800_000)
  expect(dueOf(45, NOW)).toBe(NOW + 45 * 60_000)
  expect(dueOf("45", NOW)).toBe(NOW + 45 * 60_000)
})

test("a time past what Temporal holds is refused", () => {
  expect(dueOf(1e20, NOW)).toBeInstanceOf(Error)
})
