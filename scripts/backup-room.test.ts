// On Linux the repository gives back what the folder dropped once the disk is short of room, and the
// next run's whole copy of the brain counts as room it needs: without it, garbage sat there until a
// nightly's copy took the disk to 14 GB free (Dec 29). A pull's view links every pack, so a prune
// beside one frees nothing. This runs the script's own repo_short() and pulling().
import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const text = readFileSync(path.join(import.meta.dir, "backup.sh"), "utf-8")
const fn = (name: string) => text.split("\n").find((l) => l.startsWith(`${name}() {`))
const line = fn("repo_short")
const GIB = 1_048_576

const short = (freeGib: number, brainGib: number) =>
  Bun.spawnSync([
    "sh",
    "-c",
    `S=/none CAP=${60 * GIB}
host_free() { echo ${freeGib * GIB}; }
size() { echo ${brainGib * GIB * 1024}; }
${line}
repo_short`,
  ]).exitCode === 0

test("repo_short() leaves room for the next run's copy of the brain", () => {
  expect(line).toBeDefined()
  expect(short(23, 0)).toBe(true)
  expect(short(25, 0)).toBe(false)
  expect(short(33, 10)).toBe(true)
  expect(short(35, 10)).toBe(false)
})

test("pulling() sees a pull's view, and not one a killed pull left", () => {
  expect(fn("pulling")).toBeDefined()
  const dest = mkdtempSync(path.join(tmpdir(), "backup-room-"))
  const pulling = () =>
    Bun.spawnSync(["sh", "-c", `DEST=$1\n${fn("pulling")}\npulling`, "sh", dest]).exitCode === 0
  try {
    expect(pulling()).toBe(false)
    const view = path.join(dest, ".pull-20261229041100-1")
    mkdirSync(view)
    expect(pulling()).toBe(true)
    const old = Date.now() / 1000 - 2 * 86_400
    utimesSync(view, old, old)
    expect(pulling()).toBe(false)
  } finally {
    rmSync(dest, { recursive: true, force: true })
  }
})
