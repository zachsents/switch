// os.sh's refresh: the canary's brain, kept between deploys, brought up to date with the live one by
// writing only the blocks that differ (Dec 10: a fresh 8 GB copy each deploy held the core's reads).
import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const root = mkdtempSync(path.join(tmpdir(), "refresh-test-"))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

const MB = 1024 * 1024
const refresh = (from: string, to: string) => {
  const r = spawnSync(
    "sh",
    ["-c", '. "$1"; refresh "$2" "$3"', "sh", path.join(import.meta.dir, "os.sh"), from, to],
    {
      encoding: "utf-8",
    },
  )
  expect(r.status).toBe(0)
  return r.stdout.trim()
}
const linux = process.platform === "linux"

test("a copy is made, then only what changed in its source is written again", () => {
  const live = path.join(root, "brain.db")
  const copy = path.join(root, "canary.db")
  const first = randomBytes(6 * MB + 12_345)
  writeFileSync(live, first)
  const made = refresh(live, copy)
  expect(readFileSync(copy).equals(first)).toBe(true)
  if (linux) {
    expect(made).toBe("6 of 6 MB written")
  }

  // The live one changes in one block and grows; the canary changed another in its copy.
  const second = Buffer.concat([first, randomBytes(MB)])
  second.fill(7, 2 * MB + 100, 2 * MB + 200)
  writeFileSync(live, second)
  const canary = readFileSync(copy)
  canary.fill(9, 4 * MB, 4 * MB + 10)
  writeFileSync(copy, canary)
  const again = refresh(live, copy)
  expect(readFileSync(copy).equals(second)).toBe(true)
  // Blocks 2 (changed), 4 (the canary's) and 6 (its old short tail, now whole), and the new tail
  // of 12345 bytes in block 7: 3 MB and a little.
  if (linux) {
    expect(again).toBe("3 of 7 MB written")
  }

  // Shrunk (a vacuum): cut back to its size.
  const third = second.subarray(0, 3 * MB + 5)
  writeFileSync(live, third)
  refresh(live, copy)
  expect(statSync(copy).size).toBe(third.length)
  expect(readFileSync(copy).equals(third)).toBe(true)
  if (linux) {
    expect(refresh(live, copy)).toBe("0 of 3 MB written")
  }
})
