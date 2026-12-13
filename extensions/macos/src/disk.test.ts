import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { flat, GB, outlook, stagedUpdates } from "./disk.ts"

const HOUR = 3_600_000
const dir = mkdtempSync(path.join(tmpdir(), "disk-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe("trend", () => {
  // 12 December 2026: 20 GB staged in one write, then 32 hours flat, read as falling 7.7 GB a day.
  test("a one-time drop long past reads flat", () => {
    const look = outlook(path.join(dir, "step.json"))
    const now = 100 * 24 * HOUR
    for (let h = 60; h >= 1; h -= 1) {
      look.sample(now - h * HOUR, h > 32 ? 48 * GB : 28 * GB)
    }
    const t = look.trend(now, 28 * GB)
    expect(t).not.toBeNull()
    expect(t && flat(t)).toBe(true)
    expect(t?.inDays).toBeNull()
    expect(
      look.facts({ at: now, holders: [], buildFolders: 0, unreadable: [] }, 28 * GB).fallingGbADay,
    ).toBe(0)
  })

  test("a fall going on still reads as one", () => {
    const look = outlook(path.join(dir, "fall.json"))
    const now = 100 * 24 * HOUR
    for (let h = 30; h >= 1; h -= 1) {
      look.sample(now - h * HOUR, 50 * GB - (30 - h) * GB)
    }
    const t = look.trend(now, 21 * GB)
    expect(t && flat(t)).toBe(false)
    expect((t?.falling ?? 0) / GB).toBeGreaterThan(20)
  })
})

describe("stagedUpdates", () => {
  test("measures a staged update, ignores a volume with none, says an unreadable one", async () => {
    const preboot = path.join(dir, "preboot")
    const proposed = path.join(preboot, "UUID-1", "cryptex1", "proposed")
    mkdirSync(proposed, { recursive: true })
    writeFileSync(path.join(proposed, "update.dmg"), Buffer.alloc(3_000_000, 1))
    mkdirSync(path.join(preboot, "UUID-2", "cryptex1"), { recursive: true })
    const found = await stagedUpdates(preboot)
    expect(found.bytes).toBeGreaterThanOrEqual(3_000_000)
    expect(found.unreadable).toEqual([])
    const locked = path.join(preboot, "UUID-3", "cryptex1", "proposed")
    mkdirSync(locked, { recursive: true })
    chmodSync(locked, 0o000)
    const again = await stagedUpdates(preboot)
    chmodSync(locked, 0o755)
    expect(again.unreadable).toEqual([locked])
  })
})
