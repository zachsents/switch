// An effort pick that runs out of its budget falls back to the default effort: handled, counted,
// and trouble only when most picks in ten minutes time out.
import { expect, test } from "bun:test"

import { effortPicks } from "./preread.ts"

const MIN = 60_000

test("a timeout now and then isn't reported", () => {
  const p = effortPicks()
  const t0 = 1_000_000_000
  expect(p.add(true, t0).report).toBe(false)
  for (let i = 1; i <= 6; i += 1) {
    expect(p.add(false, t0 + i * MIN).report).toBe(false)
  }
  expect(p.add(true, t0 + 7 * MIN).report).toBe(false)
})

test("most picks in ten minutes timing out is reported once a window", () => {
  const p = effortPicks()
  const t0 = 1_000_000_000
  p.add(false, t0)
  expect(p.add(true, t0 + MIN).report).toBe(false)
  expect(p.add(true, t0 + 2 * MIN).report).toBe(false)
  // 3 of 4: most, and enough picks to mean it.
  expect(p.add(true, t0 + 3 * MIN).report).toBe(true)
  expect(p.add(true, t0 + 4 * MIN).report).toBe(false)
  // A window on, still timing out: said again, once.
  const again = [15, 16, 17, 18].map((m) => p.add(true, t0 + m * MIN).report)
  expect(again.filter(Boolean)).toHaveLength(1)
})

test("picks older than ten minutes drop out of the rate", () => {
  const p = effortPicks()
  const t0 = 1_000_000_000
  for (let i = 0; i < 4; i += 1) {
    p.add(true, t0 + i * 1000)
  }
  const later = p.add(false, t0 + 20 * MIN)
  expect(later.picks).toBe(1)
  expect(later.late).toBe(0)
})

test("each step's tally is its own", () => {
  const picks = effortPicks()
  const reads = effortPicks()
  const t0 = 1_000_000_000
  for (let i = 0; i < 4; i += 1) {
    picks.add(true, t0 + i * 1000)
  }
  expect(reads.add(true, t0 + 5000).report).toBe(false)
})
