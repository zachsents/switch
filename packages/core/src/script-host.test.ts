import { expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { makeScripts, runText } from "./script-host"

test.skipIf(process.platform === "win32")(
  "a script that sets its own PATH still reaches switch",
  () => {
    const dir = mkdtempSync(path.join(tmpdir(), "script-host-"))
    try {
      const cli = path.join(dir, "switch")
      writeFileSync(cli, '#!/bin/sh\necho "cli $*"\n', { mode: 0o755 })
      const run = path.join(dir, "run")
      writeFileSync(run, runText("export PATH=/usr/bin:/bin\nswitch event done '{}'"), {
        mode: 0o700,
      })
      const out = Bun.spawnSync(["/bin/sh", run], {
        env: { PATH: `${dir}:/usr/bin:/bin`, SWITCH_CLI: cli },
      })
      expect(out.exitCode).toBe(0)
      expect(out.stdout.toString()).toBe("cli event done {}\n")
      // Without SWITCH_CLI it falls back to the switch on PATH.
      writeFileSync(run, runText("switch event x"), { mode: 0o700 })
      const bare = Bun.spawnSync(["/bin/sh", run], { env: { PATH: `${dir}:/usr/bin:/bin` } })
      expect(bare.stdout.toString()).toBe("cli event x\n")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

// The host's looks at the process table run `ps` off the thread: the core's own host is in its
// process, and a synchronous `ps` each tick held its thread while the machine was busy.
test.skipIf(process.platform === "win32")(
  "a run killed with no word is started again without blocking on ps",
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "script-host-"))
    const told: { pid: number; restarts: number }[] = []
    const scripts = makeScripts({
      root,
      env: () => ({ PATH: "/usr/bin:/bin" }),
      emit: (m) => {
        if (m.t === "script") {
          told.push({ pid: m.pid, restarts: m.restarts })
        }
      },
      session: null,
    })
    const blocking = spyOn(Bun, "spawnSync")
    // Looks until it's told of the run started again, a tick at a time.
    const until = async (tries: number): Promise<void> => {
      if (told.length < 2 && tries > 0) {
        await scripts.tick()
        await Bun.sleep(50)
        await until(tries - 1)
      }
    }
    try {
      scripts.want([{ id: "s1", gen: 1, name: "sleeper", run: "exec sleep 30", env: {} }])
      expect(told.map((t) => t.restarts)).toEqual([0])
      blocking.mockClear()
      process.kill(-(told[0]?.pid ?? 0), "SIGKILL")
      await until(100)
      expect(told[1]?.restarts).toBe(1)
      expect(blocking).not.toHaveBeenCalled()
    } finally {
      blocking.mockRestore()
      scripts.want([])
      for (const t of told) {
        try {
          process.kill(-t.pid, "SIGKILL")
        } catch {
          // Gone.
        }
      }
      scripts.close()
      rmSync(root, { recursive: true, force: true })
    }
  },
)
