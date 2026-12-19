// A run that stopped answering leaves in its log how many bytes waited unread in each of its pipes
// (and on a Mac who held them), so the next one says which way the pipe stalled.
import { afterEach, expect, test } from "bun:test"
import { closeSync, constants, mkdtempSync, openSync, rmSync, writeSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { pipesSeen, waiting } from "./pipes-seen.ts"

const dirs: string[] = []
const fds: number[] = []
afterEach(() => {
  for (const fd of fds.splice(0)) {
    closeSync(fd)
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

/** A run's pipes, held both ways as a host holds them, with `bytes` written into its stdin. */
const pipes = (bytes: number) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pipes-seen-"))
  dirs.push(dir)
  for (const end of ["in", "out"]) {
    expect(Bun.spawnSync(["mkfifo", "-m", "600", path.join(dir, `ext.7.${end}`)]).exitCode).toBe(0)
    fds.push(openSync(path.join(dir, `ext.7.${end}`), constants.O_RDWR))
  }
  if (bytes > 0) {
    writeSync(fds[0] ?? -1, "x".repeat(bytes))
  }
  return dir
}

test("the bytes waiting in each pipe are counted, and left there for its reader", async () => {
  const dir = pipes(1234)
  const files = ["in", "out"].map((end) => path.join(dir, `ext.7.${end}`))
  expect(await waiting(files)).toEqual([1234, 0])
  // Looking took none of them.
  expect(await waiting(files)).toEqual([1234, 0])
})

test("a run's pipes are said with what waits in each and who holds them", async () => {
  const dir = pipes(42)
  const said = await pipesSeen(dir, "ext.7.")
  expect(said).toContain("ext.7.in 42 bytes unread")
  expect(said).toContain("ext.7.out 0 bytes unread")
  if (process.platform === "darwin") {
    // This process holds both, as the host does.
    expect(said).toContain(` ${process.pid} `)
  }
  expect(await pipesSeen(dir, "other.1.")).toBe("pipes: none")
})
