import { afterAll, describe, expect, test } from "bun:test"
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { unshared } from "./clones.ts"
import { flat, GB, outlook, stagedUpdates, trimCloned } from "./disk.ts"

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

// 24 December 2026: Bun's cache was emptied 31 times in five days and counted 43 GB grown, when over
// half of it was shared with installed copies and deleting that freed nothing.
describe.if(process.platform === "darwin")("a cache installs clone out of", () => {
  const cache = path.join(dir, "cache")
  const size = 4_000_000
  const add = (name: string) => {
    mkdirSync(path.join(cache, name), { recursive: true })
    const file = path.join(cache, name, "index.js")
    writeFileSync(file, Buffer.alloc(size, 7))
    return file
  }
  const later = Date.now() + 2 * HOUR

  test("counts and clears only what no installed copy shares", async () => {
    const shared = add("@scope/shared@1.0.0@@@1")
    const alone = add("alone@1.0.0@@@1")
    copyFileSync(shared, path.join(dir, "installed.js"), constants.COPYFILE_FICLONE_FORCE)
    const found = await unshared(cache)
    const own = (file: string) => found?.find((p) => p.path === path.dirname(file))
    expect(own(shared)?.held).toBeGreaterThanOrEqual(size)
    expect(own(shared)?.bytes).toBe(0)
    expect(own(alone)?.bytes).toBeGreaterThanOrEqual(size)
    // One just fetched is left for the install that fetched it.
    expect(await trimCloned(cache)).toBe(0)
    expect(existsSync(alone)).toBe(true)
    expect(await trimCloned(cache, later)).toBeGreaterThanOrEqual(size)
    expect(existsSync(alone)).toBe(false)
    expect(existsSync(shared)).toBe(true)
  })
})
