// simulator.sh's watcher rule: when a booted simulator is shut down for loading the Mac. A boot
// alone took a 10-core Mac mini's 5-minute load to 23 with memory calm, and was stopped under a
// flat "load5 over 20" before any test ran; a run on top of a boot at load5 34 with swap growing
// starved it. So the boot's first 3 min ride out load to 3.5 per core, and only then 2 per core holds.
import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import path from "node:path"

const verdict = (
  since: number,
  load5: number,
  level: number,
  swap: number,
  swap0: number,
  cores = 10,
) =>
  spawnSync(
    "sh",
    [
      path.join(import.meta.dir, "simulator.sh"),
      "verdict",
      ...[since, load5, level, swap, swap0, cores].map(String),
    ],
    {
      encoding: "utf-8",
    },
  ).stdout

test("a boot's own load, memory calm, rides out its first 3 min", () => {
  expect(verdict(27, 23, 1, 2560, 2560)).toBe("")
  expect(verdict(120, 35, 1, 2800, 2560)).toBe("")
})

test("in the first 3 min: load past 3.5 per core, pressure or swap growing stops it", () => {
  expect(verdict(60, 36, 1, 2560, 2560)).toContain("5-minute load 36 over 35")
  expect(verdict(60, 10, 2, 2560, 2560)).toContain("memory pressure level 2")
  expect(verdict(60, 10, 1, 3200, 2560)).toContain("swap grew 640 MB")
})

test("after 3 min the 2 per core line holds", () => {
  expect(verdict(180, 21, 1, 2560, 2560)).toContain("5-minute load 21 over 20")
  expect(verdict(600, 20, 1, 2560, 2560)).toBe("")
  expect(verdict(600, 5, 4, 2560, 2560)).toContain("memory pressure level 4")
})
