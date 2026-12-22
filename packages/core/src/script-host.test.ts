import { expect, spyOn, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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

const quiet = (argv: string[]) => {
  try {
    return Bun.spawnSync(argv, { stdout: "ignore", stderr: "ignore" }).success
  } catch {
    return false
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// On Linux systemd ends a host with its whole cgroup, sessions and all: until Dec 21 each release swap
// killed every script on the core's machine, and the next host began each again from the top.
test.skipIf(
  process.platform !== "linux" || !quiet(["systemctl", "--user", "show", "-p", "Version"]),
)(
  "a run lives through its host's stop under systemd, and the next host takes it up",
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "script-host-"))
    const unit = `switch-script-host-test-${String(process.pid)}.service`
    const file = path.join(root, "started")
    const host = path.join(root, "host.ts")
    writeFileSync(
      host,
      `import { appendFileSync } from "node:fs"
import { makeScripts } from ${JSON.stringify(path.join(import.meta.dir, "script-host.ts"))}
const scripts = makeScripts({
  root: ${JSON.stringify(root)},
  env: () => ({ ...process.env }),
  emit: (m) => { if (m.t === "script") appendFileSync(${JSON.stringify(file)}, m.pid + " " + m.restarts + "\\n") },
})
scripts.want([{ id: "s1", gen: 1, name: "sleeper", run: "sleep 60 & wait", env: {} }])
setInterval(() => { void scripts.tick() }, 100)
`,
    )
    let pid = 0
    try {
      // As the core's unit is (scripts/ship.sh).
      expect(
        quiet([
          "systemd-run",
          "--user",
          "--quiet",
          "--collect",
          `--unit=${unit}`,
          "-p",
          "KillMode=mixed",
          process.execPath,
          host,
        ]),
      ).toBe(true)
      const until = async (tries: number): Promise<void> => {
        if (!existsSync(file) && tries > 0) {
          await Bun.sleep(100)
          await until(tries - 1)
        }
      }
      await until(100)
      // Ticks meanwhile leave the one start alone, its scope being made or not.
      await Bun.sleep(1000)
      const [first = "", ...more] = readFileSync(file, "utf-8").trim().split("\n")
      expect(more).toEqual([])
      pid = Number(first.split(" ")[0])
      expect(alive(pid)).toBe(true)
      expect(quiet(["systemctl", "--user", "stop", unit])).toBe(true)
      expect(alive(pid)).toBe(true)
      expect(readFileSync(path.join(root, "scripts", "s1", "log"), "utf-8")).toBe("")

      const told: { pid: number; restarts: number }[] = []
      const next = makeScripts({
        root,
        env: () => ({ PATH: "/usr/bin:/bin" }),
        emit: (m) => {
          if (m.t === "script") {
            told.push({ pid: m.pid, restarts: m.restarts })
          }
        },
      })
      next.want([
        { id: "s1", gen: 1, name: "sleeper", run: "sleep 60 & wait", env: {}, pid, restarts: 0 },
      ])
      await next.tick()
      next.close()
      expect(new Set(told.map((t) => `${String(t.pid)} ${String(t.restarts)}`))).toEqual(
        new Set([`${String(pid)} 0`]),
      )
    } finally {
      quiet(["systemctl", "--user", "stop", unit])
      if (pid > 0) {
        try {
          process.kill(-pid, "SIGKILL")
        } catch {
          // Gone.
        }
      }
      rmSync(root, { recursive: true, force: true })
    }
  },
  30_000,
)
