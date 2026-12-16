import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { tidyLeftovers } from "./sweeps.ts"

const dir = mkdtempSync(path.join(tmpdir(), "tidy-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const aged = (folder: string, hours: number) => {
  mkdirSync(folder, { recursive: true })
  writeFileSync(path.join(folder, "data"), "x".repeat(4096))
  const at = new Date(Date.now() - hours * 3_600_000)
  utimesSync(path.join(folder, "data"), at, at)
  utimesSync(folder, at, at)
}

describe("tidyLeftovers", () => {
  test("takes what finished work left and nothing else", async () => {
    const temps = path.join(dir, "tmp")
    const scratch = path.join(dir, "scratch")
    aged(path.join(temps, "old-run"), 30)
    aged(path.join(temps, "new-run"), 1)
    aged(path.join(temps, "claude-501"), 100)
    aged(path.join(scratch, "task-0123456789ab"), 100)
    aged(path.join(scratch, "task-ba9876543210"), 10)
    aged(path.join(scratch, "glass"), 100)
    const done = await tidyLeftovers({ temps: [temps], scratch, least: 1 })
    expect(done.map((d) => path.basename(d.folder)).toSorted()).toEqual([
      "old-run",
      "task-0123456789ab",
    ])
    expect(existsSync(path.join(temps, "new-run"))).toBe(true)
    expect(existsSync(path.join(temps, "claude-501"))).toBe(true)
    expect(existsSync(path.join(scratch, "task-ba9876543210"))).toBe(true)
    expect(existsSync(path.join(scratch, "glass"))).toBe(true)
  })
})
