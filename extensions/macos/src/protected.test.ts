import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fullDiskAccess } from "./protected.ts"

describe("fullDiskAccess", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fda-"))
  const missing = path.join(dir, "gone.db")
  const open = path.join(dir, "open.db")
  const shut = path.join(dir, "shut.db")
  writeFileSync(open, "x")
  writeFileSync(shut, "x")
  chmodSync(shut, 0o000)
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test("a guarded file that's gone doesn't decide; the next one there does", () => {
    expect(fullDiskAccess([missing, open])).toBe(true)
    expect(fullDiskAccess([missing, shut, open])).toBe(false)
  })

  test("none there reads off", () => {
    expect(fullDiskAccess([missing])).toBe(false)
  })
})
