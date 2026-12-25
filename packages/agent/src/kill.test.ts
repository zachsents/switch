// A turn's process is killed with all it started, and the table that finds them is read off the
// thread: the core's own machine's host is in its process, and a synchronous `ps` there held the
// core's thread while the disk was busy (Dec 19 13:35).
import { expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"

import { localMachine } from "./hosts.ts"

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test.skipIf(process.platform === "win32")(
  "kill takes the whole tree without blocking on ps",
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kill-"))
    const machine = localMachine(dir)
    const proc = await Effect.runPromise(
      machine.spawn(["/bin/sh", "-c", "sleep 30 & echo $!; wait"], { cwd: dir, env: {} }),
    )
    const reader = proc.stdout.getReader()
    const { value } = await reader.read()
    const grandchild = Number(new TextDecoder().decode(value).trim())
    const blocking = spyOn(Bun, "spawnSync")
    try {
      expect(alive(grandchild)).toBe(true)
      proc.kill("SIGKILL")
      expect(blocking).not.toHaveBeenCalled()
      await proc.exited
      const gone = async (tries: number): Promise<boolean> => {
        if (!alive(grandchild)) {
          return true
        }
        if (tries === 0) {
          return false
        }
        await Bun.sleep(50)
        return await gone(tries - 1)
      }
      expect(await gone(40)).toBe(true)
    } finally {
      blocking.mockRestore()
      if (alive(grandchild)) {
        process.kill(grandchild, "SIGKILL")
      }
      machine.awake?.(false)
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform === "win32")(
  "kill ends the process itself when ps can't run",
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kill-"))
    const machine = localMachine(dir)
    const proc = await Effect.runPromise(
      machine.spawn(["/bin/sh", "-c", "exec sleep 30"], { cwd: dir, env: {} }),
    )
    // As on a machine out of processes, memory or network buffers.
    const spawning = spyOn(Bun, "spawn").mockImplementation(() => {
      throw new Error("spawn EAGAIN")
    })
    try {
      proc.kill("SIGKILL")
      expect(await Promise.race([proc.exited, Bun.sleep(5000)])).toBe(137)
    } finally {
      spawning.mockRestore()
      machine.awake?.(false)
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
